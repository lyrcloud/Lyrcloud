// Lyrcloud Queues: sending, delivering, retrying and dead-lettering messages (rules in queues.mjs).
// Used by the platform function (env.QUEUE.send() and the consumer runtime's retries) and by the API
// (/queues routes, deploys that attach consumers, suspend and delete).
//
// Data table rows:
//   queue#<owner>            sk <name>   { consumer, consumerPaused, maxRetries, retryDelay, sent, deadCount, heldCount }
//   qheld#<owner>#<name>     sk <time>   messages waiting for a consumer (no consumer yet, or it's suspended)
//   qwait#<owner>#<name>     sk <batch>  delayed messages, released by a one-time schedule
//   qdead#<owner>#<name>     sk <time>   messages that failed every retry
//   qusage#<owner>           sk <month>  { messages } for the plan's monthly allowance
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { CreateScheduleCommand } from '@aws-sdk/client-scheduler';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  atExpression, batchesOf, DEAD_DAYS, deadPk, deliveryEvent, HELD_DAYS, heldPk, monthOf, newId, prepareMessages,
  queueKey, queueLimitsFor, queueNameError, queuesPk, queueUsageKey, releaseSignatureOk, retryDelayFor, signRelease,
  sortableNow, waitingKey,
} from './queues.mjs';
import { StorageError } from './storage.mjs';

const ttl = (seconds) => Math.floor(Date.now() / 1000) + seconds;
const days = (n) => n * 86400;

// deps: { ddb, lambda, scheduler, dataTable, scheduleGroup, schedulerRoleArn, platformArn, secret: async () => string,
//         planOf: async (owner) => plan, functionName: (fn) => Lambda name }
export function createQueueService(deps) {
  const T = () => deps.dataTable;
  const get = async (Key) => (await deps.ddb.send(new GetCommand({ TableName: T(), Key }))).Item;
  const put = (Item, extra = {}) => deps.ddb.send(new PutCommand({ TableName: T(), Item, ...extra }));
  const del = (Key) => deps.ddb.send(new DeleteCommand({ TableName: T(), Key }));
  const update = (Key, UpdateExpression, ExpressionAttributeValues, extra = {}) => deps.ddb.send(new UpdateCommand({
    TableName: T(), Key, UpdateExpression, ExpressionAttributeValues, ...extra,
  }));
  async function rowsOf(pk) {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await deps.ddb.send(new QueryCommand({ TableName: T(), KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk }, ExclusiveStartKey }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }
  const listQueues = async (owner) => (await rowsOf(queuesPk(owner))).sort((a, b) => a.sk.localeCompare(b.sk));

  // ---------------------------------------------------------------- queues and consumers

  // Makes sure each named queue exists, within the plan's number of queues.
  async function ensureQueues(owner, names, plan, existing) {
    const rows = existing || (await listQueues(owner));
    const have = new Set(rows.map((r) => r.sk));
    const fresh = [...new Set(names)].filter((n) => !have.has(n));
    const limit = queueLimitsFor(plan).queues;
    if (rows.length + fresh.length > limit) throw new StorageError(403, `Your plan includes ${limit} queues. Delete one with lyrcloud queues delete, or upgrade your plan.`);
    for (const name of fresh) {
      const row = { ...queueKey(owner, name), name, consumer: null, maxRetries: 3, retryDelay: 0, sent: 0, deadCount: 0, heldCount: 0, createdAt: new Date().toISOString() };
      try {
        await put(row, { ConditionExpression: 'attribute_not_exists(pk)' });
      } catch (err) {
        if (err?.name !== 'ConditionalCheckFailedException') throw err;
      }
      rows.push(row);
    }
    return rows;
  }

  // At deploy: function `fn` produces to `producers` and consumes `consumers`. A queue has one consumer.
  async function syncFunction(owner, fn, consumers, producers, plan, paused = false) {
    const rows = await listQueues(owner);
    for (const c of consumers) {
      const row = rows.find((r) => r.sk === c.queue);
      if (row?.consumer && row.consumer !== fn) throw new StorageError(409, `The queue ${c.queue} already has a consumer, ${row.consumer}. A queue has one consumer function.`);
    }
    await ensureQueues(owner, [...consumers.map((c) => c.queue), ...producers], plan, rows);
    for (const row of rows) {
      if (row.consumer === fn && !consumers.some((c) => c.queue === row.sk)) {
        await update(queueKey(owner, row.sk), 'SET consumer = :n, consumerPaused = :f', { ':n': null, ':f': false });
      }
    }
    for (const c of consumers) {
      const before = rows.find((r) => r.sk === c.queue);
      await update(queueKey(owner, c.queue), 'SET consumer = :c, maxRetries = :m, retryDelay = :r, consumerPaused = :p', {
        ':c': fn, ':m': c.maxRetries, ':r': c.retryDelay, ':p': paused,
      });
      if (!paused && (before?.heldCount || 0) > 0) await flushHeld(owner, c.queue);
    }
  }

  async function detachFunction(owner, fn) {
    for (const row of await listQueues(owner)) {
      if (row.consumer === fn) await update(queueKey(owner, row.sk), 'SET consumer = :n, consumerPaused = :f', { ':n': null, ':f': false });
    }
  }

  async function setConsumerPaused(owner, fn, paused) {
    for (const row of await listQueues(owner)) {
      if (row.consumer !== fn) continue;
      await update(queueKey(owner, row.sk), 'SET consumerPaused = :p', { ':p': paused });
      if (!paused && (row.heldCount || 0) > 0) await flushHeld(owner, row.sk);
    }
  }

  // ---------------------------------------------------------------- moving messages

  async function invoke(fn, payload) {
    await deps.lambda.send(new InvokeCommand({ FunctionName: deps.functionName(fn), InvocationType: 'Event', Payload: Buffer.from(JSON.stringify(payload)) }));
  }

  async function hold(owner, name, messages) {
    await put({ pk: heldPk(owner, name), sk: sortableNow(), messages, expiresAt: ttl(days(HELD_DAYS)) });
    await update(queueKey(owner, name), 'ADD heldCount :n', { ':n': messages.length });
  }

  async function wait(owner, name, messages, seconds) {
    const batch = newId();
    await put({ ...waitingKey(owner, name, batch), messages, expiresAt: ttl(seconds + days(2)) });
    await deps.scheduler.send(new CreateScheduleCommand({
      Name: `lyrq-${batch}`, GroupName: deps.scheduleGroup, ScheduleExpression: atExpression(Date.now() + seconds * 1000), ScheduleExpressionTimezone: 'UTC',
      FlexibleTimeWindow: { Mode: 'OFF' }, ActionAfterCompletion: 'DELETE', Description: `Lyrcloud queue ${name}: delayed messages`,
      Target: {
        Arn: deps.platformArn, RoleArn: deps.schedulerRoleArn, RetryPolicy: { MaximumRetryAttempts: 5 },
        Input: JSON.stringify({ lyrcloud: 'queue-release', owner, queue: name, batch, sig: signRelease(await deps.secret(), { owner, queue: name, batch }) }),
      },
    }));
  }

  // Sends messages on their way: to the consumer now, after their delay, or held when there's no consumer.
  async function dispatch(owner, row, messages) {
    if (!messages.length) return;
    if (!row.consumer || row.consumerPaused) return hold(owner, row.sk, messages.map((m) => ({ ...m, delaySeconds: 0 })));
    const byDelay = new Map();
    for (const m of messages) {
      const delay = m.delaySeconds || 0;
      if (!byDelay.has(delay)) byDelay.set(delay, []);
      byDelay.get(delay).push({ ...m, delaySeconds: 0 });
    }
    for (const [delay, group] of byDelay) {
      if (delay > 0) {
        await wait(owner, row.sk, group, delay);
        continue;
      }
      for (const batch of batchesOf(group)) {
        try {
          await invoke(row.consumer, deliveryEvent(row.sk, batch));
        } catch (err) {
          if (err?.name !== 'ResourceNotFoundException') throw err;
          await hold(owner, row.sk, batch); // the consumer was deleted
        }
      }
    }
  }

  async function flushHeld(owner, name) {
    const row = await get(queueKey(owner, name));
    if (!row) return 0;
    let moved = 0;
    for (const held of await rowsOf(heldPk(owner, name))) {
      await del({ pk: held.pk, sk: held.sk });
      await dispatch(owner, { ...row, heldCount: 0 }, held.messages || []);
      moved += (held.messages || []).length;
    }
    await update(queueKey(owner, name), 'SET heldCount = :z', { ':z': 0 });
    return moved;
  }

  // env.QUEUE.send() / sendBatch(), and POST /queues/{name}/messages.
  async function send(owner, name, rawMessages) {
    const problem = queueNameError(name);
    if (problem) throw new StorageError(400, problem);
    const [messages, messageProblem] = prepareMessages(rawMessages);
    if (messageProblem) throw new StorageError(400, messageProblem);
    const row = await get(queueKey(owner, name));
    if (!row) throw new StorageError(404, `You have no queue called ${name}. Add it to "queues" in lyrcloud.json and deploy, or run lyrcloud queues create ${name}.`);
    const limit = queueLimitsFor(await deps.planOf(owner)).messages;
    const room = limit - messages.length;
    try {
      await update(queueUsageKey(owner, monthOf()), 'ADD messages :n', { ':n': messages.length, ':room': room }, {
        ConditionExpression: 'attribute_not_exists(messages) OR messages <= :room',
      });
    } catch (err) {
      if (err?.name === 'ConditionalCheckFailedException' || room < 0) throw new StorageError(429, `Your plan’s ${limit.toLocaleString('en-US')} queue messages for this month are used up. Upgrade your plan for more.`);
      throw err;
    }
    await update(queueKey(owner, name), 'ADD sent :n', { ':n': messages.length });
    await dispatch(owner, row, messages);
    return { ids: messages.map((m) => m.id), queued: messages.length };
  }

  // From the consumer's runtime: messages to try again (or, past maxRetries, to dead-letter).
  // items: [{ message: { id, body, contentType, timestamp, attempts }, delaySeconds?, error? }]
  async function retry(who, name, items) {
    const row = await get(queueKey(who.owner, name));
    if (!row || row.consumer !== who.fn) throw new StorageError(403, `${who.fn} isn’t the consumer of ${name}.`);
    if (!Array.isArray(items) || items.length > 1000) throw new StorageError(400, 'Send the messages to retry as a list.');
    const again = [];
    const dead = [];
    for (const item of items) {
      const m = item?.message;
      if (!m?.id) continue;
      const attempts = Number(m.attempts) || 1;
      if (attempts > row.maxRetries) dead.push({ id: m.id, body: m.body, contentType: m.contentType, timestamp: m.timestamp, attempts, error: item.error ? String(item.error).slice(0, 500) : null });
      else again.push({ id: m.id, body: m.body, contentType: m.contentType, timestamp: m.timestamp, attempts: attempts + 1, delaySeconds: retryDelayFor(attempts, row.retryDelay, item.delaySeconds) });
    }
    if (dead.length) {
      await put({ pk: deadPk(who.owner, name), sk: sortableNow(), messages: dead, expiresAt: ttl(days(DEAD_DAYS)) });
      await update(queueKey(who.owner, name), 'ADD deadCount :n', { ':n': dead.length });
    }
    await dispatch(who.owner, row, again);
    return { retried: again.length, dead: dead.length };
  }

  // The one-time schedule's event: delivers a batch whose delay is over.
  async function release(event) {
    if (!releaseSignatureOk(await deps.secret(), event)) return { ok: false };
    const key = waitingKey(event.owner, event.queue, event.batch);
    const waiting = await get(key);
    if (!waiting) return { ok: true, released: 0 };
    await del(key);
    const row = await get(queueKey(event.owner, event.queue));
    if (row) await dispatch(event.owner, row, waiting.messages || []);
    return { ok: true, released: (waiting.messages || []).length };
  }

  // ---------------------------------------------------------------- dead letters

  async function deadOf(owner, name, limit = 100) {
    const rows = (await rowsOf(deadPk(owner, name))).sort((a, b) => b.sk.localeCompare(a.sk));
    const out = [];
    for (const row of rows) {
      for (const m of row.messages || []) {
        if (out.length >= limit) return out;
        out.push({ ...m, failedAt: row.sk.split('#')[0] });
      }
    }
    return out;
  }

  async function replayDead(owner, name) {
    const row = await get(queueKey(owner, name));
    if (!row) throw new StorageError(404, `You have no queue called ${name}.`);
    let count = 0;
    for (const dead of await rowsOf(deadPk(owner, name))) {
      await del({ pk: dead.pk, sk: dead.sk });
      const messages = (dead.messages || []).map(({ error, ...m }) => ({ ...m, attempts: 1, delaySeconds: 0 }));
      await dispatch(owner, row, messages);
      count += messages.length;
    }
    await update(queueKey(owner, name), 'SET deadCount = :z', { ':z': 0 });
    return count;
  }

  async function purgeDead(owner, name) {
    let count = 0;
    for (const dead of await rowsOf(deadPk(owner, name))) {
      await del({ pk: dead.pk, sk: dead.sk });
      count += (dead.messages || []).length;
    }
    await update(queueKey(owner, name), 'SET deadCount = :z', { ':z': 0 });
    return count;
  }

  async function deleteQueue(owner, name) {
    for (const pk of [deadPk(owner, name), heldPk(owner, name), waitingKey(owner, name, '').pk]) {
      for (const row of await rowsOf(pk)) await del({ pk: row.pk, sk: row.sk });
    }
    await del(queueKey(owner, name));
  }

  // ---------------------------------------------------------------- API routes

  const publicQueue = (row) => ({
    name: row.sk, consumer: row.consumer || null, paused: row.consumerPaused === true, maxRetries: row.maxRetries ?? 3, retryDelay: row.retryDelay || 0,
    sent: row.sent || 0, dead: row.deadCount || 0, held: row.heldCount || 0, createdAt: row.createdAt || null,
  });

  async function usageOf(owner, plan) {
    const month = monthOf();
    const row = await get(queueUsageKey(owner, month));
    return { month, messages: row?.messages || 0, limits: queueLimitsFor(plan) };
  }

  async function routes(event, method, path, who, { json, error, parseJson }) {
    if (!T()) return error(503, 'Queues aren’t switched on.');
    const owner = who.userId;
    if (path === '/queues' && method === 'GET') {
      return json(200, { queues: (await listQueues(owner)).map(publicQueue), usage: await usageOf(owner, who.plan), plan: who.plan });
    }
    const match = path.match(/^\/queues\/([^/]+)(\/messages|\/dead|\/replay)?$/);
    if (!match) return error(404, 'not_found');
    const name = decodeURIComponent(match[1]);
    const problem = queueNameError(name);
    if (problem) return error(400, problem);
    if (!match[2] && method === 'PUT') {
      await ensureQueues(owner, [name], who.plan);
      return json(200, { queue: publicQueue(await get(queueKey(owner, name))) });
    }
    const row = await get(queueKey(owner, name));
    if (!row) return error(404, `You have no queue called ${name}.`);
    if (!match[2] && method === 'GET') return json(200, { queue: publicQueue(row), dead: await deadOf(owner, name, 20) });
    if (!match[2] && method === 'DELETE') {
      if (row.consumer) return error(409, `${row.consumer} consumes ${name}. Remove it from that function’s "queues.consumers" and deploy, then delete the queue.`);
      await deleteQueue(owner, name);
      return json(200, { deleted: name });
    }
    if (match[2] === '/messages' && method === 'POST') {
      const body = parseJson(event);
      if (!body) return error(400, 'Invalid JSON body.');
      const messages = Array.isArray(body.messages) ? body.messages : [{ body: body.body, contentType: body.contentType, delaySeconds: body.delaySeconds }];
      return json(200, await send(owner, name, messages));
    }
    if (match[2] === '/dead' && method === 'GET') return json(200, { messages: await deadOf(owner, name, 500) });
    if (match[2] === '/dead' && method === 'DELETE') return json(200, { purged: await purgeDead(owner, name) });
    if (match[2] === '/replay' && method === 'POST') return json(200, { replayed: await replayDead(owner, name) });
    return error(404, 'not_found');
  }

  return { syncFunction, detachFunction, setConsumerPaused, send, retry, release, flushHeld, routes, listQueues, deadOf, replayDead, purgeDead };
}
