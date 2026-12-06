// Lyrcloud Queues: the pure rules (names, plan limits, message checks, retry timing, keys).
// queue-service.mjs does the work. Nothing runs while a queue is idle: env.QUEUE.send() goes through the
// platform function, which invokes the consumer function asynchronously (Lambda's own event queue). Delayed
// messages and retry backoff wait in DynamoDB until a one-time EventBridge Scheduler entry releases them.
// Messages that fail every retry go to the queue's dead-letter list, where they can be replayed.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const QUEUE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const queueNameError = (name) => (typeof name === 'string' && QUEUE_NAME_RE.test(name)
  ? null
  : 'Queue names use 1–63 lowercase letters, digits and hyphens.');

// Messages a month (sends, not retries) and queues per account.
export const QUEUE_LIMITS = {
  launch: { queues: 5, messages: 100_000 },
  scale: { queues: 50, messages: 5_000_000 },
  enterprise: { queues: 250, messages: 50_000_000 },
};
export const queueLimitsFor = (plan) => QUEUE_LIMITS[plan] ?? QUEUE_LIMITS.launch;

export const MAX_BATCH = 100;
export const MAX_MESSAGE_BYTES = 128 * 1024;
export const MAX_BATCH_BYTES = 240 * 1024; // under Lambda's 256 KB async payload
export const MAX_DELAY_SECONDS = 12 * 3600;
export const MAX_RETRIES = 10;
export const DEFAULT_RETRIES = 3;
export const MAX_CONSUMERS = 10; // queues one function may consume
export const DEAD_DAYS = 14;
export const HELD_DAYS = 4;
const CONTENT_TYPES = ['json', 'text', 'bytes'];

export const newId = () => randomBytes(10).toString('hex');

// lyrcloud.json "queues": { "producers": { "JOBS": "jobs" }, "consumers": [{ "queue": "jobs", "maxRetries": 3, "retryDelay": 30 }] }
// -> [consumers, null] or [null, problem]. A consumer can also be just the queue's name.
export function cleanConsumers(queues) {
  const list = queues?.consumers;
  if (list === undefined || list === null) return [[], null];
  if (!Array.isArray(list)) return [null, '"queues.consumers" must be a list such as [{ "queue": "jobs" }].'];
  if (list.length > MAX_CONSUMERS) return [null, `A function can consume at most ${MAX_CONSUMERS} queues.`];
  const out = [];
  for (const raw of list) {
    const entry = typeof raw === 'string' ? { queue: raw } : raw;
    if (!entry || typeof entry !== 'object') return [null, 'Each consumer must be a queue name or { "queue": "name" }.'];
    const problem = queueNameError(entry.queue);
    if (problem) return [null, `queues.consumers: ${problem}`];
    const maxRetries = entry.maxRetries ?? DEFAULT_RETRIES;
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > MAX_RETRIES) return [null, `maxRetries must be a whole number from 0 to ${MAX_RETRIES}.`];
    const retryDelay = entry.retryDelay ?? 0;
    if (!Number.isInteger(retryDelay) || retryDelay < 0 || retryDelay > MAX_DELAY_SECONDS) return [null, `retryDelay is in seconds, from 0 to ${MAX_DELAY_SECONDS}.`];
    if (out.some((c) => c.queue === entry.queue)) return [null, `${entry.queue} is listed twice in queues.consumers.`];
    out.push({ queue: entry.queue, maxRetries, retryDelay });
  }
  return [out, null];
}

const delayError = (delay) => (delay === undefined || delay === null || (Number.isInteger(delay) && delay >= 0 && delay <= MAX_DELAY_SECONDS)
  ? null
  : `delaySeconds must be a whole number from 0 to ${MAX_DELAY_SECONDS} (12 hours).`);

// What a producer sends -> [[{ id, body, contentType, delaySeconds, timestamp, attempts }], null] or [null, problem].
// `body` is a JSON value (contentType json), text, or base64 (bytes).
export function prepareMessages(messages, now = Date.now()) {
  if (!Array.isArray(messages) || !messages.length) return [null, 'Send at least one message.'];
  if (messages.length > MAX_BATCH) return [null, `Send at most ${MAX_BATCH} messages at once.`];
  const out = [];
  let total = 0;
  for (const m of messages) {
    if (!m || typeof m !== 'object' || !('body' in m)) return [null, 'Each message needs a body.'];
    const contentType = m.contentType || 'json';
    if (!CONTENT_TYPES.includes(contentType)) return [null, 'contentType must be json, text or bytes.'];
    if (m.body === undefined) return [null, 'A message body can’t be undefined.'];
    if (contentType !== 'json' && typeof m.body !== 'string') return [null, `A ${contentType} message body must be a string.`];
    const problem = delayError(m.delaySeconds);
    if (problem) return [null, problem];
    const size = Buffer.byteLength(JSON.stringify(m.body));
    if (size > MAX_MESSAGE_BYTES) return [null, `Messages can be at most ${MAX_MESSAGE_BYTES / 1024} KB.`];
    total += size;
    out.push({ id: newId(), body: m.body, contentType, delaySeconds: m.delaySeconds || 0, timestamp: now, attempts: 1 });
  }
  if (total > MAX_BATCH_BYTES) return [null, `A batch can be at most ${MAX_BATCH_BYTES / 1024} KB in all.`];
  return [out, null];
}

// Seconds to wait before retry number `attempts` (1 = the first retry): the consumer's retryDelay, doubling
// each time, up to 12 hours. An explicit delay from message.retry({ delaySeconds }) wins.
export function retryDelayFor(attempts, base, explicit) {
  if (Number.isInteger(explicit) && explicit >= 0) return Math.min(explicit, MAX_DELAY_SECONDS);
  if (!base) return 0;
  return Math.min(base * 2 ** Math.max(0, attempts - 1), MAX_DELAY_SECONDS);
}

// What the consumer function receives; the runtime calls queue(batch, env, ctx).
export const deliveryEvent = (queue, messages) => ({
  lyrcloud: 'queue',
  queue,
  messages: messages.map(({ id, body, contentType, timestamp, attempts }) => ({ id, body, contentType, timestamp, attempts })),
});

// Splits messages into batches no bigger than Lambda's async payload.
export function batchesOf(messages) {
  const out = [];
  let current = [];
  let size = 0;
  for (const m of messages) {
    const bytes = Buffer.byteLength(JSON.stringify(m)) + 64;
    if (current.length && (size + bytes > MAX_BATCH_BYTES || current.length >= MAX_BATCH)) {
      out.push(current);
      current = [];
      size = 0;
    }
    current.push(m);
    size += bytes;
  }
  if (current.length) out.push(current);
  return out;
}

// One-time schedule expression for a moment: at(2026-12-06T10:15:00), UTC.
export const atExpression = (ms) => `at(${new Date(Math.ceil(ms / 1000) * 1000).toISOString().slice(0, 19)})`;

// The scheduler's release event is signed, so only Lyrcloud's own schedules can release waiting messages.
export function signRelease(secret, { owner, queue, batch }) {
  return createHmac('sha256', secret).update(`queue-release\n${owner}\n${queue}\n${batch}`).digest('base64url');
}
export function releaseSignatureOk(secret, event) {
  const expected = Buffer.from(signRelease(secret, event));
  const given = Buffer.from(String(event.sig || ''));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Data table keys.
export const queueKey = (owner, name) => ({ pk: `queue#${owner}`, sk: name });
export const queuesPk = (owner) => `queue#${owner}`;
export const deadPk = (owner, name) => `qdead#${owner}#${name}`;
export const heldPk = (owner, name) => `qheld#${owner}#${name}`;
export const waitingKey = (owner, name, batch) => ({ pk: `qwait#${owner}#${name}`, sk: batch });
export const queueUsageKey = (owner, month) => ({ pk: `qusage#${owner}`, sk: month });
export const monthOf = (date = new Date()) => date.toISOString().slice(0, 7);
export const sortableNow = (ms = Date.now()) => `${new Date(ms).toISOString()}#${newId()}`;
