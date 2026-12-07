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
