// Monitoring for the admin console (GET /admin/monitoring): is every Lyr product up, which Lambdas and APIs
// are failing, did last night's backup run, is email healthy, are the CDN tenants deployed, and when Lyr Watch
// last looked. Everything is read live and kept for CACHE_MS, so opening the tab costs next to nothing
// (GetMetricData is about $0.01 per 1,000 metrics; one look reads a few hundred).

export const CACHE_MS = 5 * 60 * 1000;
export const PRODUCTS = [
  ['Lyrcloud', 'https://www.lyrcloud.com/'],
  ['Lyrsoft', 'https://lyrsoft.com/'],
  ['Lyrshop', 'https://lyrshop.com/'],
  ['Lyrpay', 'https://lyrpay.com/'],
  ['Lyrtrip', 'https://www.lyrtrip.com/'],
  ['M R Shihab', 'https://mrshihab.com/'],
];
export const SLOW_MS = 3000;

// One check of a product's home page: up (2xx/3xx), slow, or down.
export async function checkSite(fetchFn, name, url, timeoutMs = 8000) {
  const started = Date.now();
  try {
    const res = await fetchFn(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'Mozilla/5.0 (Lyrcloud monitoring)' } });
    const ms = Date.now() - started;
    const ok = res.status < 400;
    return { name, url, status: res.status, ms, state: !ok ? 'down' : ms > SLOW_MS ? 'slow' : 'up' };
  } catch (err) {
    return { name, url, status: 0, ms: Date.now() - started, state: 'down', error: err.name === 'TimeoutError' ? 'No answer in 8 seconds' : err.message };
  }
}

// Cognito triggers say no by throwing (a wrong password, a refused sign-up), so Lambda counts every no as an
// error. Their errors are shown, not raised as problems.
export const REFUSES_BY_THROWING = /^(lyrcloud-lyr-account-bridge|lyrcloud-pre-sign-up|lyrtrip-auth-challenge)$/;

// GetMetricData SEARCH results -> { [label]: { [metric]: value } }
export function byLabel(results) {
  const out = {};
  for (const r of results || []) {
    const [metric] = r.Id.split('_');
    const value = (r.Values || []).reduce((n, v) => n + v, 0);
    (out[r.Label] ||= {})[metric] = value;
  }
  return out;
}

// Each Lambda's last 24 hours, the failing and throttled first.
export function lambdaRows(metrics) {
  return Object.entries(metrics)
    .map(([name, m]) => {
      const calls = Math.round(m.inv || 0);
      const errors = Math.round(m.err || 0);
      const expected = REFUSES_BY_THROWING.test(name);
      return { name, calls, errors, throttles: Math.round(m.thr || 0), errorRate: calls ? errors / calls : 0, ...(expected ? { expected: 'Sign-in trigger: a refused password or sign-up counts as an error' } : {}) };
    })
    .sort((a, b) => Boolean(a.expected) - Boolean(b.expected) || b.errors - a.errors || b.throttles - a.throttles || b.calls - a.calls);
}

export function backupSummary(manifest, nowMs) {
  if (!manifest) return { state: 'missing', message: 'No backup in the last two days.' };
  const age = nowMs - Date.parse(manifest.finishedAt || manifest.startedAt);
  const items = (manifest.tables || []).reduce((n, t) => n + (t.items || 0), 0);
  const files = (manifest.mirrors || []).reduce((n, m) => n + (m.objects || 0), 0);
  const errors = manifest.errors || [];
  return {
    state: errors.length ? 'errors' : age > 36 * 3600 * 1000 ? 'late' : 'ok',
    day: manifest.day, finishedAt: manifest.finishedAt || null, seconds: manifest.seconds ?? null,
    tables: (manifest.tables || []).length, items, userPools: (manifest.userPools || []).length,
    zones: (manifest.zones || []).length, sites: (manifest.sites || []).length, mirrors: (manifest.mirrors || []).length, files,
    accounts: (manifest.accounts || []).length, errors: errors.slice(0, 10),
  };
}

// What needs a look, worst first: products down, failing Lambdas and APIs, the backup, email, the CDN.
export function problems(s) {
  const out = [];
  for (const p of s.products || []) if (p.state === 'down') out.push({ severity: 'high', text: `${p.name} is down (${p.status || p.error})` });
  for (const p of s.products || []) if (p.state === 'slow') out.push({ severity: 'medium', text: `${p.name} took ${(p.ms / 1000).toFixed(1)} s to answer` });
  for (const l of s.lambdas || []) {
    if (l.expected) continue;
    if (l.errors >= 10 && l.errorRate >= 0.05) out.push({ severity: 'high', text: `${l.name}: ${l.errors} errors in 24 h (${Math.round(l.errorRate * 100)}%)` });
    else if (l.errors >= 1) out.push({ severity: 'low', text: `${l.name}: ${l.errors} error${l.errors === 1 ? '' : 's'} in 24 h` });
    if (l.throttles) out.push({ severity: 'medium', text: `${l.name}: ${l.throttles} calls throttled` });
  }
  for (const a of s.apis || []) if (a.c5xx >= 20) out.push({ severity: 'medium', text: `${a.name}: ${a.c5xx} server errors in 24 h` });
  if (s.backup && s.backup.state !== 'ok') out.push({ severity: 'high', text: s.backup.state === 'errors' ? `Last night’s backup had ${s.backup.errors.length} problem(s)` : s.backup.state === 'late' ? 'The nightly backup is late' : 'No backup found' });
  if (s.email?.bounceRate >= 0.05) out.push({ severity: 'high', text: `Email bounce rate ${(s.email.bounceRate * 100).toFixed(1)}% (AWS pauses sending at 10%)` });
  if (s.email?.complaintRate >= 0.001) out.push({ severity: 'high', text: `Email complaint rate ${(s.email.complaintRate * 100).toFixed(2)}% (AWS pauses sending at 0.5%)` });
  if (s.email && s.email.enforcement && s.email.enforcement !== 'HEALTHY') out.push({ severity: 'high', text: `Email sending is ${s.email.enforcement.toLowerCase()}` });
  for (const t of s.cdn?.tenants || []) if (t.status !== 'Deployed' || !t.enabled) out.push({ severity: 'low', text: `CDN ${t.domains.join(', ') || t.name}: ${t.enabled ? t.status : 'disabled'}` });
  if (s.watch?.errors?.length) out.push({ severity: 'medium', text: `Lyr Watch couldn’t read: ${s.watch.errors.join('; ')}` });
  if (s.watch?.lastRun && s.at && Date.parse(s.at) - s.watch.lastRun > 45 * 60 * 1000) out.push({ severity: 'high', text: 'Lyr Watch hasn’t run for over 45 minutes' });
  const order = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => order[a.severity] - order[b.severity]);
}

// deps: { cw, apigw2, s3, ses, cf, fetchFn, watchState, backupBucket, now, commands }
export function createMonitoring(deps) {
  const { cw, apigw2, s3, ses, cf, fetchFn = fetch, watchState, backupBucket, now = Date.now, commands: C } = deps;
  let cached = null;

  async function metrics(queries, hours = 24) {
    const end = new Date(Math.floor(now() / 60000) * 60000);
    const start = new Date(end.getTime() - hours * 3600 * 1000);
    const results = [];
    let NextToken;
    do {
      const res = await cw.send(new C.GetMetricData({ MetricDataQueries: queries, StartTime: start, EndTime: end, NextToken, MaxDatapoints: 2000 }));
      results.push(...(res.MetricDataResults || []));
      NextToken = res.NextToken;
    } while (NextToken);
    return results;
  }
  const search = (id, expr, stat) => ({ Id: id, Expression: `SEARCH('${expr}', '${stat}', 3600)`, ReturnData: true });

  const parts = {
    async products() {
      return Promise.all(PRODUCTS.map(([name, url]) => checkSite(fetchFn, name, url)));
    },
    async lambdas() {
      const results = await metrics([
        search('inv_q', '{AWS/Lambda,FunctionName} MetricName="Invocations"', 'Sum'),
        search('err_q', '{AWS/Lambda,FunctionName} MetricName="Errors"', 'Sum'),
        search('thr_q', '{AWS/Lambda,FunctionName} MetricName="Throttles"', 'Sum'),
      ]);
      return lambdaRows(byLabel(results.map((r) => ({ ...r, Label: String(r.Label || '').replace(/ (Invocations|Errors|Throttles)$/, '') }))));
    },
    async apis() {
      const names = {};
      let NextToken;
      do {
        const page = await apigw2.send(new C.GetApis({ NextToken }));
        for (const api of page.Items || []) names[api.ApiId] = api.Name;
        NextToken = page.NextToken;
      } while (NextToken);
      const results = await metrics([
        search('req_q', '{AWS/ApiGateway,ApiId} MetricName="Count"', 'Sum'),
        search('c4_q', '{AWS/ApiGateway,ApiId} MetricName="4xx"', 'Sum'),
        search('c5_q', '{AWS/ApiGateway,ApiId} MetricName="5xx"', 'Sum'),
      ]);
      const rows = byLabel(results.map((r) => ({ ...r, Label: String(r.Label || '').replace(/ (Count|4xx|5xx)$/, '') })));
      return Object.entries(rows)
        .map(([id, m]) => ({ id, name: names[id] || id, requests: Math.round(m.req || 0), c4xx: Math.round(m.c4 || 0), c5xx: Math.round(m.c5 || 0) }))
        .sort((a, b) => b.c5xx - a.c5xx || b.requests - a.requests);
    },
    async backup() {
      if (!backupBucket) return { state: 'missing', message: 'Lyr Backup isn’t set up.' };
      for (const back of [0, 1]) {
        const day = new Date(now() - back * 86400000).toISOString().slice(0, 10);
        try {
          const res = await s3.send(new C.GetObject({ Bucket: backupBucket, Key: `daily/${day}/manifest.json` }));
          return backupSummary(JSON.parse(await res.Body.transformToString()), now());
        } catch (err) {
          if (err.name !== 'NoSuchKey' && err.name !== 'AccessDenied') throw err;
        }
      }
      return backupSummary(null, now());
    },
    async email() {
      const account = await ses.send(new C.GetAccount({}));
      const results = await metrics([
        { Id: 'bounce', MetricStat: { Metric: { Namespace: 'AWS/SES', MetricName: 'Reputation.BounceRate' }, Period: 3600, Stat: 'Average' } },
        { Id: 'complaint', MetricStat: { Metric: { Namespace: 'AWS/SES', MetricName: 'Reputation.ComplaintRate' }, Period: 3600, Stat: 'Average' } },
      ]);
      const last = (id) => results.find((r) => r.Id === id)?.Values?.[0] ?? 0;
      return {
        sent24h: account.SendQuota?.SentLast24Hours ?? null, max24h: account.SendQuota?.Max24HourSend ?? null,
        enforcement: account.EnforcementStatus || null, production: Boolean(account.ProductionAccessEnabled),
        bounceRate: last('bounce'), complaintRate: last('complaint'),
      };
    },
    async cdn() {
      const tenants = [];
      let Marker;
      do {
        const page = await cf.send(new C.ListDistributionTenants({ Marker }));
        for (const t of page.DistributionTenantList || []) {
          tenants.push({ name: t.Name, status: t.Status, enabled: t.Enabled !== false, domains: (t.Domains || []).map((d) => d.Domain).filter((d) => !d.startsWith('lyr-cdn.')) });
        }
        Marker = page.NextMarker;
      } while (Marker);
      return { tenants };
    },
    async watch() {
      const state = watchState ? await watchState() : null;
      return state ? { lastRun: state.lastRun, alerts: state.alerts, emailMode: state.emailMode || null, errors: state.errors || [], stats: state.stats || {} } : null;
    },
  };

  async function summary({ fresh = false } = {}) {
    if (!fresh && cached && now() - cached.t < CACHE_MS) return cached.value;
    const value = { at: new Date(now()).toISOString(), failed: {} };
    await Promise.all(Object.entries(parts).map(async ([name, fn]) => {
      try {
        value[name] = await fn();
      } catch (err) {
        value[name] = null;
        value.failed[name] = `${err.name || 'Error'}: ${err.message || ''}`.slice(0, 200);
        console.error('monitoring part failed', name, err);
      }
    }));
    value.problems = problems(value);
    cached = { t: now(), value };
    return value;
  }
  return { summary };
}
