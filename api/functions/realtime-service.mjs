// Lyrcloud Realtime (rules in realtime.mjs): WebSocket connections, channels, presence and metering.
// The platform function handles the WebSocket API's $connect, $disconnect and $default events and
// env.REALTIME in functions; the API serves /realtime routes. Both build this service.
//
// Data table rows (all expire on their own, in case a $disconnect never arrives):
//   rtconn#<connectionId>    sk c          { owner, user, info, channels, publish, presence, subs, connectedAt }
//   rtconns#<owner>          sk <connId>   { user, connectedAt } the owner's live connections
//   rtsub#<owner>#<channel>  sk <connId>   { user, info } who is in a channel
//   rtchans#<owner>          sk <channel>  { n } members per channel, for the dashboard
//   rtusage#<owner>          sk <month>    { messages, minutes, chargedCents, blocked }
//   rtusage#<owner>          sk live       { n } open connections, for the plan's limit
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  allowed, channelError, channelsPk, cleanTokenRequest, CONNECTION_ROW_SECONDS, connKey, dataError, MAX_CHANNELS_PER_CONNECTION, MAX_FANOUT,
  overageCentsFor, ownerConnsPk, parseClientFrame, readClientToken, realtimeLimitsFor, signClientToken, subsPk, usageKey,
} from './realtime.mjs';
import { StorageError } from './storage.mjs';

const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);
const POST_CONCURRENCY = 25;

// deps: { ddb, sockets: { post(id, text) -> false when gone, close(id) }, dataTable, creditTable?, planOf, secret: async () => string, url: () => wss URL }
export function createRealtimeService(deps) {
  const T = () => deps.dataTable;
  const nowIso = () => new Date().toISOString();
  const expiry = () => Math.floor(Date.now() / 1000) + CONNECTION_ROW_SECONDS;
  const get = async (Key, ConsistentRead = false) => (await deps.ddb.send(new GetCommand({ TableName: T(), Key, ConsistentRead }))).Item;
  const put = (Item) => deps.ddb.send(new PutCommand({ TableName: T(), Item }));
  const del = (Key) => deps.ddb.send(new DeleteCommand({ TableName: T(), Key }));
  const add = async (Key, field, n) => (await deps.ddb.send(new UpdateCommand({
    TableName: T(), Key, UpdateExpression: `ADD ${field} :n`, ExpressionAttributeValues: { ':n': n }, ReturnValues: 'ALL_NEW',
  }))).Attributes;
  const liveKey = (owner) => ({ pk: `rtusage#${owner}`, sk: 'live' });

  async function queryAll(pk, limit = Infinity) {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await deps.ddb.send(new QueryCommand({ TableName: T(), KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk }, ExclusiveStartKey }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey && items.length < limit);
    return items.slice(0, limit);
  }

  async function spendCredit(owner, cents) {
    if (!deps.creditTable) return false;
    try {
      await deps.ddb.send(new UpdateCommand({
        TableName: deps.creditTable, Key: { pk: `credit#${owner}`, sk: 'credit' }, UpdateExpression: 'ADD cents :neg SET updatedAt = :t', ConditionExpression: 'cents >= :c',
        ExpressionAttributeValues: { ':neg': -cents, ':c': cents, ':t': nowIso() },
      }));
      return true;
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  }

  // Charges whatever this month's usage owes past the plan. False when credit can't cover it.
  async function settle(owner, usage, limits) {
    const owed = overageCentsFor(usage, limits) - (usage.chargedCents || 0);
    if (owed <= 0) return true;
    if (!(await spendCredit(owner, owed))) return false;
    await add(usageKey(owner, usage.sk || monthOf()), 'chargedCents', owed);
    return true;
  }

  const outOfCredit = (limits) => new StorageError(402, `This month’s ${limits.messages.toLocaleString('en-US')} included realtime messages are used up, and your Lyrcloud credit is too low for more ($1.50 per million). Add credit or upgrade your plan.`);

  // Counts n messages, or refuses (and takes them back) when they'd go past the plan without credit.
  async function meterMessages(owner, n) {
    if (n <= 0) return;
    const limits = realtimeLimitsFor(await deps.planOf(owner));
    const key = usageKey(owner, monthOf());
    const usage = await add(key, 'messages', n);
    if (!(await settle(owner, usage, limits))) {
      await add(key, 'messages', -n);
      throw outOfCredit(limits);
    }
    if (usage.blocked) await unblock(owner);
  }

  // Credit covered what was owed again: let connections in.
  const unblock = (owner) => deps.ddb.send(new UpdateCommand({ TableName: T(), Key: usageKey(owner, monthOf()), UpdateExpression: 'REMOVE blocked' }));

  // ---------------------------------------------------------------- delivering

  async function postAll(ids, text) {
    let delivered = 0;
    const gone = [];
    for (let i = 0; i < ids.length; i += POST_CONCURRENCY) {
      const results = await Promise.all(ids.slice(i, i + POST_CONCURRENCY).map((id) => deps.sockets.post(id, text).catch((err) => {
        console.warn('Realtime post failed', id, err?.name);
        return null;
      })));
      results.forEach((ok, j) => {
        if (ok === true) delivered += 1;
        else if (ok === false) gone.push(ids[i + j]);
      });
    }
    return { delivered, gone };
  }

  // A connection that went away without a $disconnect: drop it from the channel.
  async function forget(owner, channel, ids) {
    for (const id of ids) {
      await del({ pk: subsPk(owner, channel), sk: id });
      await add({ pk: channelsPk(owner), sk: channel }, 'n', -1).catch(() => {});
    }
  }

  // Sends one frame to everyone in a channel (but `except`), metered first.
  async function fanout(owner, channel, frame, { except = null } = {}) {
    const members = (await queryAll(subsPk(owner, channel), MAX_FANOUT)).map((row) => row.sk).filter((id) => id !== except);
    if (!members.length) return { delivered: 0 };
    await meterMessages(owner, members.length);
    const { delivered, gone } = await postAll(members, JSON.stringify(frame));
    if (gone.length) {
      await add(usageKey(owner, monthOf()), 'messages', -gone.length);
      await forget(owner, channel, gone);
    }
    return { delivered };
  }

  // A frame to one connection; replies to its own frames count as messages too.
  async function reply(owner, id, frame) {
    await meterMessages(owner, 1).catch(() => {});
    return deps.sockets.post(id, JSON.stringify(frame)).catch(() => false);
  }

  // ---------------------------------------------------------------- WebSocket events

  async function connect(event) {
    const id = event.requestContext.connectionId;
    const claims = readClientToken(await deps.secret(), event.queryStringParameters?.token);
    if (!claims) return { statusCode: 401, body: 'This realtime token is missing, expired or not valid. Ask your server for a new one.' };
    const { owner } = claims;
    const limits = realtimeLimitsFor(await deps.planOf(owner));
    const usage = await get(usageKey(owner, monthOf()));
    if (usage?.blocked) {
      if (!(await settle(owner, usage, limits))) return { statusCode: 402, body: 'Realtime is paused: this month’s plan is used up and Lyrcloud credit ran out.' };
      await unblock(owner);
    }
    if (!(await claimSlot(owner, limits.connections))) {
      return { statusCode: 429, body: `This account’s plan allows ${limits.connections.toLocaleString('en-US')} open realtime connections, and they’re all in use.` };
    }
    const at = nowIso();
    await put({
      ...connKey(id), owner, user: claims.user, info: claims.info, channels: claims.channels, publish: claims.publish, presence: claims.presence,
      subs: [], connectedAt: at, expiresAt: expiry(),
    });
    await put({ pk: ownerConnsPk(owner), sk: id, user: claims.user, connectedAt: at, expiresAt: expiry() });
    return { statusCode: 200 };
  }

  // One more open connection, if the plan allows. The counter can drift if a $disconnect is lost,
  // so a refusal recounts the real connections once before saying no.
  async function claimSlot(owner, limit) {
    const tryAdd = () => deps.ddb.send(new UpdateCommand({
      TableName: T(), Key: liveKey(owner), UpdateExpression: 'ADD n :one', ConditionExpression: 'attribute_not_exists(n) OR n < :limit',
      ExpressionAttributeValues: { ':one': 1, ':limit': limit },
    }));
    try {
      await tryAdd();
      return true;
    } catch (err) {
      if (err.name !== 'ConditionalCheckFailedException') throw err;
    }
    const now = Math.floor(Date.now() / 1000);
    const real = (await queryAll(ownerConnsPk(owner))).filter((row) => !row.expiresAt || row.expiresAt > now).length;
    await put({ ...liveKey(owner), n: real });
    if (real >= limit) return false;
    try {
      await tryAdd();
      return true;
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  }

  async function disconnect(event) {
    const id = event.requestContext.connectionId;
    const conn = await get(connKey(id), true);
    if (!conn) return { statusCode: 200 };
    const { owner } = conn;
    await del(connKey(id));
    await del({ pk: ownerConnsPk(owner), sk: id });
    await add(liveKey(owner), 'n', -1).catch(() => {});
    for (const channel of conn.subs || []) await leave(conn, id, channel);
    // Connection-minutes, rounded up, as API Gateway bills them.
    const minutes = Math.max(1, Math.ceil((Date.now() - Date.parse(conn.connectedAt)) / 60_000));
    const usage = await add(usageKey(owner, monthOf()), 'minutes', minutes);
    const limits = realtimeLimitsFor(await deps.planOf(owner));
    if (!(await settle(owner, usage, limits))) {
      await deps.ddb.send(new UpdateCommand({ TableName: T(), Key: usageKey(owner, monthOf()), UpdateExpression: 'SET blocked = :t', ExpressionAttributeValues: { ':t': true } }));
    }
    return { statusCode: 200 };
  }

  async function leave(conn, id, channel) {
    await del({ pk: subsPk(conn.owner, channel), sk: id });
    await add({ pk: channelsPk(conn.owner), sk: channel }, 'n', -1).catch(() => {});
    if (conn.presence && conn.user) await fanout(conn.owner, channel, { type: 'leave', channel, user: conn.user, info: conn.info ?? null }).catch(() => {});
  }

  async function message(event) {
    const id = event.requestContext.connectionId;
    const conn = await get(connKey(id), true);
    if (!conn) return { statusCode: 410 };
    const { owner } = conn;
    const [frame, problem] = parseClientFrame(event.body);
    // A keep-alive (sent every few minutes so API Gateway doesn't close an idle connection) is free and
    // gets no answer. Every other frame a client sends is billed, as API Gateway bills it.
    if (frame?.type === 'ping' && frame.ref === undefined) return { statusCode: 200 };
    try {
      await meterMessages(owner, 1);
    } catch (err) {
      await deps.sockets.post(id, JSON.stringify({ type: 'error', message: err.message })).catch(() => {});
      return { statusCode: 200 };
    }
    const fail = (text) => reply(owner, id, { type: 'error', message: text, ...(frame?.ref !== undefined ? { ref: frame.ref } : {}) });
    if (problem) {
      await fail(problem);
      return { statusCode: 200 };
    }
    const ref = frame.ref !== undefined ? { ref: frame.ref } : {};
    const { type, channel } = frame;
    try {
      if (type === 'ping') await reply(owner, id, { type: 'pong', ...ref });
      else if (type === 'subscribe') {
        if (!allowed(conn.channels, channel)) await fail(`This token can’t join ${channel}.`);
        else if ((conn.subs || []).includes(channel)) await reply(owner, id, { type: 'subscribed', channel, ...ref });
        else if ((conn.subs || []).length >= MAX_CHANNELS_PER_CONNECTION) await fail(`A connection can be in ${MAX_CHANNELS_PER_CONNECTION} channels at once.`);
        else {
          await put({ pk: subsPk(owner, channel), sk: id, user: conn.user, info: conn.info ?? null, at: nowIso(), expiresAt: expiry() });
          await deps.ddb.send(new UpdateCommand({
            TableName: T(), Key: connKey(id), UpdateExpression: 'SET subs = list_append(if_not_exists(subs, :empty), :c)', ExpressionAttributeValues: { ':c': [channel], ':empty': [] },
          }));
          await add({ pk: channelsPk(owner), sk: channel }, 'n', 1);
          await reply(owner, id, { type: 'subscribed', channel, ...ref });
          if (conn.presence && conn.user) await fanout(owner, channel, { type: 'join', channel, user: conn.user, info: conn.info ?? null }, { except: id });
        }
      } else if (type === 'unsubscribe') {
        const subs = conn.subs || [];
        if (subs.includes(channel)) {
          await deps.ddb.send(new UpdateCommand({
            TableName: T(), Key: connKey(id), UpdateExpression: 'SET subs = :s', ExpressionAttributeValues: { ':s': subs.filter((c) => c !== channel) },
          }));
          await leave(conn, id, channel);
        }
        await reply(owner, id, { type: 'unsubscribed', channel, ...ref });
      } else if (type === 'publish') {
        const tooBig = dataError(frame.data);
        if (!allowed(conn.publish, channel)) await fail(`This token can’t publish to ${channel}.`);
        else if (tooBig) await fail(tooBig);
        else {
          const out = await fanout(owner, channel, { type: 'message', channel, data: frame.data, from: conn.user ?? null, at: nowIso() });
          if (frame.ref !== undefined) await reply(owner, id, { type: 'ack', ...ref, delivered: out.delivered });
        }
      } else if (type === 'presence') {
        if (!allowed(conn.channels, channel)) await fail(`This token can’t see ${channel}.`);
        else await reply(owner, id, { type: 'presence', channel, ...(await presence(owner, channel)), ...ref });
      }
    } catch (err) {
      if (err instanceof StorageError) await fail(err.message);
      else throw err;
    }
    return { statusCode: 200 };
  }

  // The WebSocket API's three routes all come here.
  async function socket(event) {
    const kind = event.requestContext?.eventType;
    if (kind === 'CONNECT') return connect(event);
    if (kind === 'DISCONNECT') return disconnect(event);
    return message(event);
  }

  // ---------------------------------------------------------------- server side

  async function publish(owner, channel, data) {
    const problem = channelError(channel) || dataError(data);
    if (problem) throw new StorageError(400, problem);
    const out = await fanout(owner, channel, { type: 'message', channel, data, from: null, at: nowIso() });
    return { channel, delivered: out.delivered };
  }

  async function token(owner, raw) {
    const [spec, problem] = cleanTokenRequest(raw || {});
    if (problem) throw new StorageError(400, problem);
    return { url: deps.url(), ...signClientToken(await deps.secret(), owner, spec), user: spec.user, channels: spec.channels, publish: spec.publish };
  }

  async function presence(owner, channel) {
    const problem = channelError(channel);
    if (problem) throw new StorageError(400, problem);
    const now = Math.floor(Date.now() / 1000);
    const rows = (await queryAll(subsPk(owner, channel), 5_000)).filter((row) => !row.expiresAt || row.expiresAt > now);
    const byUser = new Map();
    let anonymous = 0;
    for (const row of rows) {
      if (!row.user) anonymous += 1;
      else if (byUser.has(row.user)) byUser.get(row.user).connections += 1;
      else byUser.set(row.user, { user: row.user, info: row.info ?? null, connections: 1 });
    }
    return { connections: rows.length, anonymous, members: [...byUser.values()] };
  }

  // Closes every connection of one user (or all of the owner's), for sign-out or bans.
  async function disconnectUser(owner, user) {
    const rows = (await queryAll(ownerConnsPk(owner))).filter((row) => user === undefined || user === null || row.user === String(user));
    for (const row of rows) await deps.sockets.close(row.sk).catch(() => {});
    return { closed: rows.length };
  }

  async function overview(owner, plan) {
    const now = Math.floor(Date.now() / 1000);
    const [usage, live, chans] = await Promise.all([get(usageKey(owner, monthOf())), get(liveKey(owner)), queryAll(channelsPk(owner), 1_000)]);
    return {
      url: deps.url(),
      connections: Math.max(0, live?.n || 0),
      channels: chans.filter((row) => row.n > 0).sort((a, b) => b.n - a.n).slice(0, 100).map((row) => ({ channel: row.sk, connections: row.n })),
      usage: {
        month: monthOf(), messages: usage?.messages || 0, minutes: usage?.minutes || 0, chargedCents: usage?.chargedCents || 0, blocked: usage?.blocked === true,
        limits: realtimeLimitsFor(plan),
      },
      plan,
      now,
    };
  }

  async function perform(owner, request) {
    if (request.op === 'realtime.publish') return publish(owner, request.channel, request.data);
    if (request.op === 'realtime.token') return token(owner, request.options);
    if (request.op === 'realtime.presence') return presence(owner, request.channel);
    if (request.op === 'realtime.disconnect') return disconnectUser(owner, request.user);
    throw new StorageError(400, `Unknown realtime operation ${request.op}.`);
  }

  async function routes(event, method, path, who, { json, error, parseJson }) {
    if (!T() || !deps.url()) return error(503, 'Realtime isn’t switched on yet.');
    const owner = who.userId;
    if (path === '/realtime' && method === 'GET') {
      const { now, ...out } = await overview(owner, who.plan);
      return json(200, out);
    }
    if (method === 'POST' && ['/realtime/token', '/realtime/publish', '/realtime/disconnect'].includes(path)) {
      const body = parseJson(event);
      if (!body) return error(400, 'Invalid JSON body.');
      if (path === '/realtime/token') return json(200, await token(owner, body));
      if (path === '/realtime/publish') return json(200, await publish(owner, body.channel, body.data));
      return json(200, await disconnectUser(owner, body.user));
    }
    const match = path.match(/^\/realtime\/channels\/([^/]+)$/);
    if (match && method === 'GET') {
      const channel = decodeURIComponent(match[1]);
      return json(200, { channel, ...(await presence(owner, channel)) });
    }
    return error(404, 'not_found');
  }

  return { socket, connect, disconnect, message, publish, token, presence, disconnectUser, overview, perform, routes };
}
