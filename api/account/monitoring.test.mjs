// The admin console's Monitoring tab (monitoring.mjs) with AWS and the web replaced by fakes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backupSummary, byLabel, checkSite, createMonitoring, lambdaRows, problems, PRODUCTS } from './monitoring.mjs';

test('site checks: up, slow, down and no answer', async () => {
  const ok = await checkSite(async () => ({ status: 200 }), 'A', 'https://a.example/');
  assert.equal(ok.state, 'up');
  const bad = await checkSite(async () => ({ status: 503 }), 'B', 'https://b.example/');
  assert.equal(bad.state, 'down');
  const gone = await checkSite(async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); }, 'C', 'https://c.example/');
  assert.equal(gone.state, 'down');
  assert.match(gone.error, /8 seconds/);
});

test('Lambda rows and what needs a look, worst first', () => {
  const rows = lambdaRows(byLabel([
    { Id: 'inv_q', Label: 'lyrcloud-domains', Values: [100, 100] },
    { Id: 'err_q', Label: 'lyrcloud-domains', Values: [15] },
    { Id: 'inv_q', Label: 'quiet', Values: [5] },
    { Id: 'thr_q', Label: 'quiet', Values: [2] },
    { Id: 'inv_q', Label: 'lyrcloud-pre-sign-up', Values: [9] },
    { Id: 'err_q', Label: 'lyrcloud-pre-sign-up', Values: [30] },
  ]));
  assert.equal(rows.at(-1).name, 'lyrcloud-pre-sign-up', 'refusals by design sort last');
  assert.match(rows.at(-1).expected, /Sign-in trigger/);
  assert.deepEqual(rows.slice(0, 2).map((r) => [r.name, r.calls, r.errors, r.throttles]), [['lyrcloud-domains', 200, 15, 0], ['quiet', 5, 0, 2]]);
  const list = problems({
    at: '2026-12-08T10:00:00Z',
    products: [{ name: 'Lyrpay', state: 'down', status: 502 }, { name: 'Lyrsoft', state: 'up' }],
    lambdas: rows, apis: [{ name: 'x', c5xx: 30 }],
    backup: { state: 'ok' }, email: { bounceRate: 0, complaintRate: 0, enforcement: 'HEALTHY' },
    cdn: { tenants: [{ name: 't', status: 'InProgress', enabled: true, domains: ['a.com'] }] },
    watch: { lastRun: Date.parse('2026-12-08T09:50:00Z'), errors: [] },
  });
  assert.equal(list[0].text, 'Lyrpay is down (502)');
  assert.ok(list.some((p) => /lyrcloud-domains: 15 errors/.test(p.text) && p.severity === 'high'));
  assert.ok(list.some((p) => /quiet: 2 calls throttled/.test(p.text)));
  assert.ok(list.some((p) => /x: 30 server errors/.test(p.text)));
  assert.equal(list.at(-1).severity, 'low');
  assert.ok(!list.some((p) => /pre-sign-up/.test(p.text)), 'sign-in refusals aren’t problems');
});

test('backup summary: ok, errors, late, missing', () => {
  const now = Date.parse('2026-12-08T10:00:00Z');
  const m = { day: '2026-12-08', finishedAt: '2026-12-08T03:31:00Z', seconds: 19, tables: [{ items: 3 }, { items: 4 }], mirrors: [{ objects: 10 }], errors: [] };
  assert.equal(backupSummary(m, now).state, 'ok');
  assert.equal(backupSummary(m, now).items, 7);
  assert.equal(backupSummary(m, now).files, 10);
  assert.equal(backupSummary({ ...m, errors: ['x'] }, now).state, 'errors');
  assert.equal(backupSummary(m, now + 2 * 86400000).state, 'late');
  assert.equal(backupSummary(null, now).state, 'missing');
});

test('the summary keeps going when one part fails, and is cached', async () => {
  let reads = 0;
  class Cmd { constructor(input) { this.input = input; } }
  const C = { GetMetricData: class extends Cmd {}, GetApis: class extends Cmd {}, GetObject: class extends Cmd {}, GetAccount: class extends Cmd {}, ListDistributionTenants: class extends Cmd {} };
  let t = Date.parse('2026-12-08T10:00:00Z');
  const mon = createMonitoring({
    now: () => t,
    fetchFn: async () => ({ status: 200 }),
    cw: { send: async () => { reads++; return { MetricDataResults: [] }; } },
    apigw2: { send: async () => { throw Object.assign(new Error('no'), { name: 'AccessDeniedException' }); } },
    s3: { send: async (c) => ({ Body: { transformToString: async () => JSON.stringify({ day: c.input.Key.split('/')[1], finishedAt: new Date(t - 3600000).toISOString(), tables: [], mirrors: [], errors: [] }) } }) },
    ses: { send: async () => ({ SendQuota: { SentLast24Hours: 3, Max24HourSend: 50000 }, EnforcementStatus: 'HEALTHY', ProductionAccessEnabled: true }) },
    cf: { send: async () => ({ DistributionTenantList: [{ Name: 'site-x', Status: 'Deployed', Enabled: true, Domains: [{ Domain: 'lyr-cdn.x.com' }, { Domain: 'x.com' }] }] }) },
    watchState: async () => ({ lastRun: t - 60000, alerts: 0, errors: [] }),
    backupBucket: 'b', commands: C,
  });
  const a = await mon.summary();
  assert.equal(a.products.length, PRODUCTS.length);
  assert.equal(a.apis, null);
  assert.match(a.failed.apis, /AccessDenied/);
  assert.equal(a.backup.state, 'ok');
  assert.deepEqual(a.cdn.tenants[0].domains, ['x.com']);
  assert.equal(a.email.sent24h, 3);
  const before = reads;
  t += 60000;
  await mon.summary();
  assert.equal(reads, before, 'cached');
  await mon.summary({ fresh: true });
  assert.ok(reads > before);
});
