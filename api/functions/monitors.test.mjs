import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkOnce, cleanMonitor, cleanPage, dueNow, offsetOf, parseExpect, publicHost, statusMatches, transition, uptimeOf } from './monitors.mjs';
import { createMonitorService } from './monitor-service.mjs';
import { fakeDdb } from './test-fakes.mjs';

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
const reply = (status, body = '', headers = {}) => new Response(status === 204 || status === 304 ? null : body, { status, headers });

test('rules: inputs, plans and status codes', () => {
  assert.deepEqual(parseExpect('200-299, 301,4xx'), [[200, 299], [301, 301], [400, 499]]);
  assert.equal(parseExpect('abc'), null);
  assert.equal(parseExpect('299-200'), null);
  assert.ok(statusMatches('200-399', 302));
  assert.ok(!statusMatches('200', 201));

  const m = cleanMonitor({ url: 'https://shop.example.com/health' });
  assert.equal(m.name, 'shop.example.com');
  assert.equal(m.interval, 5);
  assert.equal(m.method, 'GET');
  assert.throws(() => cleanMonitor({ url: 'http://localhost:3000' }), /public address/);
  assert.throws(() => cleanMonitor({ url: 'http://10.0.0.5/' }), /public address/);
  assert.throws(() => cleanMonitor({ url: 'ftp://x.com' }), /https/);
  assert.throws(() => cleanMonitor({ url: 'https://x.com', interval: 1 }, 'launch'), /every 5 minutes/);
  assert.equal(cleanMonitor({ url: 'https://x.com', interval: 1 }, 'scale').interval, 1);
  assert.throws(() => cleanMonitor({ url: 'https://x.com', interval: 7 }, 'scale'), /one of/);
  assert.throws(() => cleanMonitor({ url: 'https://x.com', timeout: 30 }), /1 to 15/);
  assert.throws(() => cleanMonitor({ url: 'https://x.com', method: 'HEAD', keyword: 'ok' }), /use GET/);
  assert.throws(() => cleanMonitor({ url: 'https://x.com', webhook: 'http://hooks.example.com' }), /https/);
  assert.throws(() => cleanMonitor({ url: 'https://x.com', emails: 'not-an-email' }), /isn’t an email/);
  assert.deepEqual(cleanMonitor({ url: 'https://x.com', emails: 'A@x.com, b@y.org,a@x.com' }).emails, ['a@x.com', 'b@y.org']);
  const changed = cleanMonitor({ paused: true }, 'launch', m);
  assert.equal(changed.paused, true);
  assert.equal(changed.url, m.url, 'changes keep the other fields');

  assert.equal(cleanPage({ slug: 'acme-status', monitors: [] }).title, 'Service status');
  assert.throws(() => cleanPage({ slug: 'A' }), /slug/);
  assert.throws(() => cleanPage({ slug: 'acme', monitors: ['nope'] }), /monitor ids/);

  // Every monitor is due exactly once per interval, at its own minute.
  const id = 'm_abcdefghijk';
  const hits = Array.from({ length: 10 }, (_, minute) => dueNow(id, 5, minute)).filter(Boolean).length;
  assert.equal(hits, 2);
  assert.ok(dueNow(id, 1, 12345));
  assert.equal(typeof offsetOf(id), 'number');

  assert.equal(uptimeOf([]), null);
  assert.equal(uptimeOf([{ checks: 3, ups: 2 }, { checks: 1, ups: 1 }]), 75);
});

test('transitions: down after two failures in a row, one alert each way', () => {
  const ok = { ok: true, ms: 50 };
  const bad = { ok: false, error: 'HTTP 500' };
  let s = transition({}, ok);
  assert.deepEqual(s, { status: 'up', fails: 0, event: null });
  s = transition(s, bad);
  assert.deepEqual(s, { status: 'up', fails: 1, event: null }, 'one blip is not an outage');
  s = transition(s, bad);
  assert.equal(s.event, 'down');
  s = transition(s, bad);
  assert.deepEqual([s.status, s.event], ['down', null]);
  s = transition(s, ok);
  assert.deepEqual(s, { status: 'up', fails: 0, event: 'up' });
});

test('one check: status, keyword, redirects, timeouts and private hops', async () => {
  const base = { url: 'https://shop.example.com/', method: 'GET', timeout: 2, expect: '200-299' };
  assert.equal((await checkOnce(base, { fetch: async () => reply(200, 'hello'), resolve: publicDns })).ok, true);
  const down = await checkOnce(base, { fetch: async () => reply(503), resolve: publicDns });
  assert.deepEqual([down.ok, down.status, down.error], [false, 503, 'HTTP 503, expected 200-299']);
  assert.equal((await checkOnce({ ...base, keyword: 'Add to cart' }, { fetch: async () => reply(200, '<h1>Sale</h1>'), resolve: publicDns })).error, '“Add to cart” not found');
  assert.equal((await checkOnce({ ...base, keyword: 'Error', keywordMode: 'absent' }, { fetch: async () => reply(200, 'All good'), resolve: publicDns })).ok, true);

  const seen = [];
  const redirecting = async (url) => {
    seen.push(String(url));
    return String(url).endsWith('/') ? reply(301, '', { location: '/home' }) : reply(200, 'home');
  };
  const followed = await checkOnce({ ...base, expect: '200' }, { fetch: redirecting, resolve: publicDns });
  assert.equal(followed.ok, true);
  assert.deepEqual(seen, ['https://shop.example.com/', 'https://shop.example.com/home']);

  const sneaky = async (host) => (host === 'shop.example.com' ? publicDns() : [{ address: '169.254.169.254', family: 4 }]);
  const toPrivate = await checkOnce(base, { fetch: async () => reply(302, '', { location: 'http://metadata.evil.example/' }), resolve: sneaky });
  assert.match(toPrivate.error, /inside a network/, 'a redirect into a private network is refused');
  assert.equal(await publicHost('nowhere.invalid', async () => { throw new Error('ENOTFOUND'); }), null);

  const slow = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const timedOut = await checkOnce({ ...base, timeout: 1 }, { fetch: slow, resolve: publicDns });
  assert.equal(timedOut.error, 'Timed out after 1 s');
});

function setup(plan = 'launch') {
  const ddb = fakeDdb();
  const sent = [];
  const hooks = [];
  let site = { status: 200, body: 'ok' };
  const fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://hooks.example.com')) {
      hooks.push(JSON.parse(init.body));
      return reply(200);
    }
    return reply(site.status, site.body);
  };
  const ses = { send: async (cmd) => sent.push(cmd.input) };
  const service = createMonitorService({ ddb, dataTable: 'data', planOf: async () => plan, emailOf: async () => 'owner@example.com', ses, mailFrom: 'Lyrcloud <no-reply@lyrcloud.com>', fetch, resolve: publicDns });
  return { ddb, service, sent, hooks, setSite: (s) => (site = s) };
}

test('runner: checks due monitors, opens and closes incidents, alerts once each way', async () => {
  const { ddb, service, sent, hooks, setSite } = setup('scale');
  const { id } = await service.createMonitor('u1', 'scale', { url: 'https://shop.example.com/', name: 'Shop', interval: 1, webhook: 'https://hooks.example.com/x' });
  await service.createMonitor('u2', 'scale', { url: 'https://other.example.com/', interval: 1, paused: true });
  let t = Date.UTC(2026, 11, 6, 12, 0);
  const tick = async () => {
    const out = await service.run(t);
    t += 60_000;
    return out;
  };
  assert.deepEqual(await tick(), { due: 1, checked: 1, skipped: 0, down: 0 }, 'paused monitors are skipped');
  assert.equal((await service.overview('u1', 'scale')).monitors[0].status, 'up');

  setSite({ status: 500, body: 'oops' });
  await tick();
  assert.equal(sent.length, 0, 'no alert for one failure');
  assert.equal((await tick()).down, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].Content.Simple.Subject.Data, /Shop is down/);
  assert.deepEqual(sent[0].Destination.ToAddresses, ['owner@example.com'], 'the owner gets alerts by default');
  assert.equal(hooks[0].event, 'down');
  assert.match(hooks[0].text, /HTTP 500/);
  await tick();
  assert.equal(sent.length, 1, 'still down: no more alerts');

  setSite({ status: 200, body: 'ok' });
  await tick();
  assert.equal(sent.length, 2);
  assert.match(sent[1].Content.Simple.Subject.Data, /back up/);
  const { incidents } = await service.incidentsOf('u1');
  assert.equal(incidents.length, 1);
  assert.ok(incidents[0].end, 'the incident is closed');

  const detail = await service.detail('u1', id);
  assert.equal(detail.history.reduce((n, h) => n + h.checks, 0), 5);
  assert.equal(detail.uptime, 40);
  assert.equal(detail.incidents.length, 1);
  await assert.rejects(service.detail('u2', id), /No such monitor/);
  const writes = [...ddb.rows.keys()].filter((k) => k.startsWith('data|mhist#'));
  assert.equal(writes.length, 1, 'checks land in one hour bucket');
  await service.deleteMonitor('u1', id);
  assert.equal((await service.incidentsOf('u1')).incidents.length, 0, 'deleting a monitor removes its outages');
});

test('limits, edits, tests and public status pages', async () => {
  const { service, setSite } = setup('launch');
  const made = [];
  for (let i = 0; i < 10; i += 1) made.push(await service.createMonitor('u1', 'launch', { url: `https://s${i}.example.com/` }));
  await assert.rejects(service.createMonitor('u1', 'launch', { url: 'https://more.example.com/' }), /10 monitors/);
  const edited = await service.updateMonitor('u1', 'launch', made[0].id, { name: 'API', expect: '200' });
  assert.deepEqual([edited.name, edited.expect, edited.status], ['API', '200', 'pending']);
  await assert.rejects(service.updateMonitor('u1', 'launch', made[0].id, { interval: 1 }), /every 5 minutes/);
  setSite({ status: 404, body: '' });
  assert.equal((await service.testMonitor('u1', 'launch', made[0].id)).result.error, 'HTTP 404, expected 200');
  assert.equal((await service.testMonitor('u1', 'launch', null, { url: 'https://new.example.com/', expect: '404' })).result.ok, true);

  const { page } = await service.createPage('u1', 'launch', { slug: 'acme', title: 'Acme status', monitors: [made[0].id, made[1].id] });
  assert.equal(page.url, 'https://www.lyrcloud.com/status/?p=acme');
  await assert.rejects(service.createPage('u1', 'launch', { slug: 'acme-two' }), /1 status page/);
  await assert.rejects(service.createPage('u2', 'scale', { slug: 'acme' }), /taken/);
  await assert.rejects(service.createPage('u2', 'scale', { slug: 'mine', monitors: [made[0].id] }), /isn’t one of your monitors/);

  setSite({ status: 200, body: 'ok' });
  await service.run(Date.UTC(2026, 11, 6, 12, 0));
  const res = await service.statusRoute('/status/acme');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'public, max-age=60');
  assert.equal(res.headers['access-control-allow-origin'], '*');
  const status = JSON.parse(res.body);
  assert.equal(status.title, 'Acme status');
  assert.equal(status.monitors.length, 2);
  assert.equal(status.monitors[0].days.length, 30);
  assert.ok(!('url' in status.monitors[0]), 'status pages never show the checked URLs');
  assert.match((await service.statusRoute('/status/acme/badge.svg')).body, /<svg/);
  assert.equal((await service.statusRoute('/status/nope')).statusCode, 404);

  await service.deleteMonitor('u1', made[1].id);
  assert.equal(JSON.parse((await service.statusRoute('/status/acme')).body).monitors.length, 1, 'deleted monitors drop off the page');
  assert.equal((await service.deletePage('u1', 'acme')).deleted, 'acme');
  assert.equal((await service.statusRoute('/status/acme')).statusCode, 404);
});
