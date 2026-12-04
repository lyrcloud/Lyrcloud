// Rules for Lyrcloud Workspaces (VS Code and a terminal in the browser): plan limits, input checks and
// the signed values the projects API and the workspace's gate (infra/workspace/gate.mjs) exchange.
// No AWS calls here. The gate keeps its own copy of sealToken/openToken/sign, and
// workspaces.test.mjs checks that both copies agree.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Fargate size, hours included each month, and the longest single session. Time past the included hours
// (and all of it on Launch) is paid by the minute from prepaid Lyrcloud credit (bought with Lyrpay, shared
// with managed hosting) at WORKSPACE_HOURLY_CENTS. Fargate costs Lyrcloud about $0.063 an hour at 1 vCPU and
// 4 GB and $0.122 at 2 vCPU and 8 GB (with the public IPv4 address), so the prices keep roughly 58% each.
export const WORKSPACE_SIZES = {
  standard: { label: '1 vCPU · 4 GB', cpu: 1024, memory: 4096, hourlyCents: 15 },
  large: { label: '2 vCPU · 8 GB', cpu: 2048, memory: 8192, hourlyCents: 30 },
};
export const WORKSPACE_LIMITS = {
  launch: { size: 'standard', hoursPerMonth: 0, maxSessionHours: 8 },
  scale: { size: 'standard', hoursPerMonth: 60, maxSessionHours: 8 },
  enterprise: { size: 'large', hoursPerMonth: 300, maxSessionHours: 12 },
};
export const STAFF_LIMITS = { ...WORKSPACE_LIMITS.enterprise, staff: true };
export const IDLE_MINUTES = 30;
// Paid time needs at least this much credit to start, so a session isn't over before VS Code loads.
export const MIN_PAID_MINUTES = 30;
// A snapshot of the home folder is one S3 PUT, so it must stay under 5 GB.
export const MAX_SNAPSHOT_BYTES = 4.5 * 1024 ** 3;

// { size, label, cpu, memory, hourlyCents, hoursPerMonth, maxSessionHours, staff? }
export function workspaceLimitsFor(plan, staff = false) {
  const limits = staff ? STAFF_LIMITS : WORKSPACE_LIMITS[plan] || WORKSPACE_LIMITS.launch;
  return { ...WORKSPACE_SIZES[limits.size], ...limits };
}

// Paid minutes cost hourlyCents/60 each, rounded up per session.
export const centsFor = (minutes, hourlyCents) => Math.ceil((minutes * hourlyCents) / 60);

// How long the next session may run: the included minutes left, then what the credit pays for, up to
// the session limit. Staff run free. Returns { minutes, includedLeft, paidMinutes }.
export function sessionBudget(limits, usedMinutes, creditCents) {
  const max = limits.maxSessionHours * 60;
  if (limits.staff) return { minutes: max, includedLeft: max, paidMinutes: 0 };
  const includedLeft = Math.max(0, limits.hoursPerMonth * 60 - usedMinutes);
  const paidMinutes = Math.max(0, Math.floor((Math.max(0, creditCents) * 60) / limits.hourlyCents));
  const paid = paidMinutes >= MIN_PAID_MINUTES || includedLeft >= 5 ? paidMinutes : 0;
  return { minutes: Math.min(max, includedLeft + paid), includedLeft, paidMinutes: paid };
}

// What a finished session of `minutes` costs, after the included minutes left when it ended.
export function sessionCharge(limits, minutes, usedBefore) {
  if (limits.staff) return { includedMinutes: minutes, paidMinutes: 0, cents: 0 };
  const includedMinutes = Math.min(minutes, Math.max(0, limits.hoursPerMonth * 60 - usedBefore));
  const paidMinutes = minutes - includedMinutes;
  return { includedMinutes, paidMinutes, cents: centsFor(paidMinutes, limits.hourlyCents) };
}

export const monthKey = (date = new Date()) => date.toISOString().slice(0, 7);

// Folders live under ~/projects. Letters, numbers, dot, dash and underscore; not "." or "..".
export function folderError(folder) {
  if (typeof folder !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(folder) || /^\.+$/.test(folder)) {
    return 'Use a folder name of letters, numbers, dots, dashes and underscores.';
  }
  return null;
}

export function branchError(branch) {
  if (!branch) return null;
  if (typeof branch !== 'string' || branch.length > 200 || !/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith('-') || branch.includes('..')) {
    return 'That isn’t a valid branch name.';
  }
  return null;
}

// Any https git URL without credentials in it (tokens go in their own field, so they never end up
// in the repository's config). Returns the cleaned URL or null.
export function cleanRemoteUrl(input) {
  const text = String(input || '').trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname.includes('.') || url.pathname.length < 2) return null;
  if (/[\s'"`$\\]/.test(text)) return null;
  url.hash = '';
  return url.toString();
}

export function folderFromUrl(url) {
  const last = String(url || '').replace(/\/+$/, '').replace(/\.git$/, '').split('/').pop() || 'project';
  return last.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+/, '').slice(0, 100) || 'project';
}

// The user name git sends with an access token, by host. Anything else uses what the person typed.
export function tokenUser(host, username) {
  if (username) return username;
  if (host === 'github.com') return 'x-access-token';
  if (host === 'gitlab.com' || host.startsWith('gitlab.')) return 'oauth2';
  if (host === 'bitbucket.org') return 'x-token-auth';
  return 'git';
}

// ---------------------------------------------------------------- values shared with the gate

const b64 = (buffer) => buffer.toString('base64url');
const tokenKey = (secret) => createHash('sha256').update(`lyr-ws-token:${secret}`).digest();
const macKey = (secret) => createHash('sha256').update(`lyr-ws-mac:${secret}`).digest();

// A launch token: encrypted (it can carry a git token) and short-lived. Only the gate that was
// started with `secret` can open it.
export function sealToken(secret, payload, ttlSeconds = 120) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', tokenKey(secret), iv);
  const body = JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds, n: b64(randomBytes(9)) });
  const data = Buffer.concat([cipher.update(body, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map(b64).join('.');
}

export function openToken(secret, token) {
  try {
    const [iv, tag, data] = String(token || '').split('.').map((part) => Buffer.from(part, 'base64url'));
    const decipher = createDecipheriv('aes-256-gcm', tokenKey(secret), iv);
    decipher.setAuthTag(tag);
    const payload = JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'));
    return payload.exp >= Math.floor(Date.now() / 1000) ? payload : null;
  } catch {
    return null;
  }
}

export const sign = (secret, purpose, value) => createHmac('sha256', macKey(secret)).update(`${purpose}:${value}`).digest('base64url');

export function signed(secret, purpose, value, mac) {
  const want = Buffer.from(sign(secret, purpose, value));
  const got = Buffer.from(String(mac || ''));
  return want.length === got.length && timingSafeEqual(want, got);
}

// "<unix seconds>.<mac>" for requests between the API and a gate, valid for five minutes.
export const stamp = (secret, purpose) => {
  const ts = Math.floor(Date.now() / 1000);
  return `${ts}.${sign(secret, purpose, ts)}`;
};

export function stampValid(secret, purpose, value) {
  const [ts, mac] = String(value || '').split('.');
  return Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) < 300 && signed(secret, purpose, ts, mac);
}
