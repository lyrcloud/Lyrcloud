import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  atExpression, batchesOf, cleanConsumers, deliveryEvent, MAX_BATCH, prepareMessages, queueLimitsFor, queueNameError,
  releaseSignatureOk, retryDelayFor, signRelease,
} from './queues.mjs';
import { runQueue, makeEnv } from './runtime.mjs';
import { cleanBindings } from './storage.mjs';

test('queue names', () => {
  assert.equal(queueNameError('jobs'), null);
  assert.equal(queueNameError('email-out-2'), null);
  assert.ok(queueNameError('Jobs'));
  assert.ok(queueNameError('-x'));
  assert.ok(queueNameError(''));
});

test('plan limits', () => {
  assert.equal(queueLimitsFor('launch').messages, 100_000);
  assert.equal(queueLimitsFor('scale').queues, 50);
  assert.equal(queueLimitsFor('nope').queues, 5);
});

test('consumers from lyrcloud.json', () => {
  assert.deepEqual(cleanConsumers(undefined), [[], null]);
  assert.deepEqual(cleanConsumers({ consumers: ['jobs'] })[0], [{ queue: 'jobs', maxRetries: 3, retryDelay: 0 }]);
  assert.deepEqual(cleanConsumers({ consumers: [{ queue: 'a', maxRetries: 0, retryDelay: 30 }] })[0], [{ queue: 'a', maxRetries: 0, retryDelay: 30 }]);
  assert.ok(cleanConsumers({ consumers: 'jobs' })[1]);
  assert.ok(cleanConsumers({ consumers: [{ queue: 'a', maxRetries: 11 }] })[1]);
  assert.ok(cleanConsumers({ consumers: ['a', 'a'] })[1]);
  assert.ok(cleanConsumers({ consumers: [{ queue: 'a', retryDelay: -1 }] })[1]);
});

test('producers become queue bindings', () => {
  const [bindings, problem] = cleanBindings({ queues: { producers: { JOBS: 'jobs' } } });
  assert.equal(problem, null);
  assert.deepEqual(bindings, [{ binding: 'JOBS', type: 'queue', name: 'jobs' }]);
  assert.ok(cleanBindings({ queues: { producers: { JOBS: 'Bad' } } })[1]);
  assert.ok(cleanBindings({ queues: { producers: { JOBS: 'jobs' } } }, { JOBS: 'x' })[1]);
  assert.ok(cleanBindings({ queues: [] })[1]);
});

test('messages are checked and stamped', () => {
  const [out, problem] = prepareMessages([{ body: { a: 1 } }, { body: 'hi', contentType: 'text', delaySeconds: 60 }], 1000);
  assert.equal(problem, null);
  assert.equal(out.length, 2);
  assert.equal(out[0].contentType, 'json');
  assert.equal(out[0].attempts, 1);
  assert.equal(out[0].timestamp, 1000);
  assert.equal(out[1].delaySeconds, 60);
  assert.notEqual(out[0].id, out[1].id);
  assert.ok(prepareMessages([])[1]);
  assert.ok(prepareMessages(Array.from({ length: MAX_BATCH + 1 }, () => ({ body: 1 })))[1]);
  assert.ok(prepareMessages([{ body: 1, delaySeconds: 50_000 }])[1]);
  assert.ok(prepareMessages([{ body: 'x'.repeat(140 * 1024) }])[1]);
  assert.ok(prepareMessages([{ body: 1, contentType: 'xml' }])[1]);
  assert.ok(prepareMessages([{ nobody: 1 }])[1]);
});

test('retry delays double from retryDelay, capped at 12 hours', () => {
  assert.equal(retryDelayFor(1, 0), 0);
  assert.equal(retryDelayFor(1, 30), 30);
  assert.equal(retryDelayFor(3, 30), 120);
  assert.equal(retryDelayFor(30, 30), 43200);
  assert.equal(retryDelayFor(2, 30, 5), 5);
});

test('batches stay under the async payload limit', () => {
  const big = Array.from({ length: 30 }, (_, i) => ({ id: String(i), body: 'x'.repeat(20_000) }));
  const batches = batchesOf(big);
  assert.ok(batches.length > 1);
  assert.equal(batches.flat().length, 30);
  assert.equal(batchesOf(Array.from({ length: 250 }, (_, i) => ({ id: i, body: 1 }))).length, 3);
});

test('schedule expressions and signed releases', () => {
  assert.equal(atExpression(Date.parse('2026-12-06T10:15:00.400Z')), 'at(2026-12-06T10:15:01)');
  const event = { owner: 'u1', queue: 'jobs', batch: 'b1' };
  const sig = signRelease('s', event);
  assert.ok(releaseSignatureOk('s', { ...event, sig }));
  assert.ok(!releaseSignatureOk('s', { ...event, queue: 'other', sig }));
  assert.ok(!releaseSignatureOk('s', { ...event }));
});

test('env.QUEUE sends through the platform', async () => {
  const calls = [];
  const env = makeEnv({}, [{ binding: 'JOBS', type: 'queue', name: 'jobs' }], async (req) => { calls.push(req); return { ids: ['x'] }; });
  await env.JOBS.send({ a: 1 });
  await env.JOBS.send('hi', { contentType: 'text', delaySeconds: 5 });
  await env.JOBS.send(new Uint8Array([1, 2]));
  await env.JOBS.sendBatch([{ body: 1 }, { body: 2, delaySeconds: 9 }], { delaySeconds: 3 });
  assert.deepEqual(calls[0], { op: 'queue.send', store: 'jobs', messages: [{ body: { a: 1 }, contentType: 'json', delaySeconds: undefined }] });
  assert.deepEqual(calls[1].messages[0], { body: 'hi', contentType: 'text', delaySeconds: 5 });
  assert.deepEqual(calls[2].messages[0], { body: 'AQI=', contentType: 'bytes', delaySeconds: undefined });
  assert.deepEqual(calls[3].messages.map((m) => m.delaySeconds), [3, 9]);
});

test('the consumer runtime acks, retries, and retries everything unacked when queue() throws', async () => {
  const event = deliveryEvent('jobs', [
    { id: 'a', body: { n: 1 }, contentType: 'json', timestamp: 1, attempts: 1 },
    { id: 'b', body: 'AQI=', contentType: 'bytes', timestamp: 1, attempts: 2 },
    { id: 'c', body: 'x', contentType: 'text', timestamp: 1, attempts: 1 },
  ]);
  let calls = [];
  const call = async (req) => { calls.push(req); return {}; };
  const seen = [];
  const ok = await runQueue({ default: { async queue(batch) {
    for (const m of batch.messages) seen.push([m.id, m.attempts, m.body instanceof ArrayBuffer ? 'bytes' : m.body]);
    batch.messages[1].retry({ delaySeconds: 7 });
  } } }, event, {}, call);
  assert.deepEqual(seen, [['a', 1, { n: 1 }], ['b', 2, 'bytes'], ['c', 1, 'x']]);
  assert.deepEqual(ok, { ok: true, acked: 2, retried: 1 });
  assert.equal(calls[0].op, 'queue.retry');
  assert.deepEqual(calls[0].items.map((i) => [i.message.id, i.delaySeconds]), [['b', 7]]);

  calls = [];
  const failed = await runQueue({ default: { async queue(batch) { batch.messages[0].ack(); throw new Error('boom'); } } }, event, {}, call);
  assert.equal(failed.ok, false);
  assert.deepEqual(calls[0].items.map((i) => i.message.id), ['b', 'c']);
  assert.match(calls[0].items[0].error, /boom/);

  calls = [];
  await runQueue({ default: { async queue() {} } }, event, {}, call);
  assert.deepEqual(calls, [], 'returning acknowledges everything');

  calls = [];
  const missing = await runQueue({ default: { fetch() {} } }, event, {}, call);
  assert.equal(missing.ok, false);
  assert.equal(calls[0].items.length, 3);
});
