import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import {
  allowed, channelError, cleanTokenRequest, overageCentsFor, parseClientFrame, readClientToken, realtimeLimitsFor, signClientToken,
} from './realtime.mjs';
import { createRealtimeService } from './realtime-service.mjs';
import { makeEnv } from './runtime.mjs';
import { cleanBindings } from './storage.mjs';

test('channels, patterns and token options', () => {
  assert.equal(channelError('room-1'), null);
  assert.equal(channelError('user:ana@x.com'), null);
  assert.ok(channelError(''));
  assert.ok(channelError('has space'));
  assert.ok(channelError('x'.repeat(129)));
  assert.ok(allowed(['room-*'], 'room-42'));
  assert.ok(!allowed(['room-*'], 'lobby'));
  assert.ok(allowed(['*'], 'anything'));
  assert.ok(allowed(['lobby'], 'lobby'));
  assert.deepEqual(cleanTokenRequest({}), [{ user: null, channels: ['*'], publish: [], info: null, presence: false, ttl: 3600 }, null]);
  assert.deepEqual(cleanTokenRequest({ channels: ['room-*'], publish: true, user: 'ana' })[0].publish, ['room-*']);
  assert.deepEqual(cleanTokenRequest({ channels: 'room-1', publish: ['room-1'] })[0].channels, ['room-1']);
  assert.ok(cleanTokenRequest({ channels: [] })[1]);
  assert.ok(cleanTokenRequest({ channels: ['bad channel'] })[1]);
  assert.ok(cleanTokenRequest({ ttl: 10 })[1]);
  assert.ok(cleanTokenRequest({ presence: true })[1], 'presence needs a user');
  assert.ok(cleanTokenRequest({ info: { big: 'x'.repeat(2000) } })[1]);
  assert.equal(realtimeLimitsFor('scale').connections, 5000);
  assert.equal(realtimeLimitsFor('nope').connections, 100);
});

test('client tokens are signed, expire and name the owner', () => {
  const [spec] = cleanTokenRequest({ user: 'ana', channels: ['room-*'], publish: true, presence: true, info: { name: 'Ana' }, ttl: 60 });
  const { token } = signClientToken('s3cret', 'u1', spec, 1000);
  const claims = readClientToken('s3cret', token, 1030);
  assert.deepEqual(claims, { owner: 'u1', user: 'ana', channels: ['room-*'], publish: ['room-*'], info: { name: 'Ana' }, presence: true, expiresAt: 1060 });
  assert.equal(readClientToken('s3cret', token, 1061), null, 'expired');
  assert.equal(readClientToken('other', token, 1030), null, 'wrong secret');
  const [v, body, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), o: 'u2' })).toString('base64url');
  assert.equal(readClientToken('s3cret', `${v}.${forged}.${sig}`, 1030), null, 'tampered');
});

test('client frames and overage', () => {
  assert.deepEqual(parseClientFrame('{"type":"subscribe","channel":"room-1","ref":1}')[0], { type: 'subscribe', channel: 'room-1', data: undefined, ref: 1 });
  assert.deepEqual(parseClientFrame('{"type":"ping"}')[0], { type: 'ping', ref: undefined });
  assert.ok(parseClientFrame('nope')[1]);
  assert.ok(parseClientFrame('{"type":"shout","channel":"a"}')[1]);
  assert.ok(parseClientFrame('{"type":"publish","channel":"a"}')[1]);
  const limits = realtimeLimitsFor('launch');
  assert.equal(overageCentsFor({ messages: 500_000, minutes: 0 }, limits), 0);
  assert.equal(overageCentsFor({ messages: 1_500_000, minutes: 0 }, limits), 150);
  assert.equal(overageCentsFor({ messages: 500_001, minutes: 0 }, limits), 1, 'rounded up');
  assert.equal(overageCentsFor({ messages: 0, minutes: 3_000_000 }, limits), 100);
});

test('env.REALTIME binding', async () => {
  assert.deepEqual(cleanBindings({ realtime: 'RT' })[0], [{ binding: 'RT', type: 'realtime', name: 'realtime' }]);
  assert.ok(cleanBindings({ realtime: 'RT', email: 'RT' })[1]);
  const calls = [];
  const env = makeEnv({}, [{ binding: 'RT', type: 'realtime', name: 'realtime' }], async (r) => { calls.push(r); return {}; });
  await env.RT.token({ user: 'ana' });
  await env.RT.publish('room-1', { hi: 1 });
  await env.RT.presence('room-1');
  await env.RT.disconnect('ana');
  assert.deepEqual(calls.map((c) => c.op), ['realtime.token', 'realtime.publish', 'realtime.presence', 'realtime.disconnect']);
  assert.deepEqual(calls[1], { op: 'realtime.publish', channel: 'room-1', data: { hi: 1 } });
});

// ---------------------------------------------------------------- the service, with DynamoDB and sockets faked

let rows;
let credit;
let sent; // connId -> [frames]
let gone; // connection ids that went away without a $disconnect
let closed;
let plan;
const key = (k) => `${k.pk}|${k.sk}`;
const ddb = {
  async send(command) {
    const name = command.constructor.name;
    const input = command.input;
    if (input.TableName === 'credit') {
      const cents = input.ExpressionAttributeValues[':c'];
      if (credit < cents) throw Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
      credit -= cents;
      return {};
    }
    if (name === 'GetCommand') return { Item: structuredClone(rows.get(key(input.Key))) };
    if (name === 'PutCommand') { rows.set(key(input.Item), structuredClone(input.Item)); return {}; }
    if (name === 'DeleteCommand') { rows.delete(key(input.Key)); return {}; }
    if (name === 'QueryCommand') return { Items: [...rows.values()].filter((r) => r.pk === input.ExpressionAttributeValues[':pk']).map((r) => structuredClone(r)) };
    if (name === 'UpdateCommand') {
      const item = structuredClone(rows.get(key(input.Key))) || { ...input.Key };
      const values = input.ExpressionAttributeValues || {};
      const expr = input.UpdateExpression;
      if (input.ConditionExpression?.includes(':limit') && item.n !== undefined && !(item.n < values[':limit'])) {
        throw Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
      }
      let m;
      if ((m = /^ADD (\w+) :(\w+)$/.exec(expr))) item[m[1]] = (item[m[1]] || 0) + values[`:${m[2]}`];
      else if (expr.startsWith('SET subs = list_append')) item.subs = [...(item.subs || []), ...values[':c']];
      else if (expr === 'SET subs = :s') item.subs = values[':s'];
      else if (expr === 'SET blocked = :t') item.blocked = true;
      else if (expr === 'REMOVE blocked') delete item.blocked;
      else throw new Error(`unexpected update ${expr}`);
      rows.set(key(input.Key), item);
      return { Attributes: structuredClone(item) };
    }
    throw new Error(`unexpected ${name}`);
  },
};
const sockets = {
  async post(id, text) {
    if (gone.has(id)) return false;
    (sent[id] ||= []).push(JSON.parse(text));
    return true;
  },
  async close(id) { closed.push(id); },
};
const service = createRealtimeService({ ddb, sockets, dataTable: 'data', creditTable: 'credit', planOf: async () => plan, secret: async () => 'k', url: () => 'wss://rt.example/live' });
const month = new Date().toISOString().slice(0, 7);
const usage = (owner = 'u1') => rows.get(`rtusage#${owner}|${month}`) || {};

beforeEach(() => {
  rows = new Map();
  credit = 0;
  sent = {};
  gone = new Set();
  closed = [];
  plan = 'launch';
});

const open = async (id, options) => {
  const { token } = await service.token('u1', options);
  return service.socket({ requestContext: { eventType: 'CONNECT', connectionId: id }, queryStringParameters: { token } });
};
const say = (id, frame) => service.socket({ requestContext: { eventType: 'MESSAGE', connectionId: id }, body: JSON.stringify(frame) });
const close = (id) => service.socket({ requestContext: { eventType: 'DISCONNECT', connectionId: id } });

test('connect, subscribe, publish, presence and disconnect', async () => {
  assert.equal((await service.socket({ requestContext: { eventType: 'CONNECT', connectionId: 'x' }, queryStringParameters: { token: 'bad' } })).statusCode, 401);
  assert.equal((await open('a', { user: 'ana', channels: ['room-*'], publish: true, presence: true, info: { name: 'Ana' } })).statusCode, 200);
  assert.equal((await open('b', { user: 'bo', channels: ['room-1'], presence: true })).statusCode, 200);
  await say('a', { type: 'subscribe', channel: 'room-1', ref: 1 });
  await say('b', { type: 'subscribe', channel: 'room-1' });
  assert.deepEqual(sent.a.map((f) => f.type), ['subscribed', 'join'], 'ana hears bo join');
  assert.deepEqual(sent.a[1], { type: 'join', channel: 'room-1', user: 'bo', info: null });

  await say('b', { type: 'subscribe', channel: 'lobby' });
  assert.match(sent.b.at(-1).message, /can’t join lobby/);
  await say('b', { type: 'publish', channel: 'room-1', data: 'hi' });
  assert.match(sent.b.at(-1).message, /can’t publish/);

  await say('a', { type: 'publish', channel: 'room-1', data: { text: 'hello' }, ref: 'p1' });
  assert.deepEqual(sent.b.at(-1).data, { text: 'hello' });
  assert.equal(sent.b.at(-1).from, 'ana');
  assert.deepEqual(sent.a.at(-1), { type: 'ack', ref: 'p1', delivered: 2 });

  const out = await service.publish('u1', 'room-1', { n: 1 });
  assert.equal(out.delivered, 2);
  const who = await service.presence('u1', 'room-1');
  assert.equal(who.connections, 2);
  assert.deepEqual(who.members.map((m) => m.user).sort(), ['ana', 'bo']);

  const view = await service.overview('u1', 'launch');
  assert.equal(view.connections, 2);
  assert.deepEqual(view.channels, [{ channel: 'room-1', connections: 2 }]);
  assert.ok(view.usage.messages > 0);

  await close('b');
  assert.deepEqual(sent.a.at(-1), { type: 'leave', channel: 'room-1', user: 'bo', info: null });
  assert.equal((await service.presence('u1', 'room-1')).connections, 1);
  assert.equal(usage().minutes, 1);
  assert.equal((await service.overview('u1', 'launch')).connections, 1);

  // Another owner's publish never reaches u1's channel.
  assert.equal((await service.publish('u2', 'room-1', 'x')).delivered, 0);
  await say('a', { type: 'ping', ref: 9 });
  assert.deepEqual(sent.a.at(-1), { type: 'pong', ref: 9 });
});

test('gone connections are dropped, and users can be disconnected', async () => {
  await open('a', { user: 'ana' });
  await open('b', { user: 'bo' });
  await say('a', { type: 'subscribe', channel: 'news' });
  await say('b', { type: 'subscribe', channel: 'news' });
  gone.add('b');
  assert.equal((await service.publish('u1', 'news', 'x')).delivered, 1);
  assert.equal((await service.presence('u1', 'news')).connections, 1);
  assert.deepEqual(await service.disconnectUser('u1', 'ana'), { closed: 1 });
  assert.deepEqual(closed, ['a']);
});

test('plan limits: connections and messages, then credit', async () => {
  rows.set(`rtusage#u1|live`, { pk: 'rtusage#u1', sk: 'live', n: 100 });
  // The counter says full, but there are no real connections: it recounts and lets this one in.
  assert.equal((await open('a', {})).statusCode, 200);
  for (let i = 0; i < 99; i += 1) rows.set(`rtconns#u1|c${i}`, { pk: 'rtconns#u1', sk: `c${i}` });
  rows.set(`rtusage#u1|live`, { pk: 'rtusage#u1', sk: 'live', n: 100 });
  assert.equal((await open('z', {})).statusCode, 429);

  await say('a', { type: 'subscribe', channel: 'feed' });
  rows.set(`rtusage#u1|${month}`, { pk: 'rtusage#u1', sk: month, messages: 500_000 });
  await assert.rejects(service.publish('u1', 'feed', 'x'), /credit is too low/);
  assert.equal(usage().messages, 500_000, 'refused messages aren’t counted');
  credit = 5;
  assert.equal((await service.publish('u1', 'feed', 'x')).delivered, 1);
  assert.equal(usage().chargedCents, 1);
  assert.equal(credit, 4);

  // Connection-minutes past the plan with no credit block new connections until credit is added.
  credit = 0;
  rows.set(`rtusage#u1|${month}`, { pk: 'rtusage#u1', sk: month, messages: 0, minutes: 1_000_000 });
  rows.get('rtconn#a|c').connectedAt = new Date(Date.now() - 10 * 60_000).toISOString();
  await close('a');
  assert.equal(usage().blocked, true);
  assert.equal((await open('n', {})).statusCode, 402);
  credit = 100;
  assert.equal((await open('n', {})).statusCode, 200);
  assert.equal(usage().blocked, undefined);
});

test('API routes', async () => {
  const helpers = {
    json: (statusCode, body) => ({ statusCode, body }),
    error: (statusCode, message) => ({ statusCode, body: { error: message } }),
    parseJson: (event) => JSON.parse(event.body || '{}'),
  };
  const who = { userId: 'u1', plan: 'scale' };
  const overview = await service.routes({}, 'GET', '/realtime', who, helpers);
  assert.equal(overview.body.url, 'wss://rt.example/live');
  assert.equal(overview.body.usage.limits.connections, 5000);
  const tok = await service.routes({ body: '{"user":"ana","channels":["room-*"]}' }, 'POST', '/realtime/token', who, helpers);
  assert.match(tok.body.token, /^rt1\./);
  const bad = service.routes({ body: '{"channels":["bad one"]}' }, 'POST', '/realtime/token', who, helpers);
  await assert.rejects(bad, /channel names or patterns/);
  const pub = await service.routes({ body: '{"channel":"room-1","data":"hi"}' }, 'POST', '/realtime/publish', who, helpers);
  assert.deepEqual(pub.body, { channel: 'room-1', delivered: 0 });
  const pres = await service.routes({}, 'GET', '/realtime/channels/room-1', who, helpers);
  assert.equal(pres.body.connections, 0);
});
