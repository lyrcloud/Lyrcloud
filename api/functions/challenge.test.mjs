import assert from 'node:assert/strict';
import crypto, { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { challengeKey, checkToken, cleanHosts, edgeValue, hostAllowed, leadingZeroBits, overageCents, signChallenge } from './challenge.mjs';
import { createChallengeService } from './challenge-service.mjs';
import { makeEnv } from './runtime.mjs';
import { cleanBindings } from './storage.mjs';
import { fakeDdb } from './test-fakes.mjs';

// The CloudFront Function, run in Node with stand-ins for its 'cloudfront' and 'crypto' modules.
function edgeFunction(store) {
  const source = readFileSync(new URL('./challenge-edge.js', import.meta.url), 'utf8').replace(/^import .*$/gm, '');
  const cf = { kvs: () => ({ get: async (k) => { if (!store.has(k)) throw new Error('not found'); return store.get(k); } }) };
  return new Function('cf', 'crypto', `${source}\nreturn handler;`)(cf, crypto);
}
const ask = (edge, sitekey, { origin = 'https://shop.example.com', wd } = {}) => edge({
  request: { method: 'GET', uri: '/v1/new', querystring: { sitekey: { value: sitekey }, ...(wd ? { wd: { value: '1' } } : {}) }, headers: origin ? { origin: { value: origin } } : {} },
});
const solve = (challenge, bits) => {
  for (let n = 0; ; n += 1) if (leadingZeroBits(createHash('sha256').update(`${challenge}:${n}`).digest()) >= bits) return `${challenge}~${n}`;
};

test('rules: hosts, tokens and billing', () => {
  assert.deepEqual(cleanHosts(['https://Shop.Example.com/path', 'localhost', 'shop.example.com']), [['shop.example.com', 'localhost'], null]);
  assert.ok(cleanHosts(['not a host'])[1]);
  assert.ok(cleanHosts('example.com')[1]);
  assert.ok(hostAllowed('a.shop.example.com', ['shop.example.com']));
  assert.ok(!hostAllowed('evilshop.example.com', ['shop.example.com']));
  assert.ok(hostAllowed('anything', []));
  assert.equal(edgeValue({ difficulty: 'high', hosts: ['a.com'] }), '{"b":20,"h":["a.com"]}');
  assert.equal(overageCents(100_000, 100_000), 0);
  assert.equal(overageCents(100_001, 100_000), 1);
  assert.equal(overageCents(120_000, 100_000), 100);
  const key = 'k';
  const payload = `v1|lc_${'a'.repeat(20)}|8|${Math.floor(Date.now() / 1000) + 60}|x.com|salt`;
  const token = solve(`${payload}|${signChallenge(key, payload)}`, 8);
  assert.equal(checkToken(key, token)[0].host, 'x.com');
  assert.equal(checkToken('other', token)[1], 'invalid-input-response');
  assert.equal(checkToken(key, token.replace('|8|', '|2|'))[1], 'invalid-input-response', 'easier bits break the signature');
  assert.equal(checkToken(key, token, Math.floor(Date.now() / 1000) + 3600)[1], 'timeout-or-duplicate');
  assert.equal(checkToken(key, '')[1], 'missing-input-response');
  assert.equal(checkToken(key, `${payload}|${signChallenge(key, payload)}~0`)[1] === null ? 'solved by luck' : 'invalid-input-response', 'invalid-input-response');
});

test('binding', async () => {
  assert.deepEqual(cleanBindings({ challenge: 'CHALLENGE' })[0], [{ binding: 'CHALLENGE', type: 'challenge', name: 'challenge' }]);
  const calls = [];
  const env = makeEnv({}, [{ binding: 'CHALLENGE', type: 'challenge', name: 'challenge' }], async (r) => { calls.push(r); return { success: true }; });
  assert.deepEqual(await env.CHALLENGE.verify('tok'), { success: true });
  assert.deepEqual(calls[0], { op: 'challenge.verify', response: 'tok' });
});

function setup({ plan = 'launch', credit = 0 } = {}) {
  const ddb = fakeDdb();
  if (credit) ddb.rows.set('credit|credit#u1|credit', { pk: 'credit#u1', sk: 'credit', cents: credit });
  const store = new Map();
  const kvs = { put: async (_arn, k, v) => store.set(k, v), delete: async (_arn, k) => store.delete(k), get: async (_arn, k) => store.get(k) ?? null };
  const service = createChallengeService({ ddb, dataTable: 'data', creditTable: 'credit', kvs, kvsArn: 'arn:kvs', edgeUrl: 'https://challenge.test', secret: async () => 'platform', planOf: async () => plan });
  return { ddb, store, service, edge: edgeFunction(store) };
}
const month = new Date().toISOString().slice(0, 7);

test('a site end to end: puzzle at the edge, solved, verified once', async () => {
  const { store, service, edge, ddb } = setup();
  const { site, secret } = await service.createSite('u1', 'launch', { name: 'Shop', hosts: ['shop.example.com'], difficulty: 'low' });
  assert.match(site.sitekey, /^lc_/);
  assert.match(secret, /^lcs_/);
  assert.equal(store.get('__key'), challengeKey('platform'), 'the edge signs with the same key');
  assert.equal(store.get(`s:${site.sitekey}`), '{"b":15,"h":["shop.example.com"]}');

  const res = await ask(edge, site.sitekey, { origin: 'https://www.shop.example.com' });
  assert.equal(res.statusCode, 200);
  const { challenge, bits } = JSON.parse(res.body.data);
  assert.equal(bits, 15);
  assert.equal(res.headers['access-control-allow-origin'].value, '*');
  const token = solve(challenge, bits);
  const ok = await service.verify({ secret, response: token });
  assert.equal(ok.success, true, JSON.stringify(ok));
  assert.equal(ok.hostname, 'www.shop.example.com');
  assert.deepEqual((await service.verify({ secret, response: token }))['error-codes'], ['timeout-or-duplicate']);
  assert.deepEqual((await service.verify({ secret: 'lcs_' + 'x'.repeat(32), response: token }))['error-codes'], ['invalid-input-secret']);
  assert.deepEqual((await service.verify({ response: token }))['error-codes'], ['missing-input-secret']);
  assert.deepEqual((await service.verify({ secret, response: `${challenge}~1` }))['error-codes'].length, 1);

  assert.equal((await ask(edge, site.sitekey, { origin: 'https://evil.example' })).statusCode, 403, 'other sites can’t use the key');
  assert.equal((await ask(edge, `lc_${'z'.repeat(20)}`)).statusCode, 400);
  assert.equal(JSON.parse((await ask(edge, site.sitekey, { origin: 'https://shop.example.com', wd: true })).body.data).bits, 18, 'automated browsers work harder');

  // env.CHALLENGE needs no secret, but only for the owner's own sites.
  const second = solve(JSON.parse((await ask(edge, site.sitekey)).body.data).challenge, 15);
  assert.deepEqual((await service.verifyFor('u2', second))['error-codes'], ['sitekey-mismatch']);
  assert.equal((await service.verifyFor('u1', second)).success, true);
  const usage = (await service.overview('u1', 'launch')).usage;
  assert.equal(usage.verifications, 2);
  assert.equal(usage.failed, 2, "a duplicate and a wrong answer");
  assert.equal(ddb.rows.get(`data|chusage#u1|${month}`).verifications, 2);
});

test('raising difficulty, rotating secrets, deleting, plan limits and quota', async () => {
  const { store, service, edge, ddb } = setup({ credit: 1 });
  const { site, secret } = await service.createSite('u1', 'launch', { difficulty: 'low' });
  const easy = solve(JSON.parse((await ask(edge, site.sitekey, { origin: null })).body.data).challenge, 15);
  await service.updateSite('u1', site.sitekey, { difficulty: 'normal' });
  assert.deepEqual((await service.verify({ secret, response: easy }))['error-codes'], ['invalid-input-response'], 'puzzles issued before a raise no longer pass');

  const { secret: fresh } = await service.rotateSecret('u1', site.sitekey);
  const token = solve(JSON.parse((await ask(edge, site.sitekey, { origin: null })).body.data).challenge, 18);
  assert.deepEqual((await service.verify({ secret, response: token }))['error-codes'], ['invalid-input-secret']);

  // At the plan's verifications: the next takes a cent of credit; past what credit covers, quota-exceeded.
  ddb.rows.set(`data|chusage#u1|${month}`, { pk: `chusage#u1`, sk: month, verifications: 100_000 });
  assert.equal((await service.verify({ secret: fresh, response: token })).success, true);
  assert.equal(ddb.rows.get('credit|credit#u1|credit').cents, 0);
  ddb.rows.get(`data|chusage#u1|${month}`).verifications = 100_200;
  const another = solve(JSON.parse((await ask(edge, site.sitekey, { origin: null })).body.data).challenge, 18);
  assert.deepEqual((await service.verify({ secret: fresh, response: another }))['error-codes'], ['quota-exceeded']);

  await service.createSite('u1', 'launch', {});
  await service.createSite('u1', 'launch', {});
  await assert.rejects(service.createSite('u1', 'launch', {}), /3 challenge sites/);
  await service.deleteSite('u1', site.sitekey);
  assert.ok(!store.has(`s:${site.sitekey}`));
  assert.equal((await ask(edge, site.sitekey)).statusCode, 400);
});

test('routes and the public verify endpoint', async () => {
  const { service, edge } = setup();
  const json = (statusCode, body) => ({ statusCode, body });
  const error = (statusCode, message) => ({ statusCode, body: { error: message } });
  const parseJson = (e) => (e.body ? JSON.parse(e.body) : null);
  const who = { userId: 'u1', plan: 'scale' };
  const call = (method, path, body) => service.routes({ body: body && JSON.stringify(body) }, method, path, who, { json, error, parseJson });
  const made = (await call('POST', '/challenge/sites', { name: 'Blog', difficulty: 'low' })).body;
  assert.equal((await call('GET', '/challenge')).body.sites[0].name, 'Blog');
  assert.equal((await call('POST', `/challenge/sites/${made.site.sitekey}`, { hosts: ['blog.example.com'] })).body.site.hosts[0], 'blog.example.com');
  await assert.rejects(call('POST', `/challenge/sites/${made.site.sitekey}`, { difficulty: 'extreme' }), /low, normal or high/);
  const token = solve(JSON.parse((await ask(edge, made.site.sitekey, { origin: 'https://blog.example.com' })).body.data).challenge, 15);
  const form = new URLSearchParams({ secret: made.secret, response: token }).toString();
  const res = await service.verifyRoute({ body: Buffer.from(form).toString('base64'), isBase64Encoded: true, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(JSON.parse(res.body).success, true);
  const again = solve(JSON.parse((await ask(edge, made.site.sitekey, { origin: 'https://blog.example.com' })).body.data).challenge, 15);
  assert.equal((await call('POST', '/challenge/verify', { response: again })).body.success, true, 'signed in, no secret needed');
  assert.equal((await call('DELETE', `/challenge/sites/${made.site.sitekey}`)).body.deleted, made.site.sitekey);
});
