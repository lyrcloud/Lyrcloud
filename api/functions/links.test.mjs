import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { clickOf, cleanLink, deviceOf, domainError, nsOf, objectKey, overageCents, randomSlug, referrerOf, summarize, tally, targetError } from './links.mjs';
import { createLinkService } from './link-service.mjs';
import { fakeDdb, fakeS3 } from './test-fakes.mjs';

// The CloudFront Function, run in Node.
const edge = new Function(`${readFileSync(new URL('./links-edge.js', import.meta.url), 'utf8')}\nreturn handler;`)();
const request = (host, uri, querystring = {}) => ({ context: { eventType: 'viewer-request' }, request: { uri, headers: { host: { value: host } }, querystring } });
const response = (uri, querystring, statusCode, location) => ({
  context: { eventType: 'viewer-response' }, request: { uri, headers: {}, querystring },
  response: { statusCode, statusDescription: '', headers: location ? { location: { value: location } } : {} },
});

test('edge: hosts map to folders, 301s become uncached 302s with the query string', () => {
  assert.equal(edge(request('d123.cloudfront.net', '/abc')).uri, '/s/abc');
  assert.equal(edge(request('go.lyrcloud.com', '/Sale-2026')).uri, '/s/Sale-2026');
  assert.equal(edge(request('Go.Brand.com', '/x')).uri, '/d/go.brand.com/x');
  assert.equal(edge(request('go.brand.com', '/')).uri, '/d/go.brand.com/');
  assert.equal(edge(request('go.brand.com', '/../etc')).uri, '/404.html', 'anything that isn’t a slug is a 404');
  assert.equal(edge(request('go.brand.com', '/a/b')).uri, '/404.html');

  const out = edge(response('/s/abc', { utm_source: { value: 'tw' }, tag: { value: 'a', multiValue: [{ value: 'a' }, { value: 'b c' }] } }, 301, 'https://shop.example.com/sale?ref=1'));
  assert.equal(out.statusCode, 302);
  assert.equal(out.headers.location.value, 'https://shop.example.com/sale?ref=1&utm_source=tw&tag=a&tag=b%20c');
  assert.equal(out.headers['cache-control'].value, 'private, max-age=0');
  assert.equal(edge(response('/s/abc', {}, 301, 'https://x.com/')).headers.location.value, 'https://x.com/');
    assert.equal(edge(response('/s/abc', {}, 200)).statusCode, 200);
});

test('rules: targets, slugs, domains and billing', () => {
  assert.equal(targetError('https://shop.example.com/sale'), null);
  assert.match(targetError('javascript:alert(1)'), /https/);
  assert.match(targetError('http://192.168.1.1/'), /public/);
  assert.match(targetError('https://bit.ly/abc'), /link shortener/);
  assert.match(targetError('https://go.lyrcloud.com/x'), /another short link/);
  assert.match(targetError('https://go.brand.com/x', ['go.brand.com']), /another short link/);
  assert.throws(() => cleanLink({ target: 'https://x.com', slug: 'has space' }), /slug/);
  assert.equal(cleanLink({ target: 'https://x.com', slug: 'Sale-2026' }).slug, 'Sale-2026');
  assert.match(randomSlug(), /^[A-Za-z0-9]{6}$/);
  assert.equal(new Set(Array.from({ length: 200 }, () => randomSlug())).size, 200);
  assert.equal(nsOf('d1.cloudfront.net'), '@');
  assert.equal(objectKey('@', 'abc'), 's/abc');
  assert.equal(objectKey('go.brand.com', 'abc'), 'd/go.brand.com/abc');
  assert.equal(domainError('go.brand.com'), null);
  assert.ok(domainError('lyrcloud.com'));
  assert.ok(domainError('go.lyrcloud.com'));
  assert.ok(domainError('not a domain'));
  assert.equal(overageCents(100_000, 100_000), 0);
  assert.equal(overageCents(100_001, 100_000), 1);
  assert.equal(overageCents(1_100_000, 100_000), 100);
  assert.equal(deviceOf('Mozilla/5.0%20(iPhone;%20CPU%20iPhone%20OS%2017_0)'), 'mobile');
  assert.equal(deviceOf('curl/8.0'), 'bot');
  assert.equal(deviceOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'desktop');
  assert.equal(referrerOf('https://www.twitter.com/x'), 'twitter.com');
  assert.equal(referrerOf('-'), 'direct');
});

const log = (host, uri, extra = {}) => ({ date: '2026-12-06', time: '12:00:00', 'x-host-header': host, 'cs-uri-stem': uri, 'sc-status': '302', 'cs(Referer)': '-', 'cs(User-Agent)': 'Mozilla/5.0 (iPhone)', 'c-country': 'US', ...extra });

test('click logs: redirects counted per link and day, everything else ignored', () => {
  assert.equal(clickOf(log('d1.cloudfront.net', '/abc', { 'cs-method': 'HEAD' })), null);
  assert.equal(clickOf(log('d1.cloudfront.net', '/abc', { 'cs(User-Agent)': 'Mozilla%2' })).device, 'desktop');
  assert.deepEqual(clickOf(log('d1.cloudfront.net', '/abc')), { ns: '@', slug: 'abc', day: '2026-12-06', country: 'US', device: 'mobile', referrer: 'direct' });
  assert.equal(clickOf(log('go.brand.com', '/d/go.brand.com/x')).slug, 'x', 'a rewritten stem works too');
  assert.equal(clickOf(log('go.brand.com', '/x', { 'sc-status': '404' })), null);
  assert.equal(clickOf(log('go.brand.com', '/', {})), null);
  const counts = tally([log('d1.cloudfront.net', '/abc'), log('d1.cloudfront.net', '/abc', { 'c-country': 'DE', 'cs(Referer)': 'https://news.ycombinator.com/' }), log('go.brand.com', '/abc')]);
  assert.equal(counts.get('@|abc').clicks, 2);
  assert.deepEqual(counts.get('@|abc').days.get('2026-12-06').counts, { 'c:US': 1, 'd:mobile': 2, 'r:direct': 1, 'c:DE': 1, 'r:news.ycombinator.com': 1 });
  assert.equal(counts.get('go.brand.com|abc').clicks, 1);
  const today = new Date().toISOString().slice(0, 10);
  const s = summarize([{ sk: today, clicks: 5, 'c:US': 3, 'c:DE': 2, 'd:mobile': 5, 'r:direct': 5 }], 7);
  assert.equal(s.clicks, 5);
  assert.equal(s.byDay.length, 7);
  assert.deepEqual(s.countries[0], { name: 'US', clicks: 3 });
});

function setup(plan = 'launch', credit = 0) {
  const ddb = fakeDdb();
  if (credit) ddb.rows.set('credit|credit#u1|credit', { pk: 'credit#u1', sk: 'credit', cents: credit });
  const s3 = fakeS3();
  let certStatus = 'PENDING_VALIDATION';
  let tenant = null;
  const acm = { send: async (cmd) => {
    const kind = cmd.constructor.name;
    if (kind === 'RequestCertificateCommand') return { CertificateArn: 'arn:cert' };
    if (kind === 'DescribeCertificateCommand') return { Certificate: { Status: certStatus, DomainValidationOptions: [{ ResourceRecord: { Name: '_abc.go.brand.com.', Value: '_xyz.acm-validations.aws.' } }] } };
    if (kind === 'DeleteCertificateCommand') return {};
    throw new Error(kind);
  } };
  const cloudfront = { send: async (cmd) => {
    const kind = cmd.constructor.name;
    if (kind === 'ListConnectionGroupsCommand') return { ConnectionGroups: [{ Id: 'cg', IsDefault: true }] };
    if (kind === 'GetConnectionGroupCommand') return { ConnectionGroup: { RoutingEndpoint: 'd9.cloudfront.net' } };
    if (kind === 'CreateDistributionTenantCommand') return (tenant = { Id: 'tenant1', Status: 'InProgress', Enabled: true, DistributionId: 'dist', Domains: cmd.input.Domains, Customizations: cmd.input.Customizations }), { DistributionTenant: tenant };
    if (kind === 'GetDistributionTenantCommand') return { DistributionTenant: tenant, ETag: 'e' };
    if (kind === 'UpdateDistributionTenantCommand') return (tenant.Enabled = cmd.input.Enabled), {};
    if (kind === 'DeleteDistributionTenantCommand') return (tenant = null), {};
    throw new Error(kind);
  } };
  const service = createLinkService({ ddb, s3, acm, cloudfront, dataTable: 'data', creditTable: 'credit', bucket: 'links', logsBucket: 'logs', sharedUrl: 'https://d1.cloudfront.net', tenantDistribution: 'dist', planOf: async () => plan });
  return { ddb, s3, service, issue: () => (certStatus = 'ISSUED'), deploy: () => (tenant.Status = 'Deployed') };
}

test('links: create, slugs, edit, delete and plan limits', async () => {
  const { s3, service } = setup();
  const link = await service.createLink('u1', 'launch', { target: 'https://shop.example.com/sale', title: 'Sale' });
  assert.match(link.url, /^https:\/\/d1\.cloudfront\.net\/[A-Za-z0-9]{6}$/);
  assert.equal(s3.objects.get(`s/${link.slug}`).redirect, 'https://shop.example.com/sale');
  const named = await service.createLink('u1', 'launch', { target: 'https://x.com/', slug: 'launch' });
  assert.equal(named.url, 'https://d1.cloudfront.net/launch');
  await assert.rejects(service.createLink('u2', 'launch', { target: 'https://y.com/', slug: 'launch' }), /taken/);
  await assert.rejects(service.createLink('u1', 'launch', { target: 'https://y.com/', domain: 'go.brand.com' }), /isn’t one of your link domains/);
  const edited = await service.updateLink('u1', link.id, { target: 'https://shop.example.com/new' });
  assert.equal(edited.target, 'https://shop.example.com/new');
  assert.equal(s3.objects.get(`s/${link.slug}`).redirect, 'https://shop.example.com/new');
  await assert.rejects(service.updateLink('u2', link.id, { target: 'https://evil.example/' }), /No such link/);
  await service.deleteLink('u1', named.id);
  assert.ok(!s3.objects.has('s/launch'));
  assert.equal((await service.createLink('u2', 'launch', { target: 'https://y.com/', slug: 'launch' })).slug, 'launch', 'a deleted slug is free again');
  const { links, usage } = await service.overview('u1', 'launch');
  assert.equal(links.length, 1);
  assert.equal(usage.limits.links, 1000);
});

test('clicks: log files counted into links, days and usage, then deleted; overage from credit', async () => {
  const { ddb, s3, service } = setup('launch', 500);
  const link = await service.createLink('u1', 'launch', { target: 'https://shop.example.com/' });
  const lines = (n) => Array.from({ length: n }, (_, i) => JSON.stringify(log('d1.cloudfront.net', `/${link.slug}`, { 'c-country': i % 2 ? 'DE' : 'US' }))).join('\n');
  s3.objects.set('AWSLogs/1/CloudFront/a.log.gz', { body: gzipSync(lines(3)) });
  s3.objects.set('AWSLogs/1/CloudFront/b.log', { body: Buffer.from(`${lines(2)}\n${JSON.stringify(log('d1.cloudfront.net', '/gone'))}`) });
  ddb.rows.set(`data|lkusage#u1|${new Date().toISOString().slice(0, 7)}`, { pk: 'lkusage#u1', sk: new Date().toISOString().slice(0, 7), clicks: 99_999 });
  const out = await service.stats();
  assert.deepEqual(out, { files: 2, records: 6, clicks: 5, owners: 1 });
  assert.equal(s3.objects.size, 1, 'log files are deleted once counted (only the link object is left)');
  const { link: l, stats } = await service.linkStats('u1', link.id);
  assert.equal(l.clicks, 5);
  assert.deepEqual(stats.countries.map((c) => c.name).sort(), ['DE', 'US']);
  assert.equal(ddb.rows.get('credit|credit#u1|credit').cents, 499, '4 clicks past the plan cost a cent');
  assert.deepEqual(await service.stats(), { files: 0, records: 0, clicks: 0, owners: 0 });
});

test('domains: certificate, tenant, live, links on it, root redirect, removal', async () => {
  const { s3, service, issue, deploy } = setup();
  const d = await service.addDomain('u1', 'launch', { domain: 'Go.Brand.com' });
  assert.equal(d.status, 'certificate');
  assert.deepEqual(d.records.map((r) => [r.name, r.value]), [['_abc.go.brand.com', '_xyz.acm-validations.aws'], ['go.brand.com', 'd9.cloudfront.net']]);
  await assert.rejects(service.addDomain('u1', 'launch', { domain: 'links.brand.com' }), /1 link domain/);
  await assert.rejects(service.addDomain('u2', 'launch', { domain: 'go.brand.com' }), /already in use/);
  issue();
  assert.equal((await service.overview('u1', 'launch')).domains[0].status, 'deploying');
  deploy();
  assert.equal((await service.overview('u1', 'launch')).domains[0].status, 'live');
  const link = await service.createLink('u1', 'launch', { target: 'https://brand.com/x', domain: 'go.brand.com', slug: 'x' });
  assert.equal(link.url, 'https://go.brand.com/x');
  assert.ok(s3.objects.has('d/go.brand.com/x'));
  await service.setDomainRoot('u1', 'go.brand.com', { target: 'https://brand.com/' });
  assert.equal(s3.objects.get('d/go.brand.com/index.html').redirect, 'https://brand.com/');
  await assert.rejects(service.removeDomain('u1', 'go.brand.com'), /Delete the 1 link/);
  await service.deleteLink('u1', link.id);
  assert.equal((await service.removeDomain('u1', 'go.brand.com')).status, 'removing');
  assert.equal((await service.overview('u1', 'launch')).domains[0].status, 'removed', 'disabled tenant is deleted once deployed');
  assert.equal((await service.overview('u1', 'launch')).domains.length, 0);
});
