// Lyrcloud Realtime: WebSocket channels for chat, live dashboards, notifications and multiplayer.
// The rules (plans, channel names, client tokens, prices); realtime-service.mjs does the work.
//
// How it fits together:
//   - One API Gateway WebSocket API for every customer. A browser connects with a short-lived client token
//     that names the owner, the channels it may join and publish to, and who the user is.
//   - Functions make those tokens with env.REALTIME.token({...}) (or the API), and send to channels with
//     env.REALTIME.publish(channel, data). Connected clients can publish too, if their token allows it.
//   - Billed by messages delivered (each frame to each connection counts once, as API Gateway bills it) and
//     by connection-minutes, both counted per owner per month. Past the plan, from Lyrcloud credit.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const REALTIME_LIMITS = {
  launch: { connections: 100, messages: 500_000, minutes: 1_000_000 },
  scale: { connections: 5_000, messages: 10_000_000, minutes: 20_000_000 },
  enterprise: { connections: 50_000, messages: 100_000_000, minutes: 200_000_000 },
};
export const realtimeLimitsFor = (plan) => REALTIME_LIMITS[plan] || REALTIME_LIMITS.launch;

// Overage from credit: $1.50 per million messages and $0.50 per million connection-minutes
// (API Gateway charges $1.00 and $0.25).
export const MESSAGE_CENTS_PER_MILLION = 150;
export const MINUTE_CENTS_PER_MILLION = 50;

// Everything owed this month past the plan, in whole cents (rounded up).
export function overageCentsFor(usage, limits) {
  const over = (used, included, rate) => Math.max(0, (used || 0) - included) * rate / 1_000_000;
  const cents = over(usage.messages, limits.messages, MESSAGE_CENTS_PER_MILLION) + over(usage.minutes, limits.minutes, MINUTE_CENTS_PER_MILLION);
  return Math.max(0, Math.ceil(cents - 1e-9));
}

export const MAX_DATA_BYTES = 32 * 1024; // API Gateway's frame limit is 128 KB; leave room for the envelope
export const MAX_CHANNELS_PER_CONNECTION = 50;
export const MAX_TOKEN_SECONDS = 24 * 3600;
export const DEFAULT_TOKEN_SECONDS = 3600;
export const MAX_FANOUT = 50_000;
export const CONNECTION_ROW_SECONDS = 3 * 3600; // API Gateway closes every connection within 2 hours

const CHANNEL_RE = /^[A-Za-z0-9_][A-Za-z0-9_:.@=-]{0,127}$/;
export function channelError(channel) {
  if (typeof channel !== 'string' || !CHANNEL_RE.test(channel)) {
    return 'Channel names are 1–128 letters, digits and _ : . @ = -, such as room-42 or user:ana.';
  }
  return null;
}

// "room-*" matches "room-1"; "*" matches every channel.
const PATTERN_RE = /^(\*|[A-Za-z0-9_][A-Za-z0-9_:.@=-]{0,127}\*?)$/;
export const patternMatches = (pattern, channel) => (pattern.endsWith('*') ? channel.startsWith(pattern.slice(0, -1)) : pattern === channel);
export const allowed = (patterns, channel) => (patterns || []).some((p) => patternMatches(p, channel));

// What a client may do: { user, channels, publish, info, presence, ttl } -> [clean, problem].
// presence: true tells a channel's other members when this user joins or leaves (each notice is a message).
export function cleanTokenRequest(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [null, 'Send the token options as an object.'];
  const list = (value, name) => {
    if (value === undefined || value === null || value === false) return [[], null];
    if (value === true) return [['*'], null];
    const items = typeof value === 'string' ? [value] : value;
    if (!Array.isArray(items) || items.length > MAX_CHANNELS_PER_CONNECTION || !items.every((p) => typeof p === 'string' && PATTERN_RE.test(p))) {
      return [null, `"${name}" must be channel names or patterns like "room-*" (at most ${MAX_CHANNELS_PER_CONNECTION}).`];
    }
    return [[...new Set(items)], null];
  };
  const [channels, channelsProblem] = list(raw.channels ?? ['*'], 'channels');
  if (channelsProblem) return [null, channelsProblem];
  if (!channels.length) return [null, 'Give the client at least one channel it may join.'];
  // publish: true lets the client send to every channel it may join; a list narrows it.
  const [publish, publishProblem] = raw.publish === true ? [channels, null] : list(raw.publish, 'publish');
  if (publishProblem) return [null, publishProblem];
  const user = raw.user === undefined || raw.user === null ? null : String(raw.user);
  if (user !== null && (!user || user.length > 128)) return [null, '"user" must be 1–128 characters.'];
  let info = null;
  if (raw.info !== undefined && raw.info !== null) {
    if (typeof raw.info !== 'object' || Array.isArray(raw.info)) return [null, '"info" must be an object, such as { "name": "Ana" }.'];
    if (Buffer.byteLength(JSON.stringify(raw.info)) > 1024) return [null, '"info" must be under 1 KB.'];
    info = raw.info;
  }
  const ttl = raw.ttl === undefined ? DEFAULT_TOKEN_SECONDS : Number(raw.ttl);
  if (!Number.isInteger(ttl) || ttl < 30 || ttl > MAX_TOKEN_SECONDS) return [null, `"ttl" must be 30–${MAX_TOKEN_SECONDS} seconds.`];
  if (raw.presence !== undefined && typeof raw.presence !== 'boolean') return [null, '"presence" must be true or false.'];
  if (raw.presence === true && user === null) return [null, 'presence needs a "user", so others know who joined.'];
  return [{ user, channels, publish, info, presence: raw.presence === true, ttl }, null];
}

// Client tokens: rt1.<payload>.<signature>, signed with a key derived from the platform secret.
const keyOf = (secret) => createHmac('sha256', secret).update('lyrcloud-realtime-v1').digest();
export function signClientToken(secret, owner, spec, nowSeconds = Math.floor(Date.now() / 1000)) {
  const payload = { o: owner, u: spec.user, c: spec.channels, p: spec.publish, i: spec.info, r: spec.presence ? 1 : 0, e: nowSeconds + spec.ttl };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', keyOf(secret)).update(body).digest('base64url');
  return { token: `rt1.${body}.${sig}`, expiresAt: new Date(payload.e * 1000).toISOString() };
}
export function readClientToken(secret, token, nowSeconds = Math.floor(Date.now() / 1000)) {
  const [version, body, sig] = String(token || '').split('.');
  if (version !== 'rt1' || !body || !sig) return null;
  const expected = createHmac('sha256', keyOf(secret)).update(body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!p.o || !(p.e > nowSeconds)) return null;
    return { owner: p.o, user: p.u ?? null, channels: p.c || [], publish: p.p || [], info: p.i ?? null, presence: p.r === 1, expiresAt: p.e };
  } catch {
    return null;
  }
}

// A frame from a client: { type, channel?, data?, ref? } -> [frame, problem].
const CLIENT_TYPES = new Set(['subscribe', 'unsubscribe', 'publish', 'presence', 'ping']);
export function parseClientFrame(text) {
  if (typeof text !== 'string' || text.length > MAX_DATA_BYTES + 1024) return [null, 'Frames must be JSON under 32 KB.'];
  let frame;
  try {
    frame = JSON.parse(text);
  } catch {
    return [null, 'Frames must be JSON, such as {"type":"subscribe","channel":"room-1"}.'];
  }
  if (!frame || typeof frame !== 'object' || !CLIENT_TYPES.has(frame.type)) return [null, 'type must be subscribe, unsubscribe, publish, presence or ping.'];
  const ref = typeof frame.ref === 'string' || typeof frame.ref === 'number' ? frame.ref : undefined;
  if (frame.type === 'ping') return [{ type: 'ping', ref }, null];
  const problem = channelError(frame.channel);
  if (problem) return [null, problem];
  if (frame.type === 'publish' && frame.data === undefined) return [null, 'publish needs data.'];
  return [{ type: frame.type, channel: frame.channel, data: frame.data, ref }, null];
}

export function dataError(data) {
  if (data === undefined) return 'Send some data.';
  const size = Buffer.byteLength(JSON.stringify(data) ?? '');
  return size > MAX_DATA_BYTES ? `Messages must be under ${MAX_DATA_BYTES / 1024} KB.` : null;
}

// Data table keys.
export const connKey = (id) => ({ pk: `rtconn#${id}`, sk: 'c' });
export const ownerConnsPk = (owner) => `rtconns#${owner}`;
export const subsPk = (owner, channel) => `rtsub#${owner}#${channel}`;
export const channelsPk = (owner) => `rtchans#${owner}`;
export const usageKey = (owner, month) => ({ pk: `rtusage#${owner}`, sk: month });
