// The audit log without AWS.
import assert from 'node:assert/strict';
import test from 'node:test';
import { browserOf, createAudit, describe } from './audit.mjs';

const ev = (method, path, body, query) => ({ requestContext: { http: { method, path, sourceIp: '203.0.113.9', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Chrome/131.0 Safari/537.36' } }, body: body ? JSON.stringify(body) : undefined, queryStringParameters: query });

test('changes are described in words', () => {
  const d = (m, p, b, q) => describe(m, p, ev(m, p, b, q));
  assert.deepEqual(d('POST', '/domains/sites', { domain: 'shop.example' }), { action: 'Added a site', target: 'shop.example' });
  assert.deepEqual(d('PUT', '/domains/sites/shop.example/records', { type: 'A', name: 'www', values: ['1.2.3.4'] }), { action: 'Saved DNS record A www', target: 'shop.example' });
  assert.equal(d('DELETE', '/domains/sites/shop.example/records', null, { type: 'TXT', name: '_dmarc' }).action, 'Deleted DNS record TXT _dmarc');
  assert.equal(d('PUT', '/domains/sites/shop.example/protect', { attack: 'on' }).action, 'Turned Under Attack mode on');
  assert.equal(d('PUT', '/domains/sites/shop.example/protect', { ips: { allow: [], block: ['1.2.3.4', '5.6.7.8'] } }).action, 'Changed the IP block list (2 entries)');
  assert.equal(d('PUT', '/domains/sites/shop.example/protect', { firewall: 'on', bots: 'block' }).action, 'Changed security rules (firewall, bots)');
  assert.equal(d('POST', '/domains/sites/shop.example/purge', {}).action, 'Purged the whole cache');
  assert.equal(d('PUT', '/domains/sites/shop.example/dmarc', { policy: 'reject' }).action, 'Set the DMARC policy to reject');
  assert.equal(d('DELETE', '/domains/sites/shop.example').action, 'Removed the site');
  assert.deepEqual(d('PUT', '/domains/brand.com', { autoRenew: false }), { action: 'Turned auto-renew off', target: 'brand.com' });
  assert.equal(d('POST', '/domains/unknown-thing/x').action, 'POST /domains/unknown-thing/x');
});

test('browsers are named shortly', () => {
  assert.equal(browserOf(ev('GET', '/').requestContext.http.userAgent), 'Chrome on macOS');
  assert.equal(browserOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Version/18.1 Mobile Safari/604.1'), 'Safari on iOS');
  assert.equal(browserOf('node'), 'lyrcloud CLI');
  assert.equal(browserOf('lyrcloud/0.24.0 (node 24.12.0; linux)'), 'lyrcloud CLI 0.24.0');
});

test('changes are logged with their outcome, reads are not, newest first', async () => {
  const items = [];
  const ddb = { async send(cmd) {
    if (cmd.op === 'put') { items.push(cmd.i.Item); return {}; }
    const rows = items.filter((i) => i.pk === cmd.i.ExpressionAttributeValues[':pk']).sort((a, b) => b.sk.localeCompare(a.sk));
    return { Items: rows.slice(0, cmd.i.Limit) };
  } };
  const commands = { PutCommand: class { constructor(i) { this.op = 'put'; this.i = i; } }, QueryCommand: class { constructor(i) { this.op = 'query'; this.i = i; } } };
  let t = Date.parse('2026-12-07T10:00:00Z');
  const audit = createAudit({ ddb, TABLE: 't', commands, now: () => (t += 1000) });
  const who = { userId: 'u1', email: 'owner@shop.example' };
  await audit.audited(who, ev('GET', '/domains/sites'), async () => ({ statusCode: 200 }));
  await audit.audited(who, ev('PUT', '/domains/sites/shop.example/protect', { attack: 'on' }), async () => ({ statusCode: 200 }));
  await audit.audited(who, ev('PUT', '/domains/sites/shop.example/dnssec', { enabled: true }), async () => ({ statusCode: 409 }));
  await assert.rejects(audit.audited(who, ev('POST', '/domains/sites/shop.example/purge', {}), async () => { throw new Error('boom'); }));
  const { entries } = await audit.list('u1');
  assert.deepEqual(entries.map((e) => [e.action, e.ok, e.status]), [['Purged the whole cache', false, 500], ['Turned DNSSEC on', false, 409], ['Turned Under Attack mode on', true, 200]]);
  assert.deepEqual([entries[2].actor, entries[2].ip, entries[2].browser, entries[2].target], ['owner@shop.example', '203.0.113.9', 'Chrome on macOS', 'shop.example']);
});

// ---- functions API
import { describeFunctions } from './audit.mjs';

test('functions API changes read as words', () => {
  const d = (method, path, body = {}) => describeFunctions(method, path, body, {});
  assert.deepEqual(d('PUT', '/functions/hello'), { action: 'Deployed the function', target: 'hello' });
  assert.deepEqual(d('DELETE', '/functions/hello'), { action: 'Deleted the function', target: 'hello' });
  assert.deepEqual(d('PUT', '/functions/hello/secrets/API_KEY', { value: 'shh' }), { action: 'Set secret API_KEY', target: 'hello' });
  assert.equal(JSON.stringify(d('PUT', '/functions/hello/secrets/API_KEY', { value: 'shh' })).includes('shh'), false);
  assert.equal(d('POST', '/functions/hello/rollback', { version: 3 }).action, 'Rolled back to release 3');
  assert.equal(d('POST', '/functions/hello/suspend').action, 'Suspended the function');
  assert.equal(d('DELETE', '/functions/hello/tokens/abc').action, 'Revoked a deploy token');
  assert.equal(d('POST', '/functions/hello/purge', { prefix: '/img' }).action, 'Purged the cache under /img');
  assert.deepEqual(d('PUT', '/storage/kv/cache/keys/user%3A1'), { action: 'Saved key user:1', target: 'KV cache' });
  assert.deepEqual(d('DELETE', '/storage/buckets/files/objects/a/b.png'), { action: 'Deleted object a/b.png', target: 'bucket files' });
  assert.deepEqual(d('PUT', '/databases/shop'), { action: 'Created the database', target: 'shop' });
  assert.equal(d('POST', '/databases/shop/connect', { minutes: 30 }).action, 'Created a 30-minute database password');
  assert.equal(d('POST', '/databases/resume').action, 'Paid from credit and resumed paused databases');
  assert.equal(d('POST', '/queues/jobs/replay').action, 'Replayed the dead letters');
  assert.deepEqual(d('PUT', '/email/domains/example.com'), { action: 'Added a sending domain', target: 'example.com' });
  assert.equal(d('POST', '/challenge/sites/sk1/rotate-secret').action, 'Rotated the challenge site secret');
  assert.equal(d('POST', '/monitors/m1', { paused: true }).action, 'Paused the uptime monitor');
  assert.equal(d('POST', '/links/domains/go.example.com/root', { target: 'https://example.com' }).action, 'Pointed the bare domain at https://example.com');
  assert.equal(d('POST', '/workflows/ship/instances/i1/terminate').action, 'Terminated instance i1');
});

test('using a service is not a change', () => {
  for (const [m, p] of [['POST', '/ai/run'], ['POST', '/browser/screenshot'], ['POST', '/email/send'], ['POST', '/queues/jobs/messages'],
    ['POST', '/vectors/docs/query'], ['POST', '/realtime/publish'], ['POST', '/monitors/test'], ['POST', '/images'], ['POST', '/databases/shop/query'],
    ['POST', '/workflows/ship/instances'], ['POST', '/access/grant']]) assert.equal(describeFunctions(m, p, {}, {}), null, p);
});

test('a skipped call writes nothing to the log', async () => {
  const puts = [];
  const audit = createAudit({ ddb: { send: async (c) => puts.push(c) }, TABLE: 't', commands: { PutCommand: class { constructor(i) { this.input = i; } }, QueryCommand: class {} } });
  const ev = (method, path) => ({ requestContext: { http: { method, path, sourceIp: '1.2.3.4', userAgent: 'lyrcloud/0.24.0' } } });
  await audit.audited({ userId: 'u1', email: 'a@b.c' }, ev('POST', '/ai/run'), async () => ({ statusCode: 200 }));
  assert.equal(puts.length, 0);
  await audit.audited({ userId: 'u1', email: 'a@b.c' }, ev('DELETE', '/functions/hello'), async () => ({ statusCode: 200 }));
  assert.equal(puts.length, 1);
  assert.equal(puts[0].input.Item.action, 'Deleted the function');
  assert.equal(puts[0].input.Item.browser, 'lyrcloud CLI 0.24.0');
});

import { describeAccount } from './audit.mjs';

test('account API changes read as words, and phone numbers stay out', () => {
  assert.equal(describeAccount('PUT', '/me', { plan: 'launch' }).action, 'Picked the launch plan');
  const phone = describeAccount('POST', '/me/phone', { phone: '+15551234567' });
  assert.equal(JSON.stringify(phone).includes('555'), false);
  assert.equal(describeAccount('POST', '/admin/users/u9/sign-out').action, 'Staff: signed the account out everywhere');
  assert.equal(describeAccount('PUT', '/admin/users/u9', { role: 'admin', plan: 'scale' }).action, 'Staff: changed the account (role → admin, plan → scale)');
  assert.equal(describeAccount('PUT', '/affiliate/payout-method', { method: 'paypal', details: 'x@y.z' }).action, 'Set the payout method to paypal');
  assert.equal(describeAccount('PUT', '/admin/affiliates/u9/payouts/p1', { status: 'paid' }).action, 'Admin: marked a payout paid');
  assert.equal(describe('PUT', '/me', { body: JSON.stringify({ avatar: 'x' }) }).action, 'Changed the picture');
});

test('a CI token shows as the actor', async () => {
  const puts = [];
  const audit = createAudit({ ddb: { send: async (c) => puts.push(c) }, TABLE: 't', commands: { PutCommand: class { constructor(i) { this.input = i; } }, QueryCommand: class {} } });
  await audit.audited({ userId: 'u1', email: 'a@b.c', actor: 'CI token github' }, { requestContext: { http: { method: 'PUT', path: '/functions/api' } } }, async () => ({ statusCode: 200 }));
  assert.equal(puts[0].input.Item.actor, 'CI token github');
  assert.equal(puts[0].input.Item.action, 'Deployed the function');
});

test('restoring a site from a backup reads as words', () => {
  const ev = { body: JSON.stringify({ rules: true }) };
  assert.deepEqual(describe('POST', '/domains/sites/shop.example/backups/2026-12-07/restore', ev), { action: 'Restored DNS records and security rules from the 2026-12-07 backup', target: 'shop.example' });
});
