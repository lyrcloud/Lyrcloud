// App platform rules for Edge Functions: secrets, cron triggers and releases. Pure code (no AWS calls),
// shared by the API (index.mjs) and the platform function (platform.mjs).
//
// Secrets are write-only values handed to the function as env.NAME, like vars, but never shown again
// after they are set. They are kept in the data table, encrypted with AES-256-GCM under a key derived
// from the platform secret, and bound to their owner, function and name, so a row copied elsewhere
// can't be read. Running functions fetch them once per cold start through the platform function.
//
// Cron triggers come from lyrcloud.json "crons": ["*/15 * * * *"] (minute hour day month weekday, UTC).
// Each becomes an EventBridge Scheduler schedule that invokes the function's scheduled() handler.
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

// ---------------------------------------------------------------- secrets

export const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const MAX_SECRET_BYTES = 8 * 1024;
export const MAX_SECRETS = 50;

export function secretNameError(name) {
  if (typeof name !== 'string' || !SECRET_NAME_RE.test(name)) return 'Secret names use letters, digits and underscores, start with a letter or underscore, and have at most 64 characters.';
  if (name.startsWith('LYR_')) return 'Names starting with LYR_ are kept for Lyrcloud.';
  return null;
}

export function secretValueError(value) {
  if (typeof value !== 'string') return 'The secret’s value must be text.';
  if (!value.length) return 'The secret’s value is empty. To remove a secret, delete it.';
  if (Buffer.byteLength(value) > MAX_SECRET_BYTES) return `A secret can be at most ${MAX_SECRET_BYTES / 1024} KB.`;
  return null;
}

const secretKey = (platformSecret) => createHmac('sha256', platformSecret).update('lyr-function-secrets').digest();
const aad = (owner, fn, name) => Buffer.from(`${owner}/${fn}/${name}`);

// -> base64 of iv (12) | tag (16) | ciphertext
export function sealSecret(platformSecret, { owner, fn, name }, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretKey(platformSecret), iv);
  cipher.setAAD(aad(owner, fn, name));
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

// The value, or null if the box was tampered with or belongs to another function.
export function openSecret(platformSecret, { owner, fn, name }, sealed) {
  try {
    const raw = Buffer.from(String(sealed || ''), 'base64');
    if (raw.length < 29) return null;
    const decipher = createDecipheriv('aes-256-gcm', secretKey(platformSecret), raw.subarray(0, 12));
    decipher.setAAD(aad(owner, fn, name));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// Data table keys. The owner is part of the key, so a name freed and claimed again starts empty.
export const secretsPk = (owner, fn) => `secret#${owner}#${fn}`;
export const releasesPk = (owner, fn) => `release#${owner}#${fn}`;
export const releaseSk = (version) => String(version).padStart(8, '0');
export const releaseObjectKey = (owner, fn, version) => `__releases/${owner}/${fn}/${releaseSk(version)}.zip`;
export const RELEASES_KEPT = 10;

// ---------------------------------------------------------------- cron triggers

export const CRON_LIMITS = {
  launch: { perFunction: 2, minMinutes: 5 },
  scale: { perFunction: 10, minMinutes: 1 },
  enterprise: { perFunction: 20, minMinutes: 1 },
};
export const cronLimitsFor = (plan) => CRON_LIMITS[plan] ?? CRON_LIMITS.launch;

const FIELD_RE = /^[A-Za-z0-9*,/\-]+$/;
const DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

// How many times an hour the minute field fires; Infinity when it can't be read simply.
export function firesPerHour(minute) {
  if (minute === '*') return 60;
  const step = /^\*\/(\d{1,2})$/.exec(minute);
  if (step) return Math.ceil(60 / Math.max(1, Number(step[1])));
  if (/^\d{1,2}(,\d{1,2})*$/.test(minute)) return minute.split(',').length;
  const range = /^(\d{1,2})-(\d{1,2})(?:\/(\d{1,2}))?$/.exec(minute);
  if (range) return Math.ceil((Number(range[2]) - Number(range[1]) + 1) / Number(range[3] || 1));
  return Infinity;
}

// Standard cron weekdays (0–6 or 7, Sunday first) -> EventBridge's (1–7, Sunday = 1). Names stay as they are.
function weekdayField(field) {
  return field.replace(/\d+/g, (n) => String((Number(n) % 7) + 1));
}

// "*/15 * * * *" -> ["cron(0/15 * * * ? *)", null] or [null, problem]. EventBridge needs "?" in either
// the day-of-month or the weekday field, so a cron that sets both isn't accepted.
export function toScheduleExpression(cron) {
  const fields = String(cron || '').trim().split(/\s+/);
  if (fields.length !== 5 || !fields.every((f) => FIELD_RE.test(f))) {
    return [null, `“${cron}” isn’t a cron expression. Use five fields: minute hour day month weekday, such as "*/15 * * * *".`];
  }
  let [minute, hour, day, month, weekday] = fields;
  const star = (f) => f === '*' || f === '?';
  if (!star(day) && !star(weekday)) return [null, `“${cron}” sets both a day of the month and a weekday. Use * for one of them.`];
  const upper = weekday.toUpperCase();
  if (upper.includes('/')) return [null, 'Steps in the weekday field aren’t supported. List the days instead, such as 1,3,5.'];
  if (star(weekday) && day === '?') day = '*';
  if (/[A-Z]/.test(upper) && upper.split(/[,\-/]/).some((part) => /[A-Z]/.test(part) && !DAY_NAMES.includes(part))) {
    return [null, `“${weekday}” isn’t a weekday. Use 0–6 or SUN–SAT.`];
  }
  if (star(weekday)) weekday = '?';
  else { day = '?'; weekday = weekdayField(upper); }
  // EventBridge writes steps from a start ("0/15"), not from "*".
  const steps = (f) => f.replace(/^\*\//, '0/');
  return [`cron(${steps(minute)} ${steps(hour)} ${day === '*' ? '*' : steps(day)} ${steps(month)} ${weekday} *)`, null];
}

// lyrcloud.json "crons" -> [[{ cron, expression }], null] or [null, problem].
export function cleanCrons(crons, plan) {
  if (crons === undefined || crons === null) return [[], null];
  if (!Array.isArray(crons)) return [null, '"crons" must be a list such as ["*/15 * * * *"].'];
  const limits = cronLimitsFor(plan);
  if (crons.length > limits.perFunction) return [null, `Your plan allows ${limits.perFunction} cron trigger${limits.perFunction === 1 ? '' : 's'} per function.`];
  const out = [];
  for (const raw of crons) {
    if (typeof raw !== 'string') return [null, 'Each cron must be text, such as "0 * * * *".'];
    const cron = raw.trim().replace(/\s+/g, ' ');
    const [expression, problem] = toScheduleExpression(cron);
    if (problem) return [null, problem];
    if (firesPerHour(cron.split(' ')[0]) > 60 / limits.minMinutes) {
      return [null, `“${cron}” runs more often than every ${limits.minMinutes} minutes, the most your plan allows.`];
    }
    if (out.some((item) => item.cron === cron)) continue;
    out.push({ cron, expression });
  }
  return [out, null];
}

// Schedule names: lyrfn-<name>.<index> (function names never contain dots, so the prefix is exact).
export const scheduleName = (fn, index) => `lyrfn-${fn}.${index}`;
export const schedulePrefix = (fn) => `lyrfn-${fn}.`;

// What the scheduler sends the function; the runtime calls scheduled(controller, env, ctx).
export const scheduledEvent = (cron) => ({ lyrcloud: 'scheduled', cron });

// ---------------------------------------------------------------- status

// The app's status, in the spirit of other app platforms: live, suspended, deploying or failed.
export const appStatus = (item) => (item.suspended ? 'suspended' : item.status || 'deploying');
