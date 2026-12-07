import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { createSiteBackups, dnsRestorePlan, restorePoints, restorable, zoneFile } from './site-backups.mjs';

const A = (name, ip, ttl = 300) => ({ Name: `${name}.`, Type: 'A', TTL: ttl, ResourceRecords: [{ Value: ip }] });
const site = { domain: 'shop.example', ownerId: 'u1', cdn: { hosts: ['www.shop.example'], validation: [{ name: '_abc.shop.example' }] } };

test('restore points: 7 days on Launch, 30 on Scale, plus 12 months on Enterprise', () => {
  const now = Date.parse('2026-12-31T12:00:00Z');
  const days = Array.from({ length: 35 }, (_, i) => `site-daily/shop.example/${new Date(now - i * 864e5).toISOString().slice(0, 10)}.json.gz`);
  const months = Array.from({ length: 14 }, (_, i) => `site-monthly/shop.example/2026-${String(i + 1).padStart(2, '0')}.json.gz`).filter((k) => !k.includes('2026-13') && !k.includes('2026-14'));
  assert.equal(restorePoints(days, months, 'launch', now).length, 7);
  assert.equal(restorePoints(days, months, 'scale', now).length, 30);
  const ent = restorePoints(days, months, 'enterprise', now);
  assert.equal(ent.filter((p) => p.kind === 'daily').length, 30);
  assert.equal(ent.filter((p) => p.kind === 'monthly').length, 12);
  assert.equal(ent[0].id, '2026-12-31');
  assert.equal(restorePoints(['site-daily/x/../evil.json.gz'], [], 'scale', now).length, 0);
});

test('a DNS restore adds, changes and removes only what’s the customer’s to change', () => {
  const then = [
    { Name: 'shop.example.', Type: 'NS', TTL: 172800, ResourceRecords: [{ Value: 'old-ns.' }] },
    A('shop.example', '1.1.1.1'), A('api.shop.example', '2.2.2.2'), A('old.shop.example', '3.3.3.3'),
    A('www.shop.example', '9.9.9.9'),
  ];
  const now = [
    { Name: 'shop.example.', Type: 'NS', TTL: 172800, ResourceRecords: [{ Value: 'new-ns.' }] },
    A('shop.example', '1.1.1.1'), A('api.shop.example', '5.5.5.5'), A('new.shop.example', '4.4.4.4'),
    { Name: 'www.shop.example.', Type: 'A', AliasTarget: { DNSName: 'cdn.example.', HostedZoneId: 'Z2', EvaluateTargetHealth: false } },
    { Name: '_abc.shop.example.', Type: 'CNAME', TTL: 300, ResourceRecords: [{ Value: 'acm.' }] },
  ];
  const plan = dnsRestorePlan(site, then, now);
  assert.deepEqual(plan.add.map((r) => r.name), ['old.shop.example']);
  assert.deepEqual(plan.remove.map((r) => r.name), ['new.shop.example']);
  assert.deepEqual(plan.change.map((c) => [c.before.values[0], c.after.values[0]]), [['5.5.5.5', '2.2.2.2']]);
  assert.deepEqual(plan.changes.map((c) => c.Action), ['DELETE', 'UPSERT', 'UPSERT'], 'deletes go first');
  assert.equal(restorable(site, then[0]), false);
  assert.equal(dnsRestorePlan(site, now, now).changes.length, 0);
});

test('zone files list records and note aliases', () => {
  const text = zoneFile('shop.example', [A('shop.example', '1.1.1.1'), { Name: 'www.shop.example.', Type: 'A', AliasTarget: { DNSName: 'cdn.example.' } }], '2026-12-07');
  assert.match(text, /^shop\.example\.\t300\tIN\tA\t1\.1\.1\.1$/m);
  assert.match(text, /; www\.shop\.example\. A alias to cdn\.example\./);
});

test('reading a restore point stays inside the plan', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const old = new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10);
  const files = {
    [`site-daily/shop.example/${today}.json.gz`]: { day: today, domain: 'shop.example', ownerId: 'u1', site, records: [A('shop.example', '1.1.1.1')] },
    [`site-daily/shop.example/${old}.json.gz`]: { day: old, domain: 'shop.example', ownerId: 'u1', site, records: [] },
  };
  const s3 = {
    send: async (c) => {
      if (c.kind === 'list') return { Contents: Object.keys(files).filter((k) => k.startsWith(c.input.Prefix)).map((Key) => ({ Key })) };
      const data = files[c.input.Key];
      if (!data) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      return { Body: { transformToByteArray: async () => gzipSync(JSON.stringify(data)) } };
    },
  };
  const backups = createSiteBackups({ s3, bucket: 'b', commands: { GetObject: class { constructor(i) { this.input = i; } }, ListObjectsV2: class { constructor(i) { this.input = i; this.kind = 'list'; } } } });
  assert.equal((await backups.list('shop.example', 'launch')).points.length, 1);
  assert.equal((await backups.read('shop.example', old, 'launch')), null, 'Launch doesn’t reach 20 days back');
  assert.equal((await backups.read('shop.example', old, 'scale')).day, old);
  assert.equal((await backups.read('shop.example', today, 'launch')).records.length, 1);
});
