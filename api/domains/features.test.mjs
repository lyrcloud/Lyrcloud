// Site features without AWS: the edge rules (validation, KeyValueStore entries and the CloudFront Function
// itself), DNSSEC's steps, email forwarding's rewriting, traffic statistics and the record import.
import assert from 'node:assert/strict';
import nodeCrypto, { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cleanProtect, cleanRouting, DEFAULT_PROTECT, edgeEntry, redirectEntry, routingEntry, tenantCustomizations } from './edge.mjs';
import { buildEdge } from '../../scripts/lib/build-edge.mjs';
import { createDnssec, parseDs } from './dnssec.mjs';
import { cleanRoutes, forwardable } from './mail.mjs';
import { statsQueries, summarize } from './stats.mjs';
import { securityQueries, summarizeSecurity } from './security.mjs';
import { currentRecords, importChange, resolver } from './sites.mjs';

// The CloudFront Function, run as CloudFront would: `cf.kvs().get` answers from `store` or throws.
// The function as deployed: Lyr Shield put in by scripts/lib/build-edge.mjs.
function edgeFunction(file, store, router = false, origins = []) {
  const source = buildEdge(`infra/cloudfront/${file}`, file === 'site-edge.js' ? { router } : {})
    .replace(/^import cf from 'cloudfront';$/m, '').replace(/^import crypto from 'crypto';$/m, '');
  const cf = { kvs: () => ({ get: async (key) => { if (!(key in store)) throw new Error('KeyNotFound'); return store[key]; } }), updateRequestOrigin: (o) => origins.push(o), selectRequestOriginById: (id) => origins.push({ id }) };
  return new Function('cf', 'crypto', `${source}\nreturn handler;`)(cf, nodeCrypto);
}
const request = (host, uri = '/', { ip = '203.0.113.7', ua = 'Mozilla/5.0', qs = {}, cookies = {} } = {}) => ({
  viewer: { ip },
  request: { uri, querystring: qs, headers: { host: { value: host }, 'user-agent': { value: ua } }, cookies },
});

test('security settings are validated and fit CloudFront’s 1 KB values', () => {
  const ok = cleanProtect({ firewall: 'on', ips: { block: ['198.51.100.0/24', '2001:DB8::/32'] }, bots: 'block', headers: true, canonical: 'www',
    countries: { mode: 'block', list: ['cn', 'RU'] }, redirects: [{ from: '/old', to: '/new' }, { from: '/blog/*', to: 'https://blog.example.com/*', status: 302 }] }, 'example.com');
  assert.deepEqual(ok.ips.block, ['198.51.100.0/24', '2001:db8::/32']);
  assert.deepEqual(ok.countries, { mode: 'block', list: ['CN', 'RU'] });
  assert.deepEqual(ok.redirects[0], { from: '/old', to: 'https://example.com/new', status: 301 });
  assert.throws(() => cleanProtect({ ips: { block: ['999.1.1.1'] } }, 'example.com'), /isn’t an IP/);
  assert.throws(() => cleanProtect({ countries: { mode: 'block', list: ['Bangladesh'] } }, 'example.com'), /two-letter/);
  assert.throws(() => cleanProtect({ redirects: [{ from: 'old', to: '/x' }] }, 'example.com'), /start with \//);
  assert.throws(() => cleanProtect({ redirects: [{ from: '/a*b', to: '/x' }] }, 'example.com'), /may only end/);
  assert.throws(() => cleanProtect({ redirects: [{ from: '/same', to: '/same' }] }, 'example.com'), /same page/);
  assert.throws(() => cleanProtect({ redirects: [{ from: '/x', to: 'javascript:alert(1)' }] }, 'example.com'), /https/);
  const many = Array.from({ length: 80 }, (_, i) => `10.${i}.0.0/16`);
  assert.throws(() => cleanProtect({ ips: { block: many } }, 'example.com'), /too long/);

  assert.equal(edgeEntry(DEFAULT_PROTECT, 'example.com'), null, 'nothing to do at the edge');
  assert.deepEqual(JSON.parse(edgeEntry(ok, 'example.com')), { d: 'example.com', ib: ['198.51.100.0/24', '2001:db8::/32'], b: 1, f: 1, h: 1, c: 'www', r: 1 });
  assert.deepEqual(JSON.parse(redirectEntry(ok))[1], ['/blog/*', 'https://blog.example.com/*', 302, 1]);
  assert.deepEqual(tenantCustomizations(ok, 'arn:cert', 'arn:waf'), {
    Certificate: { Arn: 'arn:cert' }, WebAcl: { Action: 'override', Arn: 'arn:waf' }, GeoRestrictions: { RestrictionType: 'blacklist', Locations: ['CN', 'RU'] },
  });
  assert.deepEqual(tenantCustomizations(DEFAULT_PROTECT, 'arn:cert', 'arn:waf'), { Certificate: { Arn: 'arn:cert' } });
});

test('Lyr Shield runs for sites that switch the firewall on, and on lyrcloud.com', async () => {
  const on = edgeEntry(cleanProtect({ firewall: 'on' }, 'shop.example'), 'shop.example');
  const off = edgeEntry(cleanProtect({ bots: 'block' }, 'quiet.example'), 'quiet.example');
  const store = { 'shop.example': on, 'quiet.example': off, 's#192.0': '*' };
  const handler = edgeFunction('site-edge.js', store);
  const attack = { qs: { q: { value: "1' UNION SELECT password FROM users--" } } };
  const blocked = await handler(request('shop.example', '/search', attack));
  assert.equal(blocked.statusCode, 403);
  assert.match(blocked.body.data, /sql injection/);
  assert.equal((await handler(request('shop.example', '/', { ip: '192.0.2.10' }))).statusCode, 403, 'listed IP');
  assert.equal((await handler(request('shop.example', '/search', { qs: { q: { value: 'rock and roll' } } }))).uri, '/search');
  assert.equal((await handler(request('quiet.example', '/search', attack))).uri, '/search', 'firewall off: no Shield');
  assert.equal((await handler(request('other.example', '/.env'))).uri, '/.env', 'a host without rules passes straight through');

  const site = edgeFunction('url-rewrite.js', store);
  assert.equal((await site(request('www.lyrcloud.com', '/.env'))).statusCode, 403);
  assert.equal((await site(request('www.lyrcloud.com', '/', { ip: '192.0.2.10' }))).statusCode, 403);
  assert.equal((await site(request('www.lyrcloud.com', '/pricing'))).uri, '/pricing/index.html');
  const apex = await site(request('lyrcloud.com', '/x', { qs: { a: { value: '1' } } }));
  assert.deepEqual([apex.statusCode, apex.headers.location.value], [301, 'https://www.lyrcloud.com/x?a=1']);
  const noStore = new Function('cf', `${buildEdge('infra/cloudfront/url-rewrite.js').replace(/^import cf from 'cloudfront';$/m, '')}\nreturn handler;`)({ kvs: () => { throw new Error('no store'); } });
  assert.equal((await noStore(request('www.lyrcloud.com', '/.git/config'))).statusCode, 403, 'signatures work without a store');
  assert.equal((await noStore(request('www.lyrcloud.com', '/docs/'))).uri, '/docs/index.html');
});

test('the edge function blocks, redirects and passes through by the site’s rules', async () => {
  const protect = cleanProtect({ ips: { block: ['198.51.100.0/24', '2001:db8::/32'] }, bots: 'block', canonical: 'www',
    redirects: [{ from: '/old', to: '/new' }, { from: '/blog/*', to: 'https://blog.example.com/*', status: 302 }] }, 'example.com');
  const store = { 'example.com': edgeEntry(protect, 'example.com'), 'www.example.com': edgeEntry(protect, 'example.com'), 'www.example.com#r': redirectEntry(protect) };
  const handler = edgeFunction('site-edge.js', store);

  const plain = await handler(request('other.com'));
  assert.equal(plain.uri, '/', 'a host without rules passes straight through');
  assert.equal((await handler(request('www.example.com', '/', { ip: '198.51.100.9' }))).statusCode, 403);
  assert.equal((await handler(request('www.example.com', '/', { ip: '2001:db8:1::5' }))).statusCode, 403);
  assert.equal((await handler(request('www.example.com', '/', { ip: '2001:db9::5' }))).uri, '/');
  assert.equal((await handler(request('www.example.com', '/', { ua: 'curl/8.4.0' }))).statusCode, 403);
  assert.equal((await handler(request('www.example.com', '/', { ua: '' }))).statusCode, 403);

  const canonical = await handler(request('example.com', '/shop', { qs: { a: { value: '1' } } }));
  assert.deepEqual([canonical.statusCode, canonical.headers.location.value], [301, 'https://www.example.com/shop?a=1']);
  const old = await handler(request('www.example.com', '/old'));
  assert.deepEqual([old.statusCode, old.headers.location.value], [301, 'https://example.com/new']);
  const blog = await handler(request('www.example.com', '/blog/2026/hello', { qs: { ref: { value: 'x' } } }));
  assert.deepEqual([blog.statusCode, blog.headers.location.value], [302, 'https://blog.example.com/2026/hello?ref=x']);
  assert.equal((await handler(request('www.example.com', '/other'))).uri, '/other');

  const allowOnly = { 'example.com': edgeEntry(cleanProtect({ ips: { allow: ['203.0.113.0/24'] } }, 'example.com'), 'example.com') };
  const gate = edgeFunction('site-edge.js', allowOnly);
  assert.equal((await gate(request('example.com', '/', { ip: '203.0.113.200' }))).uri, '/');
  assert.equal((await gate(request('example.com', '/', { ip: '192.0.2.1' }))).statusCode, 403);

  const router = edgeFunction('site-edge.js', {}, true);
  const copied = await router(request('fn.example.com'));
  assert.deepEqual([copied.headers['x-lyr-host'].value, copied.headers['x-lyr-viewer-ip'].value], ['fn.example.com', '203.0.113.7']);
});

test('secure headers are added only where switched on, never over the site’s own', async () => {
  const handler = edgeFunction('site-headers.js', { 'example.com': JSON.stringify({ d: 'example.com', h: 1 }) });
  const event = (host, headers = {}) => ({ request: { headers: { host: { value: host } } }, response: { headers } });
  const on = await handler(event('example.com', { 'x-frame-options': { value: 'DENY' } }));
  assert.equal(on.headers['strict-transport-security'].value, 'max-age=31536000; includeSubDomains');
  assert.equal(on.headers['x-frame-options'].value, 'DENY');
  assert.equal((await handler(event('other.com'))).headers['strict-transport-security'], undefined);
});

test('DNSSEC signs first, publishes the DS record second, and unpublishes before it stops signing', async () => {
  const calls = [];
  let serving = 'NOT_SIGNING';
  const route53 = { send: async (command) => {
    calls.push(command.constructor.name);
    if (command.constructor.name === 'GetDNSSECCommand') {
      return { Status: { ServeSignature: serving }, KeySigningKeys: [{ Name: 'lyrcloud', Status: 'ACTIVE', DSRecord: '12345 13 2 abcdef0123' }] };
    }
    return {};
  } };
  let site = { domain: 'example.com', zoneId: 'Z1', status: 'active', source: 'registered' };
  const save = async (s, set, remove = []) => { const next = { ...s, ...set }; for (const f of remove) delete next[f]; site = next; return next; };
  const registry = { published: null, removed: false, signed: false };
  let publicDs = [];
  const dnssec = createDnssec({
    route53, kmsKeyArn: 'arn:kms', save,
    registrar: () => ({ publish: async (ds) => { registry.published = ds; }, remove: async () => { registry.removed = true; }, signed: async () => registry.signed }),
    lookupDs: async () => publicDs,
  });
  site = await dnssec.enable(site);
  assert.equal(site.dnssec.status, 'signing');
  assert.equal(registry.published, null, 'no DS record before Route 53 signs');
  serving = 'SIGNING';
  site = await dnssec.advance(site);
  assert.equal(site.dnssec.status, 'publishing');
  assert.deepEqual(registry.published, { keyTag: 12345, algorithm: 13, digestType: 2, digest: 'ABCDEF0123' });
  registry.signed = true;
  site = await dnssec.advance(site);
  assert.equal(site.dnssec.status, 'on');

  publicDs = [parseDs('12345 13 2 abcdef0123')];
  site = await dnssec.disable(site);
  assert.deepEqual([site.dnssec.status, registry.removed], ['unpublishing', true]);
  site = await dnssec.advance(site);
  assert.equal(site.dnssec.status, 'unpublishing', 'still public: keep signing');
  publicDs = [];
  site = await dnssec.advance(site);
  assert.ok(site.dnssec.dsGoneAt, 'gone: start the cache wait');
  assert.ok(!calls.includes('DisableHostedZoneDNSSECCommand'));
  site.dnssec.dsGoneAt = new Date(Date.now() - 27 * 3600_000).toISOString();
  site = await dnssec.advance(site);
  assert.equal(site.dnssec, undefined);
  assert.deepEqual(calls.slice(-3), ['DisableHostedZoneDNSSECCommand', 'DeactivateKeySigningKeyCommand', 'DeleteKeySigningKeyCommand']);

  const external = { domain: 'outside.com', zoneId: 'Z2', status: 'active', source: 'external' };
  site = external;
  const other = createDnssec({ route53, kmsKeyArn: 'arn:kms', save, registrar: () => null, lookupDs: async () => [] });
  site = await other.advance(await other.enable(site));
  assert.equal(site.dnssec.status, 'waiting-ds', 'the owner adds the DS record at their registrar');
  assert.match(site.dnssec.message, /Add this DS record/);
});

test('forwarded mail is sent as the domain with the sender as Reply-To, and never loops', () => {
  const raw = 'Return-Path: <a@x.com>\r\nDKIM-Signature: v=1; d=x.com;\r\n b=abc\r\nFrom: "Ann Lee" <ann@x.com>\r\nTo: hello@example.com\r\nSubject: Hi\r\n\r\nBody line\r\n';
  const out = forwardable(Buffer.from(raw), 'example.com').toString('latin1');
  assert.match(out, /^From: "Ann Lee via example.com" <forwarding@example.com>\r\nReply-To: "Ann Lee" <ann@x.com>\r\nX-Lyrcloud-Forwarded: example.com\r\n/);
  assert.doesNotMatch(out, /DKIM-Signature|Return-Path| b=abc/);
  assert.match(out, /Subject: Hi\r\n\r\nBody line/);
  assert.equal(forwardable(Buffer.from(out), 'example.com'), null);
  assert.deepEqual(cleanRoutes([{ local: 'Hello', to: 'Me@Gmail.com' }, { local: '*', to: 'me@gmail.com' }], ['me@gmail.com']),
    [{ local: 'hello', to: 'me@gmail.com' }, { local: '*', to: 'me@gmail.com' }]);
  assert.throws(() => cleanRoutes([{ local: 'hi', to: 'other@gmail.com' }], ['me@gmail.com']), /Confirm other@gmail.com/);
  assert.throws(() => cleanRoutes([{ local: 'bad name', to: 'me@gmail.com' }], ['me@gmail.com']), /valid address/);
});

test('traffic statistics query one site’s hosts and add up the answers', () => {
  const queries = statsQueries(['example.com', 'www.example.com'], 7);
  assert.match(queries.series, /^filter `x-host-header` in \["example.com", "www.example.com"\] \| stats count\(\*\) as requests, sum\(`sc-bytes`\) as bytes by bin\(1d\)/);
  assert.match(statsQueries(['a.com'], 1).series, /bin\(1h\)/);
  const cell = (field, value) => ({ field, value });
  const stats = summarize({
    series: [[cell('at', '2026-11-27'), cell('requests', '10'), cell('bytes', '1000')], [cell('at', '2026-11-28'), cell('requests', '5'), cell('bytes', '500')]],
    status: [[cell('status', '200'), cell('n', '12')], [cell('status', '404'), cell('n', '3')]],
    cache: [[cell('result', 'Hit'), cell('n', '9')], [cell('result', 'Miss'), cell('n', '6')]],
    paths: [[cell('path', '/'), cell('n', '8')]],
    countries: [[cell('country', 'US'), cell('n', '15')]],
  });
  assert.deepEqual([stats.requests, stats.bytes, stats.cacheHitRate], [15, 1500, 0.6]);
  assert.deepEqual(stats.status, { '2xx': 12, '3xx': 0, '4xx': 3, '5xx': 0 });
  assert.deepEqual(stats.paths, [{ path: '/', requests: 8 }]);
});

test('security events query one site’s refusals and add up the answers', () => {
  const queries = securityQueries(['example.com', 'www.example.com'], 7);
  assert.match(queries.series, /parse @message .*\| filter host in \["example.com", "www.example.com"\] \| stats count\(\*\) as n by bin\(1d\)/);
  assert.match(securityQueries(['a.com'], 1).series, /bin\(1h\)/);
  // The Logs Insights pattern, run as a JS regex on the lines the edge function writes.
  const pattern = new RegExp(queries.series.match(/parse @message \/(.+?)\/ \|/)[1]);
  const line = 'a1b2rule== shield sql injection www.example.com 203.0.113.9';
  assert.deepEqual({ ...line.match(pattern).groups }, { kind: 'shield', why: 'sql injection', host: 'www.example.com', ip: '203.0.113.9' });
  assert.equal('xyz rule IP blocked example.com 2001:db8::1'.match(pattern).groups.why, 'IP blocked');
  const cell = (field, value) => ({ field, value });
  const security = summarizeSecurity({
    series: [[cell('at', '2026-12-05'), cell('n', '7')], [cell('at', '2026-12-06'), cell('n', '3')]],
    reasons: [[cell('kind', 'shield'), cell('why', 'scanner'), cell('n', '6')], [cell('kind', 'rule'), cell('why', 'IP blocked'), cell('n', '4')]],
    ips: [[cell('ip', '203.0.113.9'), cell('n', '6')]],
    recent: [[cell('@timestamp', '2026-12-06 10:00:00.000'), cell('@ptr', 'x'), cell('kind', 'shield'), cell('why', 'scanner'), cell('host', 'example.com'), cell('ip', '203.0.113.9')]],
  });
  assert.deepEqual([security.blocked, security.byShield, security.byRules], [10, 6, 4]);
  assert.deepEqual(security.reasons[1], { source: 'Your rules', reason: 'IP blocked', blocked: 4 });
  assert.deepEqual(security.recent[0], { at: '2026-12-06 10:00:00.000', source: 'Lyr Shield', reason: 'scanner', host: 'example.com', ip: '203.0.113.9' });
});

test('the edge function logs every refusal for the owner’s security events', async () => {
  const protect = cleanProtect({ ips: { block: ['198.51.100.0/24'] }, bots: 'block', firewall: 'on' }, 'example.com');
  const handler = edgeFunction('site-edge.js', { 'example.com': edgeEntry(protect, 'example.com') });
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  try {
    await handler(request('example.com', '/', { ip: '198.51.100.9' }));
    await handler(request('example.com', '/', { ua: 'curl/8.4.0' }));
    await handler(request('example.com', '/.env'));
    await handler(request('example.com', '/'));
  } finally {
    console.log = log;
  }
  assert.deepEqual(lines, ['rule IP blocked example.com 198.51.100.9', 'rule automated client example.com 203.0.113.7', lines[2]]);
  assert.match(lines[2], /^shield .+ example\.com 203\.0\.113\.7$/);
});

test('Under Attack mode: a browser solves the puzzle once, gets a day-long pass, and forgeries fail', async () => {
  const protect = cleanProtect({ attack: 'on' }, 'example.com');
  assert.deepEqual(JSON.parse(edgeEntry(protect, 'example.com')), { d: 'example.com', u: 1 });
  const store = { 'example.com': edgeEntry(protect, 'example.com'), __uam: 'k'.repeat(64) };
  const handler = edgeFunction('site-edge.js', store);
  const page = await handler(request('example.com', '/shop'));
  assert.equal(page.statusCode, 503);
  const t = page.body.data.match(/const t="([^"]+)"/)[1];
  assert.match(t, /^\d+\.[0-9a-f]{32}$/);
  let a = 0;
  while (!createHash('sha256').update(`${t}:${a}`).digest('hex').startsWith('0000')) a++;
  const wrong = await handler(request('example.com', '/__lyr/check', { qs: { t: { value: t }, a: { value: String(a + 1) } } }));
  assert.equal(wrong.statusCode, 503, 'a wrong answer gets the puzzle again');
  const forged = await handler(request('example.com', '/__lyr/check', { qs: { t: { value: t.replace(/.$/, (c) => (c === '0' ? '1' : '0')) }, a: { value: String(a) } } }));
  assert.equal(forged.statusCode, 503, 'a forged puzzle earns nothing');
  const pass = await handler(request('example.com', '/__lyr/check', { qs: { t: { value: t }, a: { value: String(a) } } }));
  assert.equal(pass.statusCode, 204);
  const cookie = pass.cookies.__lyr_ok.value;
  assert.match(pass.cookies.__lyr_ok.attributes, /HttpOnly/);
  assert.equal((await handler(request('example.com', '/shop', { cookies: { __lyr_ok: { value: cookie } } }))).uri, '/shop');
  assert.equal((await handler(request('example.com', '/', { cookies: { __lyr_ok: { value: cookie.replace(/^\d+/, (n) => String(Number(n) + 999999)) } } }))).statusCode, 503, 'a stretched expiry fails');
  const other = edgeFunction('site-edge.js', { ...store, 'other.example': JSON.stringify({ d: 'other.example', u: 1 }) });
  assert.equal((await other(request('other.example', '/', { cookies: { __lyr_ok: { value: cookie } } }))).statusCode, 503, 'a pass is for one host');
  const noKey = edgeFunction('site-edge.js', { 'example.com': store['example.com'] });
  assert.equal((await noKey(request('example.com', '/'))).uri, '/', 'without a key the site stays open');
  assert.equal(cleanProtect({}, 'example.com').attack, 'off');
  assert.throws(() => cleanProtect({ attack: 'maybe' }, 'example.com'), /Under Attack mode/);
});

test('the record import keeps wildcards, SES DKIM records and a flattened CloudFront apex', async () => {
  const zone = {
    'example.com': { A: ['18.0.0.1', '18.0.0.2'], MX: [{ priority: 10, exchange: 'inbound-smtp.us-east-1.amazonaws.com' }], TXT: [['v=spf1 -all']] },
    'www.example.com': { CNAME: ['d123.cloudfront.net'] },
    'd123.cloudfront.net': { A: ['18.0.0.2', '18.0.0.3'] },
    'selector1._domainkey.example.com': { TXT: [['v=DKIM1; p=']] },
    'lyr-probe-7c3f2a._domainkey.example.com': { TXT: [['v=DKIM1; p=']] },
    'tok1._domainkey.example.com': { CNAME: ['tok1.dkim.amazonses.com'] },
  };
  const answer = (type) => async (host) => {
    const values = zone[host]?.[type];
    if (!values) throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' });
    return values;
  };
  resolver.current = { resolve4: answer('A'), resolve6: answer('AAAA'), resolveMx: answer('MX'), resolveTxt: answer('TXT'), resolveCname: answer('CNAME'), resolveCaa: answer('CAA') };
  try {
    const records = await currentRecords('example.com', { extraLabels: ['tok1._domainkey'] });
    const show = records.map((r) => `${r.type} ${r.name} ${r.alias ? `alias ${r.alias}` : r.values.join(',')}`).sort();
    assert.deepEqual(show, [
      'A @ alias d123.cloudfront.net',
      'AAAA @ alias d123.cloudfront.net',
      'CNAME tok1._domainkey tok1.dkim.amazonses.com',
      'CNAME www d123.cloudfront.net',
      'MX @ 10 inbound-smtp.us-east-1.amazonaws.com',
      'TXT *._domainkey v=DKIM1; p=',
      'TXT @ v=spf1 -all',
    ]);
    const alias = importChange(records.find((r) => r.alias && r.type === 'A'), 'example.com');
    assert.deepEqual(alias.ResourceRecordSet.AliasTarget, { HostedZoneId: 'Z2FDTNDATAQYW2', DNSName: 'd123.cloudfront.net', EvaluateTargetHealth: false });
    assert.equal(importChange(records.find((r) => r.name === '*._domainkey'), 'example.com').ResourceRecordSet.Name, '*._domainkey.example.com');
  } finally {
    resolver.current = null;
  }
});

test('path routing sends chosen paths to another origin, signs S3, and serves a single-page app', async () => {
  const routing = cleanRouting({ routes: [{ path: '/products*', origin: 'https://abc.execute-api.us-east-1.amazonaws.com/' }, { path: '/locale', origin: 'abc.execute-api.us-east-1.amazonaws.com' }], spa: true }, 'shop.example');
  assert.deepEqual(routing.routes[0], { path: '/products*', origin: 'abc.execute-api.us-east-1.amazonaws.com' });
  assert.throws(() => cleanRouting({ routes: [{ path: '/a*b', origin: 'x.example' }] }, 'shop.example'), /may only end/);
  assert.throws(() => cleanRouting({ routes: [{ path: '/api/*', origin: 'www.shop.example' }] }, 'shop.example'), /points back/);
  assert.throws(() => cleanRouting({ routes: [{ path: '/a', origin: 'x.example' }, { path: '/a', origin: 'y.example' }] }, 'shop.example'), /twice/);
  assert.throws(() => cleanRouting({ routes: [{ path: '/files/*', origin: 'b.s3.us-east-1.amazonaws.com' }] }, 'shop.example'), /main origin/);
  assert.throws(() => cleanRouting({ routes: Array.from({ length: 41 }, (_, i) => ({ path: `/p${i}`, origin: 'x.example' })) }, 'shop.example'), /up to 40/);

  const bucket = 'shop-site.s3.us-east-1.amazonaws.com';
  const withSecret = { ...routing, secret: 'lyr-secret' };
  const main = edgeEntry(DEFAULT_PROTECT, 'shop.example', false, withSecret, bucket);
  assert.deepEqual(JSON.parse(main), { d: 'shop.example', o: 1, s: 1, m: bucket });
  const paths = routingEntry(withSecret, bucket);
  assert.deepEqual(JSON.parse(paths), { O: ['abc.execute-api.us-east-1.amazonaws.com'], o: [['/products*', 0], ['/locale', 0]], k: 'lyr-secret' });
  assert.equal(routingEntry({ routes: [], spa: true }, 'app.example.net'), null, 'nothing to route');
  assert.equal(JSON.parse(routingEntry(withSecret, 'app.example.net')).k, undefined, 'the secret only goes with S3');

  const origins = [];
  const handler = edgeFunction('site-edge.js', { 'shop.example': main, 'shop.example#o': paths }, false, origins);
  const api = await handler(request('shop.example', '/products/42'));
  assert.equal(api.uri, '/products/42');
  assert.deepEqual(origins.pop(), { domainName: 'abc.execute-api.us-east-1.amazonaws.com' });
  assert.equal(api.headers.referer, undefined, 'no secret to the API');
  const page = await handler(request('shop.example', '/account/orders'));
  assert.equal(page.uri, '/index.html');
  assert.deepEqual(origins.pop(), { id: 'bucket' });
  assert.equal(page.headers.referer.value, 'lyr-secret');
  assert.equal(page.headers['x-lyr-host'].value, 'shop.example');
  assert.equal((await handler(request('shop.example', '/assets/app.js'))).uri, '/assets/app.js', 'files are served as they are');
  assert.equal((await handler(request('shop.example', '/locale/x'))).uri, '/index.html', 'exact routes match only themselves');
});
