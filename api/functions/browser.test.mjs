import assert from 'node:assert/strict';
import { test } from 'node:test';
import { billedMsOf, blockedHost, cleanRequest, overageCents, urlError } from './browser.mjs';
import { createBrowserService } from './browser-service.mjs';
import { closeBrowser, hostAllowed, render } from './browser-handler.mjs';
import { makeEnv } from './runtime.mjs';
import { cleanBindings } from './storage.mjs';
import { fakeDdb } from './test-fakes.mjs';

test('requests are checked before Chrome sees them', () => {
  assert.deepEqual(cleanRequest('screenshot', { url: 'https://example.com' }), { url: 'https://example.com/', timeout: 15_000, type: 'png' });
  const pdf = cleanRequest('pdf', { html: '<h1>Hi</h1>', margin: { top: '1cm' }, landscape: true });
  assert.equal(pdf.format, 'A4');
  assert.equal(pdf.printBackground, true);
  assert.deepEqual(pdf.margin, { top: '1cm' });
  assert.deepEqual(cleanRequest('scrape', { url: 'https://example.com', selectors: { title: 'h1' } }).selectors, { title: 'h1' });
  for (const [kind, input] of [
    ['screenshot', {}],
    ['screenshot', { url: 'ftp://example.com' }],
    ['screenshot', { url: 'https://example.com', html: '<p>' }],
    ['screenshot', { url: 'https://example.com', type: 'gif' }],
    ['screenshot', { url: 'https://example.com', type: 'png', quality: 50 }],
    ['screenshot', { url: 'https://example.com', fullPage: true, selector: 'main' }],
    ['screenshot', { url: 'https://example.com', viewport: { width: 5000, height: 100 } }],
    ['screenshot', { url: 'https://example.com', timeout: 60_000 }],
    ['screenshot', { url: 'https://example.com', headers: { 'X-Bad': 'a\r\nb' } }],
    ['pdf', { url: 'https://example.com', format: 'B5' }],
    ['pdf', { url: 'https://example.com', margin: { top: '1 furlong' } }],
    ['scrape', { url: 'https://example.com' }],
    ['scrape', { url: 'https://example.com', selectors: { 'bad name': 'h1' } }],
    ['video', { url: 'https://example.com' }],
  ]) assert.throws(() => cleanRequest(kind, input), undefined, JSON.stringify([kind, input]));
});

test('internal addresses are never opened', async () => {
  for (const url of ['http://localhost:9001/', 'http://127.0.0.1/', 'http://169.254.169.254/latest', 'http://10.1.2.3/', 'http://[::1]/', 'http://2130706433/', 'http://metadata.internal/', 'https://user:pw@example.com/']) assert.ok(urlError(url), url);
  assert.equal(urlError('https://example.com/path?q=1'), null);
  assert.ok(blockedHost('printer.local'));
  assert.ok(!blockedHost('8.8.8.8'));
  const resolve = async (host) => (host === 'evil.test' ? [{ address: '10.0.0.5' }] : host === 'nowhere.test' ? [] : [{ address: '93.184.215.14' }]);
  assert.equal(await hostAllowed('good.test', resolve), true);
  assert.equal(await hostAllowed('evil.test', resolve), false, 'a public name pointing inside');
  assert.equal(await hostAllowed('nowhere.test', resolve), false);
  assert.equal(await hostAllowed('127.0.0.1', resolve), false);
});

test('billing', () => {
  assert.equal(billedMsOf(0), 1000);
  assert.equal(billedMsOf(1001), 2000);
  assert.equal(overageCents(3_600_000, 3_600), 0);
  assert.equal(overageCents(3_601_000, 3_600), 1);
  assert.equal(overageCents(7_200_000, 3_600), 30);
});

test('browser binding', async () => {
  assert.deepEqual(cleanBindings({ browser: 'BROWSER' })[0], [{ binding: 'BROWSER', type: 'browser', name: 'browser' }]);
  assert.ok(cleanBindings({ browser: 'BROWSER', images: 'BROWSER' })[1]);
  const calls = [];
  const env = makeEnv({}, [{ binding: 'BROWSER', type: 'browser', name: 'browser' }], async (r) => {
    calls.push(r);
    return r.op === 'browser.content' ? { text: '<html>' } : r.op === 'browser.scrape' ? { result: { t: [] } } : { data: 'AQID' };
  });
  assert.deepEqual([...(await env.BROWSER.pdf({ url: 'https://a.test' }))], [1, 2, 3]);
  assert.equal(await env.BROWSER.content({ url: 'https://a.test' }), '<html>');
  assert.deepEqual(await env.BROWSER.scrape({ url: 'https://a.test', selectors: { t: 'h1' } }), { t: [] });
  assert.deepEqual(calls[0], { op: 'browser.pdf', options: { url: 'https://a.test' } });
});

function setup({ plan = 'launch', credit = 0, durationMs = 1500, result = {} } = {}) {
  const ddb = fakeDdb();
  if (credit) ddb.rows.set('credit|credit#u1|credit', { pk: 'credit#u1', sk: 'credit', cents: credit });
  const invoked = [];
  let hold = null;
  const lambda = {
    async send(cmd) {
      invoked.push(JSON.parse(Buffer.from(cmd.input.Payload)));
      if (hold) await hold;
      return { Payload: Buffer.from(JSON.stringify({ ok: true, contentType: 'image/png', data: 'AQID', durationMs, ...result })) };
    },
  };
  const service = createBrowserService({ ddb, lambda, dataTable: 'data', creditTable: 'credit', functionName: 'lyrcloud-browser', planOf: async () => plan, cap: 2 });
  return { ddb, service, invoked, holdWith: (p) => { hold = p; } };
}
const month = new Date().toISOString().slice(0, 7);

test('renders are metered, capped and billed from credit', async () => {
  const { ddb, service, invoked } = setup({ credit: 1 });
  const out = await service.render('u1', 'screenshot', { url: 'https://example.com' });
  assert.equal(out.data, 'AQID');
  assert.equal(out.billedMs, 2000);
  assert.deepEqual(invoked[0], { kind: 'screenshot', options: { url: 'https://example.com/', timeout: 15_000, type: 'png' } });
  assert.equal(ddb.rows.get(`data|brusage#u1|${month}`).ms, 2000);
  assert.equal([...ddb.rows.keys()].filter((k) => k.startsWith('data|brlease|')).length, 0, 'the lease is released');
  await assert.rejects(service.render('u1', 'screenshot', { url: 'http://localhost/' }), (err) => err.status === 400);

  // At the plan's hour: the next render takes a cent of credit; when that runs out, rendering stops.
  ddb.rows.get(`data|brusage#u1|${month}`).ms = 3_600_000;
  await service.render('u1', 'pdf', { html: '<p>x</p>' });
  assert.equal(ddb.rows.get('credit|credit#u1|credit').cents, 0);
  assert.equal(ddb.rows.get(`data|brusage#u1|${month}`).chargedCents, 1);
  ddb.rows.get(`data|brusage#u1|${month}`).ms = 3_720_000;
  await assert.rejects(service.render('u1', 'pdf', { html: '<p>x</p>' }), (err) => err.status === 402);
  assert.equal((await service.overview('u1', 'launch')).usage.renders, 2);
});

test('page failures are billed and reported; leases cap concurrency', async () => {
  const failing = setup({ result: { ok: undefined, error: 'That address couldn’t be found.', durationMs: 300 } });
  await assert.rejects(failing.service.render('u1', 'content', { url: 'https://nope.example' }), (err) => err.status === 422 && /couldn’t be found/.test(err.message));
  assert.equal(failing.ddb.rows.get(`data|brusage#u1|${month}`).ms, 1000);

  const { service, holdWith } = setup({ plan: 'launch' });
  let go;
  holdWith(new Promise((resolve) => { go = resolve; }));
  const first = service.render('u1', 'screenshot', { url: 'https://example.com' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await assert.rejects(service.render('u1', 'screenshot', { url: 'https://example.com' }), (err) => err.status === 429 && /1 render at a time/.test(err.message));
  const other = service.render('u2', 'screenshot', { url: 'https://example.com' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await assert.rejects(service.render('u3', 'screenshot', { url: 'https://example.com' }), (err) => err.status === 429 && /busy/.test(err.message));
  go();
  await Promise.all([first, other]);
  await service.render('u3', 'screenshot', { url: 'https://example.com' });
});

test('routes', async () => {
  const { service } = setup();
  const json = (statusCode, body) => ({ statusCode, body });
  const error = (statusCode, message) => ({ statusCode, body: { error: message } });
  const parseJson = (e) => JSON.parse(e.body);
  const who = { userId: 'u1', plan: 'scale' };
  const shot = await service.routes({ body: '{"url":"https://example.com"}' }, 'POST', '/browser/screenshot', who, { json, error, parseJson });
  assert.equal(shot.body.contentType, 'image/png');
  const usage = await service.routes({}, 'GET', '/browser', who, { json, error, parseJson });
  assert.equal(usage.body.usage.limits.seconds, 72_000);
  assert.equal((await service.routes({ body: '{}' }, 'POST', '/browser/video', who, { json, error, parseJson })).statusCode, 404);
});

// A real Chrome (needs the @sparticuz/chromium binary for Linux x64): BROWSER_E2E=1 node --test …
test('real render', { skip: !process.env.BROWSER_E2E }, async (t) => {
  t.after(closeBrowser);
  const shot = await render('screenshot', { html: '<h1 style="color:red">Hi</h1><img src="http://127.0.0.1:9001/x">', viewport: { width: 300, height: 200 } });
  assert.equal(shot.ok, true, shot.error);
  assert.equal(Buffer.from(shot.data, 'base64').subarray(1, 4).toString(), 'PNG');
  const pdf = await render('pdf', { html: '<p>Invoice</p>' });
  assert.equal(Buffer.from(pdf.data, 'base64').subarray(0, 4).toString(), '%PDF');
  const scraped = await render('scrape', { html: '<h1>A</h1><a href="https://x.test/">link</a>', selectors: { h: 'h1', links: 'a' } });
  assert.deepEqual(scraped.result, { h: [{ text: 'A' }], links: [{ text: 'link', href: 'https://x.test/' }] });
  const blocked = await render('content', { html: '<script>fetch("http://127.0.0.1:9001/").then(()=>document.title="leak").catch(()=>document.title="blocked")</script>', waitUntil: 'networkidle0' });
  assert.match(blocked.text, /<title>blocked<\/title>|blocked/);
});
