// Lyrcloud SQL databases: the API routes and the hourly meter. Wired into index.mjs with createDbRoutes().
//
//   GET    /databases                   your databases, plan quota, this month's usage and bill
//   PUT    /databases/{name}            create (a new Aurora DSQL cluster; ready in about a minute)
//   GET    /databases/{name}            one database (checks whether it's ready yet)
//   DELETE /databases/{name}            delete it and its data
//   POST   /databases/{name}/query      { sql, params? } run one statement (up to 1000 rows back)
//   POST   /databases/{name}/connect    { minutes? } a password for psql or any Postgres client (15–60 min)
//   POST   /databases/resume            pay what's owed from credit and start paused databases again
//
// Hourly ({ task: 'db-meter' }): adds each cluster's DPUs and stored GB-hours to its owner's month, takes
// anything past the plan's quota from Lyrcloud credit, and pauses the owner's databases if credit runs out.
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  centsDue, DB_GLOBAL_CAP_DEFAULT, DB_INDEX_PK, DB_PRICES, dbIndexKey, dbKey, dbNameError, dbQuotaFor, monthBill, monthOf, usageKey,
} from './databases.mjs';

export function createDbRoutes({ ddb, json, error, parseJson, now, dataTable, creditTable, engine, performAny, cap = DB_GLOBAL_CAP_DEFAULT, clock = () => Date.now() }) {
  const get = async (Key, TableName = dataTable) => (await ddb.send(new GetCommand({ TableName, Key }))).Item;
  const put = (Item) => ddb.send(new PutCommand({ TableName: dataTable, Item }));
  const queryPk = async (pk) => {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(new QueryCommand({ TableName: dataTable, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk }, ExclusiveStartKey }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  };

  // ---------------------------------------------------------------- credit

  const credit = async (userId) => (creditTable ? Number((await get({ pk: `credit#${userId}`, sk: 'credit' }, creditTable))?.cents || 0) : 0);
  // Takes cents only if there's enough; the new balance, or null.
  async function spend(userId, cents) {
    if (!creditTable) return null;
    try {
      const { Attributes } = await ddb.send(new UpdateCommand({
        TableName: creditTable, Key: { pk: `credit#${userId}`, sk: 'credit' }, UpdateExpression: 'ADD cents :neg SET updatedAt = :t', ConditionExpression: 'cents >= :c',
        ExpressionAttributeValues: { ':neg': -cents, ':c': cents, ':t': now() }, ReturnValues: 'ALL_NEW',
      }));
      return Number(Attributes.cents);
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return null;
      throw err;
    }
  }

  // ---------------------------------------------------------------- helpers

  const publicDb = (row) => ({
    name: row.sk, status: row.paused ? 'paused' : row.status, host: row.status === 'active' ? row.endpoint : null,
    region: row.region, createdAt: row.createdAt, storageBytes: row.storageBytes ?? null, pausedReason: row.paused || null,
  });

  // A creating cluster is checked with AWS until it's active.
  async function refresh(row) {
    if (row.status !== 'creating' || !row.identifier) return row;
    const status = await engine.clusterStatus(row.identifier);
    if (status === 'ACTIVE') {
      const saved = { ...row, status: 'active', readyAt: now() };
      await put(saved);
      return saved;
    }
    if (status === 'FAILED' || status === 'DELETED') {
      const saved = { ...row, status: 'failed' };
      await put(saved);
      return saved;
    }
    return row;
  }

  async function usageOf(owner, plan, month = monthOf(new Date(clock()))) {
    const row = (await get(usageKey(owner, month))) || {};
    const bill = monthBill({ dpu: row.dpu || 0, storageGbHours: row.storageGbHours || 0 }, plan);
    return {
      month, dpu: Math.round(row.dpu || 0), storageGbHours: Math.round((row.storageGbHours || 0) * 100) / 100,
      quota: bill.quota, overDpu: Math.round(bill.overDpu), chargedCents: row.chargedCents || 0, owedCents: centsDue(bill, row.chargedCents || 0),
      prices: DB_PRICES,
    };
  }

  // ---------------------------------------------------------------- routes

  async function routes(event, method, path, who) {
    if (!dataTable) return error(503, 'Databases aren’t switched on.');
    const parts = path.split('/').filter(Boolean).map(decodeURIComponent); // ['databases', name?, action?]
    const [, name, action] = parts;

    if (!name && method === 'GET') {
      const rows = await Promise.all((await queryPk(`db#${who.userId}`)).map(refresh));
      return json(200, {
        databases: rows.sort((a, b) => a.sk.localeCompare(b.sk)).map(publicDb), plan: who.plan,
        usage: await usageOf(who.userId, who.plan), credit: await credit(who.userId),
      });
    }
    if (name === 'resume' && !action && method === 'POST') return resume(who);

    const problem = dbNameError(name);
    if (problem) return error(400, problem);
    const key = dbKey(who.userId, name);

    if (!action && method === 'PUT') return create(who, name);
    let row = await get(key);
    if (!row) return error(404, `You have no database called ${name}.`);
    row = await refresh(row);

    if (!action && method === 'GET') return json(200, { database: publicDb(row), usage: await usageOf(who.userId, who.plan) });
    if (!action && method === 'DELETE') {
      if (who.viaToken) return error(403, 'Deploy tokens can’t delete databases.');
      if (row.identifier) await engine.deleteCluster(row.identifier);
      await ddb.send(new DeleteCommand({ TableName: dataTable, Key: key }));
      await ddb.send(new DeleteCommand({ TableName: dataTable, Key: dbIndexKey(who.userId, name) }));
      return json(200, { deleted: name });
    }
    if (action === 'query' && method === 'POST') {
      const body = parseJson(event);
      if (!body) return error(400, 'Invalid JSON body.');
      return json(200, await performAny(who.userId, { op: 'db.query', store: name, sql: body.sql, params: body.params }));
    }
    if (action === 'connect' && method === 'POST') {
      if (row.paused) return error(402, `${name} is paused because your Lyrcloud credit ran out. Add credit, then resume it.`);
      if (row.status !== 'active') return error(409, `${name} is still being set up. Try again in a minute.`);
      const body = parseJson(event) || {};
      const minutes = Math.min(60, Math.max(15, Number(body.minutes) || 60));
      const password = await engine.adminToken(row.endpoint, minutes * 60);
      return json(200, {
        host: row.endpoint, port: 5432, user: 'admin', database: 'postgres', password, sslmode: 'require',
        expiresAt: new Date(clock() + minutes * 60_000).toISOString(),
        url: `postgresql://admin:${encodeURIComponent(password)}@${row.endpoint}:5432/postgres?sslmode=require`,
      });
    }
    return error(404, 'not_found');
  }

  async function create(who, name) {
    if (who.viaToken) return error(403, 'Deploy tokens can’t create databases.');
    const quota = dbQuotaFor(who.plan);
    const mine = await queryPk(`db#${who.userId}`);
    if (mine.some((row) => row.sk === name)) return error(409, `You already have a database called ${name}.`);
    if (mine.length >= quota.databases) return error(403, `Your plan includes ${quota.databases} database${quota.databases === 1 ? '' : 's'}. Delete one or upgrade your plan.`);
    if ((await queryPk(DB_INDEX_PK)).length >= cap) return error(503, 'Lyrcloud Databases are full for now while we add capacity. Contact support to join the waitlist.');
    if (mine.some((row) => row.paused)) return error(402, 'Your databases are paused because your Lyrcloud credit ran out. Add credit first.');
    const row = { ...dbKey(who.userId, name), owner: who.userId, ownerEmail: who.email || null, status: 'creating', region: process.env.AWS_REGION || 'us-east-1', createdAt: now() };
    try {
      await ddb.send(new PutCommand({ TableName: dataTable, Item: row, ConditionExpression: 'attribute_not_exists(pk)' }));
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return error(409, `You already have a database called ${name}.`);
      throw err;
    }
    try {
      const cluster = await engine.createCluster({ owner: who.userId, name });
      const saved = { ...row, identifier: cluster.identifier, arn: cluster.arn, endpoint: cluster.endpoint, status: cluster.status === 'ACTIVE' ? 'active' : 'creating', meteredTo: new Date(Math.floor(clock() / 3_600_000) * 3_600_000).toISOString() };
      await put(saved);
      await put({ ...dbIndexKey(who.userId, name), owner: who.userId, name, createdAt: row.createdAt });
      return json(200, { database: publicDb(saved) });
    } catch (err) {
      await ddb.send(new DeleteCommand({ TableName: dataTable, Key: dbKey(who.userId, name) }));
      if (err.name === 'ServiceQuotaExceededException') return error(503, 'Lyrcloud Databases are full for now while we add capacity. Contact support to join the waitlist.');
      throw err;
    }
  }

  async function setPaused(owner, paused) {
    for (const row of await queryPk(`db#${owner}`)) {
      if (Boolean(row.paused) === Boolean(paused)) continue;
      const saved = { ...row, paused: paused || undefined };
      if (!paused) delete saved.paused;
      await put(saved);
    }
  }

  // Charges what's owed this month; true when it's all paid.
  async function settle(owner, plan) {
    const month = monthOf(new Date(clock()));
    const row = (await get(usageKey(owner, month))) || { ...usageKey(owner, month) };
    const due = centsDue(monthBill({ dpu: row.dpu || 0, storageGbHours: row.storageGbHours || 0 }, plan), row.chargedCents || 0);
    if (!due) return true;
    if ((await spend(owner, due)) === null) return false;
    await ddb.send(new UpdateCommand({ TableName: dataTable, Key: usageKey(owner, month), UpdateExpression: 'ADD chargedCents :c SET updatedAt = :t', ExpressionAttributeValues: { ':c': due, ':t': now() } }));
    return true;
  }

  async function resume(who) {
    if (!(await settle(who.userId, who.plan))) {
      const usage = await usageOf(who.userId, who.plan);
      return error(402, `You owe $${(usage.owedCents / 100).toFixed(2)} for this month’s database use. Add credit, then try again.`);
    }
    await setPaused(who.userId, false);
    return json(200, { resumed: true, credit: await credit(who.userId) });
  }

  // ---------------------------------------------------------------- hourly meter

  async function meter({ planOf }) {
    const end = new Date(Math.floor(clock() / 3_600_000) * 3_600_000);
    const owners = new Map();
    for (const entry of await queryPk(DB_INDEX_PK)) {
      let row = await get(dbKey(entry.owner, entry.name));
      if (!row) {
        await ddb.send(new DeleteCommand({ TableName: dataTable, Key: { pk: entry.pk, sk: entry.sk } }));
        continue;
      }
      row = await refresh(row);
      if (!row.identifier) continue;
      // At most two days at once, so a long gap can't make one huge charge.
      const start = new Date(Math.max(Date.parse(row.meteredTo || row.createdAt), end.getTime() - 48 * 3_600_000));
      if (start >= end) continue;
      const used = (await engine.usage([row.identifier], start, end))[row.identifier];
      const hours = (end - start) / 3_600_000;
      const bytes = used.storageBytes ?? row.storageBytes ?? 0;
      const month = monthOf(new Date(end.getTime() - 1));
      await ddb.send(new UpdateCommand({
        TableName: dataTable, Key: usageKey(row.owner, month), UpdateExpression: 'ADD dpu :d, storageGbHours :g SET updatedAt = :t',
        ExpressionAttributeValues: { ':d': used.dpu, ':g': (bytes / 1e9) * hours, ':t': now() },
      }));
      await put({ ...row, meteredTo: end.toISOString(), storageBytes: bytes });
      owners.set(row.owner, true);
    }
    let paused = 0;
    for (const owner of owners.keys()) {
      const plan = await planOf(owner);
      if (await settle(owner, plan)) {
        await setPaused(owner, false); // credit was added since: start again
        continue;
      }
      await setPaused(owner, 'credit');
      paused += 1;
    }
    return { owners: owners.size, paused };
  }

  return { routes, meter };
}
