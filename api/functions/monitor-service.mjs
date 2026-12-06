// Lyrcloud Uptime Monitors (rules in monitors.mjs): monitors, the once-a-minute runner, alerts, incidents and
// public status pages. Used by the API (/monitors routes, { task: 'monitor-run' }, public GET /status/{slug}).
//
// Data table rows:
//   mon#all          sk <id>                { owner, name, url, method, interval, timeout, expect, keyword, keywordMode,
//                                            emails, webhook, paused, status, fails, since, lastError, createdAt }
//                                            (written on edits and when the status or failure count changes)
//   mhist#<id>       sk <YYYY-MM-DDTHH>     { checks, ups, ms, last: { at, ok, status, ms, error } }   one write per check
//   minc#<owner>     sk <start>#<id>        { monitorId, name, url, start, end, error }               outages
//   mpage#<owner>    sk <slug>              { title, monitors, createdAt }                            status pages
//   mslug#<slug>     sk p                   { owner }                                                 who owns a slug
import { SendEmailCommand } from '@aws-sdk/client-sesv2';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  ALL_PK, alertMessage, checkOnce, cleanMonitor, cleanPage, dueNow, HISTORY_DAYS, histKey, hourOf, INCIDENT_DAYS, incidentsPk, minuteOf,
  MONITOR_ID_RE, MonitorInputError, monitorLimitsFor, newMonitorId, pagesPk, SLUG_RE, slugKey, transition, uptimeOf,
} from './monitors.mjs';
import { StorageError } from './storage.mjs';

const RUN_POOL = 50; // checks at once
const RUN_BUDGET_MS = 12_000; // monitors not started by then wait for the next minute
const PUBLIC_FIELDS = ['name', 'url', 'method', 'interval', 'timeout', 'expect', 'keyword', 'keywordMode', 'emails', 'webhook', 'paused', 'status', 'since', 'lastError', 'createdAt', 'updatedAt'];

// deps: { ddb, dataTable, planOf, emailOf: async (owner) => address | null, ses?, mailFrom?, fetch?, resolve?, statusUrl? }
export function createMonitorService(deps) {
  const T = () => deps.dataTable;
  const fail = (status, message) => new StorageError(status, message);
  const nowIso = () => new Date().toISOString();
  const ttl = (days) => Math.floor(Date.now() / 1000) + days * 86400;
  const get = async (Key) => (await deps.ddb.send(new GetCommand({ TableName: T(), Key, ConsistentRead: true }))).Item;
  const put = (Item, extra = {}) => deps.ddb.send(new PutCommand({ TableName: T(), Item, ...extra }));
  const del = (Key) => deps.ddb.send(new DeleteCommand({ TableName: T(), Key }));
  async function queryAll(input) {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await deps.ddb.send(new QueryCommand({ TableName: T(), ...input, ExclusiveStartKey }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }
  const clean = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof MonitorInputError) throw fail(400, err.message);
      throw err;
    }
  };
  const publicMonitor = (row) => ({ id: row.sk, ...Object.fromEntries(PUBLIC_FIELDS.map((k) => [k, row[k] ?? null])), status: row.paused ? 'paused' : row.status || 'pending' });

  const allMonitors = () => queryAll({ KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': ALL_PK } });
  const monitorsOf = async (owner) => (await queryAll({ KeyConditionExpression: 'pk = :pk', FilterExpression: '#o = :o', ExpressionAttributeNames: { '#o': 'owner' }, ExpressionAttributeValues: { ':pk': ALL_PK, ':o': owner } }));
  async function monitorOf(owner, id) {
    if (!MONITOR_ID_RE.test(String(id))) throw fail(404, 'No such monitor.');
    const row = await get({ pk: ALL_PK, sk: id });
    if (!row || row.owner !== owner) throw fail(404, 'No such monitor.');
    return row;
  }
  // Hour buckets from `hours` ago to now, oldest first.
  const historyOf = (id, hours) => queryAll({ KeyConditionExpression: 'pk = :pk AND sk >= :from', ExpressionAttributeValues: { ':pk': `mhist#${id}`, ':from': hourOf(Date.now() - (hours - 1) * 3600_000) } });
  const lastOf = (buckets) => buckets.at(-1)?.last || null;

  async function createMonitor(owner, plan, body) {
    const fields = clean(() => cleanMonitor(body, plan));
    const limit = monitorLimitsFor(plan).monitors;
    if ((await monitorsOf(owner)).length >= limit) throw fail(403, `Your plan includes ${limit} monitors. Delete one, or upgrade your plan.`);
    const row = { pk: ALL_PK, sk: newMonitorId(), owner, ...fields, status: 'pending', fails: 0, since: nowIso(), lastError: null, createdAt: nowIso() };
    await put(row);
    return publicMonitor(row);
  }
  async function updateMonitor(owner, plan, id, body) {
    const row = await monitorOf(owner, id);
    const next = { ...row, ...clean(() => cleanMonitor(body, plan, row)), updatedAt: nowIso() };
    if (row.url !== next.url || row.expect !== next.expect || row.keyword !== next.keyword || row.keywordMode !== next.keywordMode || row.method !== next.method) Object.assign(next, { status: 'pending', fails: 0, since: nowIso(), lastError: null });
    if (row.paused && !next.paused) Object.assign(next, { status: 'pending', fails: 0, since: nowIso() });
    await put(next);
    return publicMonitor(next);
  }
  async function deleteMonitor(owner, id) {
    await monitorOf(owner, id);
    await del({ pk: ALL_PK, sk: id });
    // Its outages go too, so a deleted monitor never shows as down. Its hour buckets expire on their own.
    const incidents = await queryAll({ KeyConditionExpression: 'pk = :pk', FilterExpression: 'monitorId = :id', ExpressionAttributeValues: { ':pk': incidentsPk(owner), ':id': id } });
    await Promise.all(incidents.map((row) => del({ pk: row.pk, sk: row.sk })));
    return { deleted: id };
  }
  async function overview(owner, plan) {
    const rows = await monitorsOf(owner);
    const monitors = await Promise.all(rows.map(async (row) => {
      const day = await historyOf(row.sk, 24);
      return { ...publicMonitor(row), uptime24h: uptimeOf(day), last: lastOf(day), spark: day.slice(-24).map((b) => ({ hour: b.sk, uptime: uptimeOf([b]), ms: b.checks ? Math.round(b.ms / b.checks) : null })) };
    }));
    const pages = (await queryAll({ KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pagesPk(owner) } })).map((p) => ({ slug: p.sk, title: p.title, monitors: p.monitors || [], url: statusPageUrl(p.sk) }));
    return { monitors: monitors.sort((a, b) => a.createdAt.localeCompare(b.createdAt)), pages, limits: monitorLimitsFor(plan), plan };
  }
  async function detail(owner, id, range = '24h') {
    const row = await monitorOf(owner, id);
    const hours = { '24h': 24, '7d': 168, '30d': 720, '90d': 2160 }[range];
    if (!hours) throw fail(400, 'Use range 24h, 7d, 30d or 90d.');
    const buckets = await historyOf(id, hours);
    const incidents = (await queryAll({ KeyConditionExpression: 'pk = :pk', FilterExpression: 'monitorId = :id', ExpressionAttributeValues: { ':pk': incidentsPk(owner), ':id': id }, ScanIndexForward: false })).slice(0, 20);
    return {
      monitor: publicMonitor(row), range, uptime: uptimeOf(buckets), last: lastOf(buckets),
      history: buckets.map((b) => ({ hour: b.sk, checks: b.checks, ups: b.ups, avgMs: b.checks ? Math.round(b.ms / b.checks) : null })),
      incidents: incidents.map(publicIncident),
    };
  }
  const publicIncident = (row) => ({ monitorId: row.monitorId, name: row.name, start: row.start, end: row.end || null, error: row.error || null });
  async function incidentsOf(owner) {
    const rows = await deps.ddb.send(new QueryCommand({ TableName: T(), KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': incidentsPk(owner) }, ScanIndexForward: false, Limit: 50 }));
    return { incidents: (rows.Items || []).map(publicIncident) };
  }
  // A check right now, without changing the monitor's state (the dashboard's and CLI's "Test").
  async function testMonitor(owner, plan, id, body) {
    const target = id ? await monitorOf(owner, id) : clean(() => cleanMonitor(body, plan));
    return { result: await checkOnce(target, { fetch: deps.fetch, resolve: deps.resolve }) };
  }

  // ---- alerts
  async function alert(row, event, result, downSince) {
    const message = alertMessage(row, event, result, downSince);
    const emails = row.emails?.length ? row.emails : [await deps.emailOf?.(row.owner)].filter(Boolean);
    const jobs = [];
    if (emails.length && deps.ses && deps.mailFrom) {
      jobs.push(deps.ses.send(new SendEmailCommand({
        FromEmailAddress: deps.mailFrom, Destination: { ToAddresses: emails },
        Content: { Simple: { Subject: { Data: message.subject, Charset: 'UTF-8' }, Body: { Text: { Data: message.text, Charset: 'UTF-8' } } } },
      })));
    }
    if (row.webhook) {
      const body = JSON.stringify({ text: message.short, content: message.short, event, monitor: { id: row.sk, name: row.name, url: row.url }, status: result.status, error: result.error, ms: result.ms, at: nowIso() });
      jobs.push((deps.fetch || fetch)(row.webhook, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'LyrcloudMonitor/1.0' }, body, redirect: 'manual', signal: AbortSignal.timeout(5000) }));
    }
    const settled = await Promise.allSettled(jobs);
    for (const s of settled) if (s.status === 'rejected') console.error('Monitor alert failed', row.sk, s.reason?.message);
  }

  // ---- the runner: every monitor due this minute, in one batch
  async function record(row, result, at) {
    await deps.ddb.send(new UpdateCommand({
      TableName: T(), Key: histKey(row.sk, hourOf(at)),
      UpdateExpression: 'ADD checks :one, ups :up, ms :ms SET #last = :last, expiresAt = :e',
      ExpressionAttributeNames: { '#last': 'last' },
      ExpressionAttributeValues: { ':one': 1, ':up': result.ok ? 1 : 0, ':ms': result.ms, ':last': { at: at.toISOString(), ...result }, ':e': ttl(HISTORY_DAYS) },
    }));
    const next = transition(row, result);
    if (next.status === (row.status || 'pending') && next.fails === (row.fails || 0)) return next;
    const changed = next.status !== (row.status || 'pending');
    const since = changed ? at.toISOString() : row.since;
    try {
      await deps.ddb.send(new UpdateCommand({
        TableName: T(), Key: { pk: ALL_PK, sk: row.sk }, ConditionExpression: 'attribute_exists(pk)',
        UpdateExpression: 'SET #s = :s, fails = :f, since = :since, lastError = :err',
        ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': next.status, ':f': next.fails, ':since': since, ':err': result.ok ? row.lastError || null : result.error },
      }));
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return next; // deleted meanwhile
      throw err;
    }
    if (next.event === 'down') {
      await put({ pk: incidentsPk(row.owner), sk: `${at.toISOString()}#${row.sk}`, monitorId: row.sk, name: row.name, url: row.url, start: at.toISOString(), end: null, error: result.error, expiresAt: ttl(INCIDENT_DAYS) });
      await alert(row, 'down', result);
    }
    if (next.event === 'up') {
      await put({ pk: incidentsPk(row.owner), sk: `${row.since}#${row.sk}`, monitorId: row.sk, name: row.name, url: row.url, start: row.since, end: at.toISOString(), error: row.lastError || null, expiresAt: ttl(INCIDENT_DAYS) });
      await alert(row, 'up', result, row.since);
    }
    return next;
  }

  async function run(nowMs = Date.now()) {
    if (!T()) return { checked: 0 };
    const minute = minuteOf(nowMs);
    const due = (await allMonitors()).filter((row) => !row.paused && dueNow(row.sk, row.interval || 5, minute));
    const started = Date.now();
    let checked = 0;
    let skipped = 0;
    let down = 0;
    let next = 0;
    async function worker() {
      while (next < due.length) {
        const row = due[next++];
        if (Date.now() - started > RUN_BUDGET_MS) {
          skipped += 1;
          continue;
        }
        try {
          const result = await checkOnce(row, { fetch: deps.fetch, resolve: deps.resolve });
          const state = await record(row, result, new Date());
          checked += 1;
          if (state.status === 'down') down += 1;
        } catch (err) {
          console.error('Monitor check failed', row.sk, err);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(RUN_POOL, due.length) }, worker));
    if (skipped) console.warn(`Monitor run skipped ${skipped} of ${due.length} monitors (over the time budget)`);
    return { due: due.length, checked, skipped, down };
  }

  // ---- status pages
  const statusPageUrl = (slug) => `https://www.lyrcloud.com/status/?p=${slug}`;
  async function createPage(owner, plan, body) {
    const page = clean(() => cleanPage(body));
    const limit = monitorLimitsFor(plan).pages;
    const existing = await queryAll({ KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pagesPk(owner) } });
    if (existing.length >= limit) throw fail(403, `Your plan includes ${limit} status page${limit === 1 ? '' : 's'}. Delete one, or upgrade your plan.`);
    await checkOwned(owner, page.monitors);
    try {
      await put({ ...slugKey(page.slug), owner }, { ConditionExpression: 'attribute_not_exists(pk)' });
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') throw fail(409, `The address ${page.slug} is taken. Pick another.`);
      throw err;
    }
    await put({ pk: pagesPk(owner), sk: page.slug, title: page.title, monitors: page.monitors, createdAt: nowIso() });
    return { page: { slug: page.slug, title: page.title, monitors: page.monitors, url: statusPageUrl(page.slug) } };
  }
  async function pageOf(owner, slug) {
    if (!SLUG_RE.test(String(slug))) throw fail(404, 'No such status page.');
    const row = await get({ pk: pagesPk(owner), sk: slug });
    if (!row) throw fail(404, 'No such status page.');
    return row;
  }
  async function checkOwned(owner, ids) {
    if (!ids.length) return;
    const mine = new Set((await monitorsOf(owner)).map((r) => r.sk));
    const other = ids.find((id) => !mine.has(id));
    if (other) throw fail(400, `${other} isn’t one of your monitors.`);
  }
  async function updatePage(owner, slug, body) {
    const row = await pageOf(owner, slug);
    const next = clean(() => cleanPage(body, { slug, title: row.title, monitors: row.monitors || [] }));
    await checkOwned(owner, next.monitors);
    await put({ ...row, title: next.title, monitors: next.monitors, updatedAt: nowIso() });
    return { page: { slug, title: next.title, monitors: next.monitors, url: statusPageUrl(slug) } };
  }
  async function deletePage(owner, slug) {
    await pageOf(owner, slug);
    await del({ pk: pagesPk(owner), sk: slug });
    await del(slugKey(slug));
    return { deleted: slug };
  }
  // GET /status/{slug}, public and cached at the edge for a minute: names, current status and 30 days of bars.
  async function publicStatus(slug) {
    if (!SLUG_RE.test(String(slug))) return null;
    const owner = (await get(slugKey(slug)))?.owner;
    if (!owner) return null;
    const page = await get({ pk: pagesPk(owner), sk: slug });
    if (!page) return null;
    const rows = (await Promise.all((page.monitors || []).map((id) => get({ pk: ALL_PK, sk: id })))).filter((r) => r && r.owner === owner);
    const monitors = await Promise.all(rows.map(async (row) => {
      const buckets = await historyOf(row.sk, 720);
      const byDay = new Map();
      for (const b of buckets) {
        const day = b.sk.slice(0, 10);
        const d = byDay.get(day) || { checks: 0, ups: 0 };
        d.checks += b.checks || 0;
        d.ups += b.ups || 0;
        byDay.set(day, d);
      }
      const days = [];
      for (let i = 29; i >= 0; i -= 1) {
        const day = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10);
        days.push({ date: day, uptime: uptimeOf(byDay.has(day) ? [byDay.get(day)] : []) });
      }
      return { name: row.name, status: row.paused ? 'paused' : row.status || 'pending', since: row.since, uptime30d: uptimeOf(buckets), avgMs: lastOf(buckets)?.ms ?? null, days };
    }));
    const ids = new Set(rows.map((r) => r.sk));
    const incidents = (await deps.ddb.send(new QueryCommand({ TableName: T(), KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': incidentsPk(owner) }, ScanIndexForward: false, Limit: 100 }))).Items || [];
    const overall = monitors.some((m) => m.status === 'down') ? (monitors.every((m) => m.status === 'down') ? 'outage' : 'partial') : 'operational';
    return {
      title: page.title, slug, overall, monitors, updatedAt: nowIso(),
      incidents: incidents.filter((i) => ids.has(i.monitorId)).slice(0, 10).map((i) => ({ name: i.name, start: i.start, end: i.end || null })),
    };
  }
  async function statusRoute(path) {
    const match = /^\/status\/([a-z0-9-]+)(\.json|\/badge\.svg)?$/.exec(path);
    const headers = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' };
    const out = match && (await publicStatus(match[1]));
    if (!out) return { statusCode: 404, headers: { ...headers, 'content-type': 'application/json', 'cache-control': 'public, max-age=30' }, body: JSON.stringify({ error: 'No such status page.' }) };
    if (match[2] === '/badge.svg') return { statusCode: 200, headers: { ...headers, 'content-type': 'image/svg+xml' }, body: badge(out.overall) };
    return { statusCode: 200, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(out) };
  }

  async function routes(event, method, path, who, { json, error, parseJson }) {
    if (!T()) return error(503, 'Monitors aren’t switched on yet.');
    const owner = who.userId;
    const body = () => parseJson(event) || {};
    if (path === '/monitors' && method === 'GET') return json(200, await overview(owner, who.plan));
    if (path === '/monitors' && method === 'POST') return json(200, { monitor: await createMonitor(owner, who.plan, body()) });
    if (path === '/monitors/test' && method === 'POST') return json(200, await testMonitor(owner, who.plan, null, body()));
    if (path === '/monitors/incidents' && method === 'GET') return json(200, await incidentsOf(owner));
    if (path === '/monitors/pages' && method === 'POST') return json(200, await createPage(owner, who.plan, body()));
    let m = /^\/monitors\/pages\/([^/]+)$/.exec(path);
    if (m) {
      const slug = decodeURIComponent(m[1]);
      if (method === 'POST') return json(200, await updatePage(owner, slug, body()));
      if (method === 'DELETE') return json(200, await deletePage(owner, slug));
      return error(404, 'not_found');
    }
    m = /^\/monitors\/([^/]+)(\/test)?$/.exec(path);
    if (!m) return error(404, 'not_found');
    const id = decodeURIComponent(m[1]);
    if (m[2] && method === 'POST') return json(200, await testMonitor(owner, who.plan, id));
    if (method === 'GET') return json(200, await detail(owner, id, event.queryStringParameters?.range || '24h'));
    if (method === 'POST') return json(200, { monitor: await updateMonitor(owner, who.plan, id, body()) });
    if (method === 'DELETE') return json(200, await deleteMonitor(owner, id));
    return error(404, 'not_found');
  }

  return { createMonitor, updateMonitor, deleteMonitor, overview, detail, incidentsOf, testMonitor, run, createPage, updatePage, deletePage, publicStatus, statusRoute, routes };
}

function badge(overall) {
  const [label, color] = { operational: ['operational', '#16a34a'], partial: ['partial outage', '#ea580c'], outage: ['major outage', '#dc2626'] }[overall];
  const w1 = 46;
  const w2 = 8 + label.length * 6.6;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w1 + w2}" height="20" role="img" aria-label="status: ${label}"><title>status: ${label}</title><rect width="${w1}" height="20" fill="#555"/><rect x="${w1}" width="${w2}" height="20" fill="${color}"/><g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11"><text x="7" y="14">status</text><text x="${w1 + 5}" y="14">${label}</text></g></svg>`;
}
