// Lyrcloud Browser Rendering (rules in browser.mjs): checks the plan and credit, holds a lease so only a few
// renders run at once, invokes the browser Lambda, and bills the time it took. Used by the API (/browser
// routes) and the platform function (env.BROWSER).
//
// Data table rows:
//   brusage#<owner>  sk <month>   { ms, renders, chargedCents }   billed browser time
//   brlease          sk <id>      { owner, expiresAt }            a render in progress (TTL cleans up)
import { randomBytes } from 'node:crypto';
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { billedMsOf, BrowserInputError, browserLimitsFor, cleanRequest, GLOBAL_CAP, KINDS, LEASE_PK, overageCents, usageKey } from './browser.mjs';
import { StorageError } from './storage.mjs';

const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);

// deps: { ddb, lambda, dataTable, creditTable?, functionName, planOf: async (owner) => plan, cap? }
export function createBrowserService(deps) {
  const T = () => deps.dataTable;
  const fail = (status, message) => new StorageError(status, message);
  const nowIso = () => new Date().toISOString();

  async function usageOf(owner) {
    return (await deps.ddb.send(new GetCommand({ TableName: T(), Key: usageKey(owner, monthOf()), ConsistentRead: true }))).Item || {};
  }

  async function creditCents(owner) {
    if (!deps.creditTable) return 0;
    return (await deps.ddb.send(new GetCommand({ TableName: deps.creditTable, Key: { pk: `credit#${owner}`, sk: 'credit' } }))).Item?.cents || 0;
  }

  // A lease for one render: at most `cap` across Lyrcloud and the plan's `concurrent` per account.
  async function lease(owner, limits) {
    const id = randomBytes(9).toString('base64url');
    const nowS = Math.floor(Date.now() / 1000);
    await deps.ddb.send(new PutCommand({ TableName: T(), Item: { pk: LEASE_PK, sk: id, owner, expiresAt: nowS + 60, at: nowIso() } }));
    const { Items = [] } = await deps.ddb.send(new QueryCommand({ TableName: T(), KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': LEASE_PK }, ConsistentRead: true }));
    const live = Items.filter((l) => l.expiresAt > nowS).sort((a, b) => a.at.localeCompare(b.at) || a.sk.localeCompare(b.sk));
    const mine = live.filter((l) => l.owner === owner);
    const release = () => deps.ddb.send(new DeleteCommand({ TableName: T(), Key: { pk: LEASE_PK, sk: id } })).catch(() => {});
    const globalRank = live.findIndex((l) => l.sk === id);
    const ownRank = mine.findIndex((l) => l.sk === id);
    if (ownRank >= limits.concurrent) {
      await release();
      throw fail(429, `Your plan runs ${limits.concurrent} render${limits.concurrent === 1 ? '' : 's'} at a time. Wait for the last one to finish.`);
    }
    if (globalRank >= (deps.cap || GLOBAL_CAP)) {
      await release();
      throw fail(429, 'The browser is busy. Try again in a few seconds.');
    }
    return release;
  }

  async function bill(owner, limits, durationMs) {
    const billed = billedMsOf(durationMs);
    const usage = (await deps.ddb.send(new UpdateCommand({
      TableName: T(), Key: usageKey(owner, monthOf()), UpdateExpression: 'ADD ms :ms, renders :one', ReturnValues: 'ALL_NEW',
      ExpressionAttributeValues: { ':ms': billed, ':one': 1 },
    }))).Attributes;
    const owed = overageCents(usage.ms, limits.seconds) - (usage.chargedCents || 0);
    if (owed > 0 && deps.creditTable) {
      try {
        await deps.ddb.send(new UpdateCommand({
          TableName: deps.creditTable, Key: { pk: `credit#${owner}`, sk: 'credit' }, UpdateExpression: 'ADD cents :neg SET updatedAt = :t', ConditionExpression: 'cents >= :c',
          ExpressionAttributeValues: { ':neg': -owed, ':c': owed, ':t': nowIso() },
        }));
        await deps.ddb.send(new UpdateCommand({ TableName: T(), Key: usageKey(owner, monthOf()), UpdateExpression: 'ADD chargedCents :c', ExpressionAttributeValues: { ':c': owed } }));
      } catch (err) {
        if (err.name !== 'ConditionalCheckFailedException') throw err;
      }
    }
    return billed;
  }

  // One render -> { kind, contentType, data? (base64), text?, result?, title, status, url, durationMs, billedMs }.
  async function render(owner, kind, input) {
    if (!deps.functionName || !T()) throw fail(503, 'Browser rendering isn’t switched on yet.');
    let options;
    try {
      options = cleanRequest(kind, input);
    } catch (err) {
      if (err instanceof BrowserInputError) throw fail(400, err.message);
      throw err;
    }
    const limits = browserLimitsFor(await deps.planOf(owner));
    const usage = await usageOf(owner);
    const owedSoFar = overageCents(usage.ms || 0, limits.seconds) - (usage.chargedCents || 0);
    if ((usage.ms || 0) >= limits.seconds * 1000 && (owedSoFar > 0 || (await creditCents(owner)) < 1)) {
      throw fail(402, `Your plan’s ${Math.round(limits.seconds / 3600)} browser hours this month are used up. Add credit to keep rendering ($0.30 an hour), or upgrade your plan.`);
    }
    const release = await lease(owner, limits);
    let out;
    try {
      const res = await deps.lambda.send(new InvokeCommand({ FunctionName: deps.functionName, Payload: Buffer.from(JSON.stringify({ kind, options })) }));
      out = JSON.parse(Buffer.from(res.Payload || []).toString() || '{}');
      if (res.FunctionError) out = { error: out.errorMessage?.includes('Task timed out') ? 'The page took too long.' : 'The browser crashed on that page. Try again, or a simpler page.', durationMs: out.durationMs || 30_000 };
    } finally {
      await release();
    }
    const billedMs = await bill(owner, limits, out.durationMs || 0);
    if (out.error) throw fail(422, out.error);
    return { ...out, ok: undefined, billedMs };
  }

  async function overview(owner, plan) {
    const usage = await usageOf(owner);
    return { usage: { month: monthOf(), seconds: Math.round((usage.ms || 0) / 1000), renders: usage.renders || 0, chargedCents: usage.chargedCents || 0, limits: browserLimitsFor(plan) }, plan };
  }

  // env.BROWSER ops: browser.screenshot / pdf / content / scrape.
  async function perform(owner, request) {
    const kind = String(request.op).slice('browser.'.length);
    if (!KINDS.includes(kind)) throw fail(400, `Unknown browser operation ${request.op}.`);
    return render(owner, kind, request.options || {});
  }

  async function routes(event, method, path, who, { json, error, parseJson }) {
    if (path === '/browser' && method === 'GET') return json(200, await overview(who.userId, who.plan));
    const match = path.match(/^\/browser\/([a-z]+)$/);
    if (match && method === 'POST' && KINDS.includes(match[1])) {
      const body = parseJson(event);
      if (!body) return error(400, 'Invalid JSON body.');
      return json(200, await render(who.userId, match[1], body));
    }
    return error(404, 'not_found');
  }

  return { render, overview, perform, routes, lease, bill };
}
