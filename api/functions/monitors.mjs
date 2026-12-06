// Lyrcloud Uptime Monitors: the rules. Plans, what a monitor may check, one check, up/down decisions and alerts.
//
// One EventBridge rule sends { task: 'monitor-run' } to the API every minute; monitor-service.mjs checks every
// monitor due that minute (dueNow) in one parallel batch. No schedule per monitor, nothing running in between.
// A monitor turns "down" after CONFIRM_FAILS failed checks in a row, and alerts (email, webhook) go out only
// when it goes down and when it comes back.
import { createHash, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { blockedHost } from './browser.mjs';
import { privateAddress } from './images.mjs';

export const MONITOR_LIMITS = {
  launch: { monitors: 10, minInterval: 5, pages: 1 },
  scale: { monitors: 50, minInterval: 1, pages: 10 },
  enterprise: { monitors: 500, minInterval: 1, pages: 100 },
};
export const monitorLimitsFor = (plan) => MONITOR_LIMITS[plan] || MONITOR_LIMITS.launch;

export const INTERVALS = [1, 2, 5, 10, 15, 30, 60]; // minutes
export const METHODS = ['GET', 'HEAD'];
export const DEFAULT_TIMEOUT = 10; // seconds
export const MAX_TIMEOUT = 15; // the whole run must fit in the API function's 29 s
export const CONFIRM_FAILS = 2;
export const MAX_EMAILS = 5;
export const MAX_REDIRECTS = 5;
export const MAX_BODY_BYTES = 1024 * 1024; // keyword checks read at most this much
export const HISTORY_DAYS = 90;
export const INCIDENT_DAYS = 90;
export const USER_AGENT = 'LyrcloudMonitor/1.0 (+https://www.lyrcloud.com/products/monitors/)';

export const newMonitorId = () => `m_${randomBytes(8).toString('base64url')}`;
export const MONITOR_ID_RE = /^m_[A-Za-z0-9_-]{11}$/;
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;

// Rows (data table).
export const ALL_PK = 'mon#all'; // sk <id>: every monitor, read once a minute by the runner
export const histKey = (id, hour) => ({ pk: `mhist#${id}`, sk: hour });
export const incidentsPk = (owner) => `minc#${owner}`;
export const pagesPk = (owner) => `mpage#${owner}`;
export const slugKey = (slug) => ({ pk: `mslug#${slug}`, sk: 'p' });

export const hourOf = (d = new Date()) => new Date(d).toISOString().slice(0, 13);
export const minuteOf = (ms = Date.now()) => Math.floor(ms / 60_000);
// Each monitor gets a fixed minute within its interval, so checks spread out instead of all firing at :00.
export const offsetOf = (id) => createHash('sha256').update(String(id)).digest().readUInt32BE(0);
export const dueNow = (id, interval, minute) => minute % interval === offsetOf(id) % interval;

class MonitorInputError extends Error {}
export { MonitorInputError };
const bad = (message) => {
  throw new MonitorInputError(message);
};

// "200-299", "200,301,302", "2xx" or "200-399, 418" -> [[lo, hi], ...]
export function parseExpect(raw = '200-299') {
  const parts = String(raw).split(',').map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (!parts.length || parts.length > 10) return null;
  const ranges = [];
  for (const p of parts) {
    let m;
    if ((m = /^([1-5])xx$/.exec(p))) ranges.push([Number(m[1]) * 100, Number(m[1]) * 100 + 99]);
    else if ((m = /^(\d{3})-(\d{3})$/.exec(p)) && Number(m[1]) <= Number(m[2])) ranges.push([Number(m[1]), Number(m[2])]);
    else if ((m = /^(\d{3})$/.exec(p))) ranges.push([Number(m[1]), Number(m[1])]);
    else return null;
  }
  return ranges.every(([lo, hi]) => lo >= 100 && hi <= 599) ? ranges : null;
}
export const statusMatches = (expect, code) => (parseExpect(expect) || []).some(([lo, hi]) => code >= lo && code <= hi);

function urlProblem(raw, name) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return `${name} must be a full address, such as https://example.com.`;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return `${name} must start with https:// or http://.`;
  if (String(raw).length > 2048) return `${name} must be at most 2,048 characters.`;
  if (url.username || url.password) return `${name} can’t include a user name or password.`;
  if (blockedHost(url.hostname)) return `${name} must be a public address; Lyrcloud can’t reach addresses inside a network.`;
  return null;
}
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

// A monitor from the API (create, or a change to `existing`) -> the stored fields, or MonitorInputError.
export function cleanMonitor(body = {}, plan = 'launch', existing = null) {
  const limits = monitorLimitsFor(plan);
  const has = (k) => body[k] !== undefined && body[k] !== null;
  const out = existing ? { ...existing } : { method: 'GET', interval: Math.max(5, limits.minInterval), timeout: DEFAULT_TIMEOUT, expect: '200-299', keyword: null, keywordMode: 'contains', emails: [], webhook: null, paused: false };
  if (has('url') || !existing) {
    const problem = urlProblem(body.url, 'url');
    if (problem) bad(problem);
    out.url = String(body.url);
  }
  if (has('name') || !existing) {
    const name = has('name') ? String(body.name).trim() : new URL(out.url).hostname;
    if (!name || name.length > 60) bad('name must be 1 to 60 characters.');
    out.name = name;
  }
  if (has('method')) {
    const method = String(body.method).toUpperCase();
    if (!METHODS.includes(method)) bad('method must be GET or HEAD.');
    out.method = method;
  }
  if (has('interval')) {
    const interval = Number(body.interval);
    if (!INTERVALS.includes(interval)) bad(`interval must be one of ${INTERVALS.join(', ')} minutes.`);
    if (interval < limits.minInterval) bad(`Your plan checks at most every ${limits.minInterval} minutes. Upgrade to Scale for 1-minute checks.`);
    out.interval = interval;
  }
  if (has('timeout')) {
    const timeout = Number(body.timeout);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT) bad(`timeout must be 1 to ${MAX_TIMEOUT} seconds.`);
    out.timeout = timeout;
  }
  if (has('expect')) {
    if (!parseExpect(body.expect)) bad('expect must be status codes such as 200, 200-299, 2xx or 200,301.');
    out.expect = String(body.expect).replace(/\s+/g, '');
  }
  if (body.keyword !== undefined) {
    const keyword = body.keyword === null || body.keyword === '' ? null : String(body.keyword);
    if (keyword && keyword.length > 100) bad('keyword must be at most 100 characters.');
    out.keyword = keyword;
  }
  if (has('keywordMode')) {
    if (!['contains', 'absent'].includes(body.keywordMode)) bad('keywordMode must be contains or absent.');
    out.keywordMode = body.keywordMode;
  }
  if (out.keyword && out.method === 'HEAD') bad('A keyword check needs the page, so use GET.');
  if (has('emails')) {
    const list = Array.isArray(body.emails) ? body.emails : String(body.emails).split(',');
    const emails = [...new Set(list.map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
    if (emails.length > MAX_EMAILS) bad(`Alert at most ${MAX_EMAILS} email addresses.`);
    const wrong = emails.find((e) => !EMAIL_RE.test(e) || e.length > 254);
    if (wrong) bad(`${wrong} isn’t an email address.`);
    out.emails = emails;
  }
  if (body.webhook !== undefined) {
    const webhook = body.webhook === null || body.webhook === '' ? null : String(body.webhook);
    if (webhook) {
      const problem = urlProblem(webhook, 'webhook');
      if (problem) bad(problem);
      if (!webhook.startsWith('https://')) bad('webhook must start with https://.');
    }
    out.webhook = webhook;
  }
  if (has('paused')) {
    if (typeof body.paused !== 'boolean') bad('paused must be true or false.');
    out.paused = body.paused;
  }
  return out;
}

export function cleanPage(body = {}, existing = null) {
  const out = existing ? { ...existing } : {};
  if (!existing) {
    const slug = String(body.slug || '').toLowerCase();
    if (!SLUG_RE.test(slug)) bad('slug must be 3 to 40 lowercase letters, numbers or dashes, such as acme-status.');
    out.slug = slug;
  }
  if (body.title !== undefined || !existing) {
    const title = String(body.title ?? '').trim() || 'Service status';
    if (title.length > 80) bad('title must be at most 80 characters.');
    out.title = title;
  }
  if (body.monitors !== undefined || !existing) {
    const ids = Array.isArray(body.monitors) ? body.monitors : [];
    if (ids.length > 50) bad('A status page shows at most 50 monitors.');
    if (ids.some((id) => !MONITOR_ID_RE.test(String(id)))) bad('monitors must be monitor ids (m_…).');
    out.monitors = [...new Set(ids.map(String))];
  }
  return out;
}

// Can this host be fetched? Names are resolved and refused when any address is private.
export async function publicHost(hostname, resolve = lookup) {
  if (blockedHost(hostname)) return false;
  const host = String(hostname).replace(/^\[|\]$/g, '');
  if (/^[\d.]+$/.test(host) || host.includes(':')) return true;
  try {
    const all = await resolve(host, { all: true });
    return all.length > 0 && !all.some((a) => privateAddress(a.address));
  } catch {
    return null; // the name doesn't resolve
  }
}

// One check -> { ok, status, ms, error }. Redirects are followed by hand so every hop is checked.
export async function checkOnce(monitor, { fetch = globalThis.fetch, resolve = lookup, now = () => performance.now() } = {}) {
  const started = now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), (monitor.timeout || DEFAULT_TIMEOUT) * 1000);
  const done = (ok, status, error) => ({ ok, status: status ?? null, ms: Math.max(0, Math.round(now() - started)), error: error || null });
  try {
    let url = new URL(monitor.url);
    for (let hop = 0; ; hop += 1) {
      const allowed = await publicHost(url.hostname, resolve);
      if (allowed === null) return done(false, null, `DNS: ${url.hostname} doesn’t resolve`);
      if (!allowed) return done(false, null, `${url.hostname} points inside a network`);
      const res = await fetch(url, { method: monitor.method || 'GET', redirect: 'manual', signal: controller.signal, headers: { 'user-agent': USER_AGENT, accept: '*/*' } });
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location && !statusMatches(monitor.expect, res.status)) {
        res.body?.cancel?.().catch(() => {});
        if (hop >= MAX_REDIRECTS) return done(false, res.status, 'Too many redirects');
        url = new URL(location, url);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return done(false, res.status, 'Redirected away from the web');
        continue;
      }
      if (!statusMatches(monitor.expect, res.status)) {
        res.body?.cancel?.().catch(() => {});
        return done(false, res.status, `HTTP ${res.status}, expected ${monitor.expect}`);
      }
      if (monitor.keyword) {
        const text = await readText(res, MAX_BODY_BYTES);
        const found = text.includes(monitor.keyword);
        if (monitor.keywordMode === 'absent' ? found : !found) return done(false, res.status, monitor.keywordMode === 'absent' ? `Found “${monitor.keyword}”` : `“${monitor.keyword}” not found`);
      } else {
        res.body?.cancel?.().catch(() => {});
      }
      return done(true, res.status);
    }
  } catch (err) {
    if (controller.signal.aborted) return done(false, null, `Timed out after ${monitor.timeout || DEFAULT_TIMEOUT} s`);
    const cause = err?.cause?.code || err?.cause?.message || err?.message || 'Connection failed';
    return done(false, null, String(cause).includes('CERT') || String(cause).includes('certificate') ? `TLS: ${cause}` : `Connection: ${cause}`);
  } finally {
    clearTimeout(timer);
  }
}

async function readText(res, max) {
  if (!res.body?.getReader) return (await res.text()).slice(0, max);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  while (size < max) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  reader.cancel().catch(() => {});
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).subarray(0, max).toString('utf8');
}

// The state after a check: { status, fails, event: 'down' | 'up' | null }.
export function transition(prev = {}, result) {
  const was = prev.status || 'pending';
  if (result.ok) return { status: 'up', fails: 0, event: was === 'down' ? 'up' : null };
  const fails = (prev.fails || 0) + 1;
  if (was === 'down') return { status: 'down', fails, event: null };
  if (fails >= CONFIRM_FAILS) return { status: 'down', fails, event: 'down' };
  return { status: was, fails, event: null };
}

const duration = (ms) => {
  const m = Math.round(ms / 60_000);
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min`;
};
export function alertMessage(monitor, event, result, downSince) {
  const down = event === 'down';
  const subject = down ? `🔴 ${monitor.name} is down` : `🟢 ${monitor.name} is back up`;
  const detail = down ? `${result.error || 'The check failed'}.` : `It was down for ${duration(Date.now() - new Date(downSince || Date.now()).getTime())}. Responded in ${result.ms} ms.`;
  const text = `${subject}\n\n${monitor.url}\n${detail}\n\nManage monitors: https://www.lyrcloud.com/dash/#/monitors`;
  return { subject, text, short: `${subject}: ${monitor.url} (${down ? result.error || 'failed' : `${result.ms} ms`})` };
}

// Uptime as a percentage from hour buckets { checks, ups }.
export function uptimeOf(buckets) {
  const checks = buckets.reduce((n, b) => n + (b.checks || 0), 0);
  if (!checks) return null;
  return Math.floor((buckets.reduce((n, b) => n + (b.ups || 0), 0) / checks) * 10_000) / 100;
}
