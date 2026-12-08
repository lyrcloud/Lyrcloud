import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createBackup, mirrorPlan, pool, sitesIn } from './backup.mjs';

const cmd = (name) => class { constructor(input) { this.input = input; this.name = name; } };
const commands = Object.fromEntries(['ListTables', 'Scan', 'ListUserPools', 'ListUsers', 'ListHostedZones', 'ListResourceRecordSets', 'PutObject', 'CopyObject', 'DeleteObject', 'ListObjectsV2'].map((n) => [n, cmd(n)]));
const unmarshallSimple = (item) => Object.fromEntries(Object.entries(item).map(([k, v]) => [k, v.S ?? (v.N !== undefined ? Number(v.N) : v)]));

function world({ day = '2026-12-07', failTable = null, accounts = false } = {}) {
  const objects = new Map(); // "bucket/key" -> { Body, LastModified, Size }
  const tables = {
    'lyrcloud-domains': [{ pk: { S: 'site#shop.example' }, sk: { S: 'site' }, domain: { S: 'shop.example' }, zoneId: { S: 'Z1' }, ownerId: { S: 'u1' } }, { pk: { S: 'audit#u1' }, sk: { S: 'x' } }],
    'lyrshop-Products': Array.from({ length: 3 }, (_, i) => ({ id: { S: `p${i}` }, tags: { SS: ['a', 'b'] } })),
    'lyrcloud-rate-limits': [{ key: { S: 'k' } }],
    ...(accounts ? {
      'lyrcloud-functions': [{ pk: { S: 'fn#hello' }, sk: { S: 'fn' }, ownerId: { S: 'u1' }, tags: { SS: ['x'] } }, { pk: { S: 'system' }, sk: { S: 'certificate' } }],
      'lyrcloud-functions-data': [
        { pk: { S: 'kv#u1#cache' }, sk: { S: 'a' }, value: { S: 'one' } },
        { pk: { S: 'kv#u2#cache' }, sk: { S: 'b' }, value: { S: 'two' } },
        { pk: { S: 'lko#u1' }, sk: { S: 'lk_aaaaaaaaaa' }, ns: { S: '@' }, slug: { S: 'go' } },
        { pk: { S: 'lk#@' }, sk: { S: 'go' }, owner: { S: 'u1' }, id: { S: 'lk_aaaaaaaaaa' } },
        { pk: { S: 'mon#all' }, sk: { S: 'm1' }, owner: { S: 'u2' }, url: { S: 'https://x.example' } },
        { pk: { S: 'usage#u1' }, sk: { S: '2026-12' }, n: { N: '5' } },
      ],
    } : {}),
  };
  const sources = { objects: [{ Key: 'u1/photos/a.jpg', Size: 3, ETag: '"e1"', LastModified: new Date('2026-12-05') }, { Key: '__releases/hello/1.zip', Size: 9, ETag: '"r"' }], uploads: [{ Key: 'a.jpg', Size: 10, LastModified: new Date('2026-12-01') }, { Key: 'b c.jpg', Size: 20, LastModified: new Date('2026-12-06') }] };
  objects.set('mirror/uploads/old.jpg', { Size: 5, LastModified: new Date('2026-11-01') });
  objects.set('mirror/uploads/a.jpg', { Size: 10, LastModified: new Date('2026-12-02') });
  const calls = [];
  let nowMs = Date.parse(`${day}T03:30:00Z`);
  const now = () => nowMs;
  const s3 = {
    send: async (c) => {
      calls.push(c.name);
      if (c.name === 'PutObject') objects.set(`${c.input.Bucket}/${c.input.Key}`, { Body: c.input.Body });
      if (c.name === 'CopyObject') objects.set(`${c.input.Bucket}/${c.input.Key}`, { from: c.input.CopySource });
      if (c.name === 'DeleteObject') objects.delete(`${c.input.Bucket}/${c.input.Key}`);
      if (c.name === 'ListObjectsV2') {
        if (sources[c.input.Bucket]) return { Contents: sources[c.input.Bucket].filter((o) => o.Key.startsWith(c.input.Prefix || '')) };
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
    clients, commands, snapshotBucket: 'snap', mirrorBucket: 'mirror', mirrorBuckets: accounts ? ['uploads', 'objects'] : ['uploads'], sitesTable: 'lyrcloud-domains',
    ...(accounts ? { accountTables: { functions: 'lyrcloud-functions', data: 'lyrcloud-functions-data' }, objectsBucket: 'objects' } : {}),
    unmarshall: unmarshallSimple, now, notify: async (subject, text) => notes.push({ subject, text }),
  });
  const read = (key) => JSON.parse(gunzipSync(objects.get(key).Body).toString());
  const lines = (key) => gunzipSync(objects.get(key).Body).toString().trim().split('\n').map((l) => JSON.parse(l));
  return { backup, objects, read, lines, notes, calls, setNow: (ms) => { nowMs = ms; } };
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

test('every account gets its own restore point: its data, functions and files, nothing else', async () => {
  const w = world({ accounts: true });
  const summary = await w.backup.run();
  assert.equal(summary.errors, 0);
  assert.equal(summary.accounts, 2);
  const u1 = w.read('snap/account-daily/u1/2026-12-07.json.gz');
  assert.deepEqual(Object.keys(u1.collections).sort(), ['functions', 'kv:cache', 'links']);
  assert.equal(u1.collections['kv:cache'].items[0].value.S, 'one', 'raw items, types kept');
  assert.deepEqual(u1.collections.functions.items[0].tags, { SS: ['x'] });
  assert.equal(u1.collections.links.items.length, 2);
  assert.deepEqual(u1.files, [{ bucket: 'photos', key: 'a.jpg', size: 3, etag: 'e1', modified: '2026-12-05T00:00:00.000Z' }]);
  const u2 = w.read('snap/account-daily/u2/2026-12-07.json.gz');
  assert.deepEqual(Object.keys(u2.collections).sort(), ['kv:cache', 'monitors']);
  assert.equal(JSON.parse(w.objects.get('snap/daily/2026-12-07/manifest.json').Body).accounts.length, 2);
});

test('Back up now: one account, its files mirrored first, only the newest manual points kept', async () => {
  const w = world({ accounts: true });
  for (let i = 0; i < 7; i++) {
    w.setNow(Date.parse('2026-12-07T09:00:00Z') + i * 11 * 60_000);
    const r = await w.backup.runAccount('u1');
    assert.equal(r.items, 4);
    assert.equal(r.files, 1);
  }
  const kept = [...w.objects.keys()].filter((k) => k.startsWith('snap/account-manual/u1/')).sort();
  assert.equal(kept.length, 5);
  assert.equal(kept.at(-1), 'snap/account-manual/u1/2026-12-07T10-06.json.gz');
  assert.equal(w.read(kept.at(-1)).kind, 'manual');
  assert.ok(w.objects.has('mirror/objects/u1/photos/a.jpg'), 'files copied to the mirror first');
  await assert.rejects(() => w.backup.runAccount('../x'));
});
