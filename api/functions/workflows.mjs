// Lyrcloud Workflows: durable multi-step jobs that run in an Edge Function. The rules (names, durations,
// retries, plans, keys); workflow-service.mjs keeps instances and wakes them; runtime.mjs runs the steps.
//
// How it works:
//   - lyrcloud.json "workflows": { "SIGNUP": "signup" } makes this function run the workflow `signup`
//     (its default export has workflows.signup(event, step, env)) and puts a client on env.SIGNUP.
//   - Each step's result is saved. When a workflow sleeps, waits for an event, retries a step or crashes,
//     it stops; when it wakes, the function runs it again from the top and finished steps return their
//     saved results instantly, so the code picks up where it left off.
//   - Wake-ups are one-time EventBridge schedules (nothing runs while a workflow sleeps), signed so only
//     Lyrcloud can send them. Each attempt of each step is billed as a step.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const WORKFLOW_LIMITS = {
  launch: { workflows: 10, steps: 20_000 },
  scale: { workflows: 100, steps: 2_000_000 },
  enterprise: { workflows: 1_000, steps: 20_000_000 },
};
export const workflowLimitsFor = (plan) => WORKFLOW_LIMITS[plan] || WORKFLOW_LIMITS.launch;
export const STEP_CENTS_PER_MILLION = 2_000; // $2 per 100,000 steps past the plan, from credit

export const MAX_STATE_BYTES = 64 * 1024; // params, each step result, each event payload, the output
export const MAX_STEPS = 1_000; // per instance
export const MAX_SLEEP_MS = 365 * 86_400_000;
export const DEFAULT_WAIT_MS = 24 * 3_600_000;
export const KEEP_DAYS = 30; // finished instances and their steps
export const RUN_BUDGET_MS = 12_000; // a run hands over to a fresh one after this, well inside the 25 s timeout
export const WATCHDOG_MS = 10 * 60_000; // a run that never reports back (crash, timeout) is started again
export const MAX_CRASHES = 3;
export const INLINE_SLEEP_MS = 3_000; // shorter sleeps just wait

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;
export function workflowNameError(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name) || name.includes('--')) return 'Workflow names are 2–63 lowercase letters, digits and single hyphens, such as signup.';
  return null;
}
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export function instanceIdError(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) return 'Instance ids are 1–64 letters, digits, _ and -.';
  return null;
}
// Newest-first sortable ids for instances started without one.
export const newInstanceId = (ms = Date.now()) => `${(9_999_999_999_999 - ms).toString(36).padStart(9, '0')}-${randomBytes(5).toString('hex')}`;

// "10 seconds", "5 minutes", "2 hours", "3 days", "1 week", or milliseconds.
const UNITS = { ms: 1, millisecond: 1, second: 1_000, sec: 1_000, s: 1_000, minute: 60_000, min: 60_000, m: 60_000, hour: 3_600_000, h: 3_600_000, day: 86_400_000, d: 86_400_000, week: 604_800_000, w: 604_800_000 };
export function durationMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  const match = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+)\s*$/i.exec(String(value ?? ''));
  if (!match) return null;
  const word = match[2].toLowerCase();
  const unit = UNITS[word] ?? (word.endsWith('s') ? UNITS[word.slice(0, -1)] : undefined);
  return unit ? Number(match[1]) * unit : null;
}

// step.do(name, { retries: { limit, delay, backoff }, timeout }, fn)
export const DEFAULT_RETRIES = { limit: 3, delay: 10_000, backoff: 'exponential' };
export function cleanStepConfig(config = {}) {
  const r = config.retries || {};
  const limit = r.limit === undefined ? DEFAULT_RETRIES.limit : Number(r.limit);
  const delay = r.delay === undefined ? DEFAULT_RETRIES.delay : durationMs(r.delay);
  const backoff = r.backoff || DEFAULT_RETRIES.backoff;
  if (!Number.isInteger(limit) || limit < 0 || limit > 20) throw new Error('retries.limit must be 0–20.');
  if (delay === null || delay > 86_400_000) throw new Error('retries.delay must be a duration up to a day, such as "30 seconds".');
  if (!['constant', 'linear', 'exponential'].includes(backoff)) throw new Error('retries.backoff must be constant, linear or exponential.');
  const timeout = config.timeout === undefined ? null : durationMs(config.timeout);
  if (config.timeout !== undefined && (timeout === null || timeout <= 0)) throw new Error('timeout must be a duration, such as "20 seconds".');
  return { limit, delay, backoff, timeout };
}
// The wait before attempt `attempt + 1`, after `attempt` failed.
export function retryDelay({ delay, backoff }, attempt) {
  const ms = backoff === 'constant' ? delay : backoff === 'linear' ? delay * attempt : delay * 2 ** (attempt - 1);
  return Math.min(ms, 86_400_000);
}

export function sizeError(value, what) {
  if (value === undefined) return null;
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    return `${what} must be JSON (plain objects, arrays, strings, numbers, booleans).`;
  }
  if (text !== undefined && Buffer.byteLength(text) > MAX_STATE_BYTES) return `${what} must be under 64 KB.`;
  return null;
}

export const ACTIVE = new Set(['queued', 'running', 'sleeping', 'waiting']);
export const FINISHED = new Set(['complete', 'errored', 'terminated']);

// Billing past the plan, in whole cents.
export const overageCents = (steps, included) => Math.max(0, Math.ceil(((steps - included) * STEP_CENTS_PER_MILLION) / 1_000_000 - 1e-9));

// Wake-ups from schedules are signed, so only Lyrcloud's own schedules can wake an instance.
const wakeText = ({ owner, workflow, instance, version }) => `workflow-wake\n${owner}\n${workflow}\n${instance}\n${version}`;
export const signWake = (secret, wake) => createHmac('sha256', secret).update(wakeText(wake)).digest('base64url');
export function wakeSignatureOk(secret, event) {
  const expected = Buffer.from(signWake(secret, event));
  const given = Buffer.from(String(event.sig || ''));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Data table keys.
export const workflowKey = (owner, name) => ({ pk: `wf#${owner}`, sk: name });
export const workflowsPk = (owner) => `wf#${owner}`;
export const instancesPk = (owner, workflow) => `wfrun#${owner}#${workflow}`;
export const instanceKey = (owner, workflow, id) => ({ pk: instancesPk(owner, workflow), sk: id });
export const stepsPk = (owner, workflow, id) => `wfstep#${owner}#${workflow}#${id}`;
export const eventsPk = (owner, workflow, id) => `wfevt#${owner}#${workflow}#${id}`;
export const usageKey = (owner, month) => ({ pk: `wfusage#${owner}`, sk: month });
