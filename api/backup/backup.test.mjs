import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createBackup, mirrorPlan, pool, sitesIn } from './backup.mjs';

const cmd = (name) => class { constructor(input) { this.input = input; this.name = name; } };
const commands = Object.fromEntries(['ListTables', 'Scan', 'ListUserPools', 'ListUsers', 'ListHostedZones', 'ListResourceRecordSets', 'PutObject', 'CopyObject', 'DeleteObject', 'ListObjectsV2'].map((n) => [n, cmd(n)]));
const unmarshallSimple = (item) => Object.fromEntries(Object.entries(item).map(([k, v]) => [k, v.S ?? (v.N !== undefined ? Number(v.N) : v)]));

function world({ day = '2026-12-07', failTable = null } = {}) {
  const objects = new Map(); // "bucket/key" -> { Body, LastModified, Size }
  const tables = {
    'lyrcloud-domains': [{ pk: { S: 'site#shop.example' }, sk: { S: 'site' }, domain: { S: 'shop.example' }, zoneId: { S: 'Z1' }, ownerId: { S: 'u1' } }, { pk: { S: 'audit#u1' }, sk: { S: 'x' } }],
    'lyrshop-Products': Array.from({ length: 3 }, (_, i) => ({ id: { S: `p${i}` }, tags: { SS: ['a', 'b'] } })),
    'lyrcloud-rate-limits': [{ key: { S: 'k' } }],
  };
  const sources = { uploads: [{ Key: 'a.jpg', Size: 10, LastModified: new Date('2026-12-01') }, { Key: 'b c.jpg', Size: 20, LastModified: new Date('2026-12-06') }] };
  objects.set('mirror/uploads/old.jpg', { Size: 5, LastModified: new Date('2026-11-01') });
  objects.set('mirror/uploads/a.jpg', { Size: 10, LastModified: new Date('2026-12-02') });
  const calls = [];
  const now = Date.parse(`${day}T03:30:00Z`);
  const s3 = {
    send: async (c) => {
      calls.push(c.name);
      if (c.name === 'PutObject') objects.set(`${c.input.Bucket}/${c.input.Key}`, { Body: c.input.Body });
      if (c.name === 'CopyObject') objects.set(`${c.input.Bucket}/${c.input.Key}`, { from: c.input.CopySource });
      if (c.name === 'DeleteObject') objects.delete(`${c.input.Bucket}/${c.input.Key}`);
      if (c.name === 'ListObjectsV2') {
        if (sources[c.input.Bucket]) return { Contents: sources[c.input.Bucket] };
        const prefix = `${c.input.Bucket}/${c.input.Prefix || ''}`;
        return { Contents: [...objects.entries()].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => ({ Key: k.slice(c.input.Bucket.length + 1), Size: v.Size, LastModified: v.LastModified })) };
      }
      return {};
    },
  };
  const clients = {
    s3,
    ddb: {
      send: async (c) => {
        if (c.name === 'ListTables') return { TableNames: Object.keys(tables) };
        if (c.input.TableName === failTable) throw Object.assign(new Error('nope'), { name: 'AccessDeniedException' });
        return { Items: tables[c.input.TableName] };
      },
    },
    cognito: {
      send: async (c) => (c.name === 'ListUserPools' ? { UserPools: [{ Id: 'us-east-1_X', Name: 'lyrcloud-users' }] } : { Users: [{ Username: 'u1', Attributes: [{ Name: 'email', Value: 'a@b.c' }] }] }),
    },
    route53: {
      send: async (c) => (c.name === 'ListHostedZones'
        ? { HostedZones: [{ Id: '/hostedzone/Z1', Name: 'shop.example.', Config: { PrivateZone: false } }] }
        : { ResourceRecordSets: [{ Name: 'shop.example.', Type: 'A', TTL: 300, ResourceRecords: [{ Value: '1.2.3.4' }] }] }),
    },
  };
  const notes = [];
  const backup = createBackup({
    clients, commands, snapshotBucket: 'snap', mirrorBucket: 'mirror', mirrorBuckets: ['uploads'], sitesTable: 'lyrcloud-domains',
    unmarshall: unmarshallSimple, now: () => now, notify: async (subject, text) => notes.push({ subject, text }),
  });
  const read = (key) => JSON.parse(gunzipSync(objects.get(key).Body).toString());
  const lines = (key) => gunzipSync(objects.get(key).Body).toString().trim().split('\n').map((l) => JSON.parse(l));
  return { backup, objects, read, lines, notes, calls };
}

test('a night saves every table (types kept), user pool, zone and site, and mirrors uploads', async () => {
  const w = world();
  const summary = await w.backup.run();
  assert.equal(summary.errors, 0);
  assert.equal(summary.tables, 2, 'rate-limit tables are skipped');
  assert.deepEqual(w.lines('snap/daily/2026-12-07/dynamodb/lyrshop-Products.jsonl.gz')[0].tags, { SS: ['a', 'b'] });
  assert.equal(w.lines('snap/daily/2026-12-07/cognito/us-east-1_X.jsonl.gz')[0].Username, 'u1');
  assert.equal(w.read('snap/daily/2026-12-07/route53/Z1.json.gz').records[0].Type, 'A');
  const site = w.read('snap/site-daily/shop.example/2026-12-07.json.gz');
  assert.equal(site.ownerId, 'u1');
  assert.equal(site.records.length, 1);
  assert.equal(w.objects.has('snap/site-monthly/shop.example/2026-12.json.gz'), false, 'monthly copies only on the 1st');
  // Mirror: the changed-later copy stays, the new one is copied (key escaped), the deleted one goes.
  assert.equal(w.objects.get('mirror/uploads/b c.jpg').from, 'uploads/b%20c.jpg');
  assert.equal(w.objects.has('mirror/uploads/old.jpg'), false);
  const manifest = JSON.parse(w.objects.get('snap/daily/2026-12-07/manifest.json').Body);
  assert.equal(manifest.mirrors[0].copied, 1);
  assert.equal(manifest.mirrors[0].removed, 1);
  assert.equal(w.notes.length, 0);
});

test('the first of the month also keeps monthly copies', async () => {
  const w = world({ day: '2027-01-01' });
  await w.backup.run();
  assert.ok(w.objects.has('snap/monthly/2027-01/dynamodb/lyrshop-Products.jsonl.gz'));
  assert.ok(w.objects.has('snap/monthly/2027-01/manifest.json'));
  assert.ok(w.objects.has('snap/site-monthly/shop.example/2027-01.json.gz'));
});

test('one failing table doesn’t stop the night, and someone hears about it', async () => {
  const w = world({ failTable: 'lyrshop-Products' });
  const summary = await w.backup.run();
  assert.equal(summary.errors, 1);
  assert.ok(w.objects.has('snap/daily/2026-12-07/dynamodb/lyrcloud-domains.jsonl.gz'));
  assert.match(w.notes[0].subject, /1 problem/);
  assert.match(w.notes[0].text, /lyrshop-Products/);
});

test('helpers', async () => {
  assert.deepEqual(mirrorPlan([{ Key: 'a', Size: 1, LastModified: '2026-01-02' }, { Key: 'b', Size: 2, LastModified: '2026-01-01' }], [{ Key: 'a', Size: 1, LastModified: '2026-01-01' }, { Key: 'b', Size: 2, LastModified: '2026-01-02' }, { Key: 'c', Size: 1, LastModified: '2026-01-01' }]), { copy: ['a'], remove: ['c'] });
  assert.deepEqual(sitesIn([{ pk: 'site#a.com', sk: 'site', zoneId: 'Z' }, { pk: 'site#b.com', sk: 'site' }, { pk: 'x', sk: 'site', zoneId: 'Z' }]).map((s) => s.pk), ['site#a.com']);
  let peak = 0;
  let live = 0;
  await pool([1, 2, 3, 4, 5, 6], 2, async () => { live += 1; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 2)); live -= 1; });
  assert.equal(peak, 2);
});
