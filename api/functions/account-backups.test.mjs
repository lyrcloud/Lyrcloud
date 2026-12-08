// Backups for every account (account-backups.mjs), with DynamoDB, S3 and Lyr Backup replaced by fakes.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { accountPoints, createAccountBackups, readable, summarize } from './account-backups.mjs';

const OWNER = 'u-1111';
const NOW = Date.parse('2026-12-08T12:00:00Z');
let rows; // `${pk}|${sk}` -> item
let objects; // bucket/key -> { etag }
let versions; // mirror key -> [{ VersionId, ETag, LastModified }]
let s3Calls;
let invoked;

class Cmd { constructor(input) { this.input = input; } }
const C = Object.fromEntries(['Query', 'Put', 'Delete', 'Get', 'ListObjectsV2', 'GetObject', 'ListObjectVersions', 'CopyObject', 'PutObject', 'Invoke'].map((n) => [n, class extends Cmd { get kind() { return n; } }]));

const ddb = {
  async send(c) {
    const i = c.input;
    if (c.kind === 'Get') return { Item: structuredClone(rows.get(`${i.Key.pk}|${i.Key.sk}`)) };
    if (c.kind === 'Put') { rows.set(`${i.Item.pk}|${i.Item.sk}`, structuredClone(i.Item)); return {}; }
    if (c.kind === 'Delete') { rows.delete(`${i.Key.pk}|${i.Key.sk}`); return {}; }
    if (c.kind === 'Query') {
      const pk = i.ExpressionAttributeValues[':pk'];
      return { Items: [...rows.values()].filter((r) => r.pk === pk).map((r) => structuredClone(r)) };
    }
    throw new Error(c.kind);
  },
};
const s3 = {
  async send(c) {
    const i = c.input;
    s3Calls.push([c.kind, i]);
    if (c.kind === 'ListObjectsV2') {
      return { Contents: [...objects.keys()].filter((k) => k.startsWith(`${i.Bucket}/${i.Prefix || ''}`)).map((k) => ({ Key: k.slice(i.Bucket.length + 1), ETag: `"${objects.get(k).etag}"` })) };
    }
    if (c.kind === 'GetObject') {
      const o = objects.get(`${i.Bucket}/${i.Key}`);
      if (!o) throw Object.assign(new Error('no'), { name: 'NoSuchKey' });
      return { Body: { transformToByteArray: async () => o.body } };
    }
    if (c.kind === 'ListObjectVersions') return { Versions: (versions[i.Prefix] || []).map((v) => ({ Key: i.Prefix, ...v })) };
    if (c.kind === 'CopyObject') {
      const [, vid] = i.CopySource.split('?versionId=');
      const v = Object.values(versions).flat().find((x) => x.VersionId === decodeURIComponent(vid));
      objects.set(`${i.Bucket}/${i.Key}`, { etag: v.ETag.replace(/"/g, '') });
      return {};
    }
    if (c.kind === 'PutObject') { objects.set(`${i.Bucket}/${i.Key}`, { redirect: i.WebsiteRedirectLocation }); return {}; }
    throw new Error(c.kind);
  },
};
const lambda = { async send(c) { invoked.push(JSON.parse(Buffer.from(c.input.Payload).toString())); return { Payload: Buffer.from(JSON.stringify({ id: '2026-12-08T12-00', kind: 'manual', items: 3, files: 1 })) }; } };

let plan = 'launch';
let t = NOW;
const backups = createAccountBackups({
  ddb, s3, lambda, unmarshall, commands: C, snapshotBucket: 'snap', mirrorBucket: 'mirror', objectsBucket: 'objects', linksBucket: 'links',
  dataTable: 'data', backupFunction: 'lyrcloud-backups', planOf: async () => plan, now: () => t,
});
const json = (statusCode, body) => ({ statusCode, body: JSON.stringify(body) });
const ctx = { json, error: (s, m) => json(s, { error: m }), parseJson: (e) => JSON.parse(e.body || '{}') };
const call = async (method, path, body, query, who = { userId: OWNER }) => {
  const res = await backups.routes({ body: body ? JSON.stringify(body) : undefined, queryStringParameters: query }, method, path, who, ctx);
  return { status: res.statusCode, body: JSON.parse(res.body), headers: res.headers };
};

const M = (o) => marshall(o, { removeUndefinedValues: true });
function writeSnapshot(kind, id, snap) {
  objects.set(`snap/account-${kind}/${snap.owner || OWNER}/${id}.json.gz`, { body: gzipSync(JSON.stringify({ version: 1, owner: OWNER, id, kind, at: `${id.slice(0, 10)}T03:30:00Z`, ...snap })) });
}

beforeEach(() => {
  rows = new Map(); objects = new Map(); versions = {}; s3Calls = []; invoked = []; plan = 'launch'; t = NOW;
});

test('which points a plan sees', () => {
  const keys = [
    ...['2026-11-20', '2026-12-01', '2026-12-07', '2026-12-08'].map((d) => `account-daily/u/${d}.json.gz`),
    'account-monthly/u/2026-11.json.gz', 'account-monthly/u/2026-12.json.gz',
    ...['2026-12-08T09-00', '2026-12-08T10-00', '2026-12-08T10-30', '2026-12-08T11-00', '2026-12-08T11-15', '2026-12-08T11-40'].map((id) => `account-manual/u/${id}.json.gz`),
  ];
  const launch = accountPoints(keys, 'launch', NOW);
  assert.deepEqual(launch.filter((p) => p.kind === 'daily').map((p) => p.id), ['2026-12-08', '2026-12-07'], 'the last 7 days');
  assert.equal(launch.filter((p) => p.kind === 'manual').length, 5, 'newest five manual points');
  assert.equal(launch.filter((p) => p.kind === 'monthly').length, 0);
  const ent = accountPoints(keys, 'enterprise', NOW);
  assert.ok(ent.some((p) => p.id === '2026-11-20'));
  assert.deepEqual(ent.filter((p) => p.kind === 'monthly').map((p) => p.id), ['2026-12', '2026-11']);
  assert.equal(ent[0].id, '2026-12-08T11-40', 'newest first');
});

test('list, look inside, download; other accounts’ and expired points are out of reach', async () => {
  writeSnapshot('daily', '2026-12-07', {
    collections: { 'kv:cache': { kind: 'kv', name: 'cache', items: [M({ pk: `kv#${OWNER}#cache`, sk: 'a', value: 'one', tags: new Set(['x']) })] }, functions: { kind: 'functions', items: [M({ pk: 'fn#hi', sk: 'fn', ownerId: OWNER })] } },
    files: [{ bucket: 'photos', key: 'a.jpg', size: 3, etag: 'e1' }],
  });
  writeSnapshot('daily', '2026-11-01', { collections: {}, files: [] });
  let res = await call('GET', '/backups');
  assert.deepEqual(res.body.points.map((p) => p.id), ['2026-12-07']);
  assert.equal(res.body.keep.daily, 7);
  res = await call('GET', '/backups/2026-12-07');
  assert.deepEqual(res.body.collections.map((c) => [c.name, c.count, c.restorable]), [['kv:cache', 1, true], ['functions', 1, false]]);
  assert.deepEqual(res.body.files.buckets, [{ name: 'photos', count: 1, bytes: 3 }]);
  res = await call('GET', '/backups/2026-12-07', null, { download: '1' });
  assert.deepEqual(res.body.collections['kv:cache'][0].tags, ['x'], 'sets become lists');
  assert.match(res.headers['content-disposition'], /lyrcloud-backup-2026-12-07\.json/);
  assert.equal((await call('GET', '/backups/2026-11-01')).status, 404, 'past the plan');
  assert.equal((await call('GET', '/backups/2026-12-07', null, null, { userId: 'someone-else' })).status, 404);
  assert.equal((await call('GET', '/backups/..%2f')).status, 404);
});

test('restoring a key-value namespace makes it exactly what it was', async () => {
  const pk = `kv#${OWNER}#cache`;
  writeSnapshot('daily', '2026-12-07', {
    collections: { 'kv:cache': { kind: 'kv', name: 'cache', items: [M({ pk, sk: 'a', value: 'old-a' }), M({ pk, sk: 'b', value: 'b' }), M({ pk, sk: 'gone', value: 'x', expiresAt: 1 })] } },
  });
  rows.set(`${pk}|a`, { pk, sk: 'a', value: 'new-a' });
  rows.set(`${pk}|c`, { pk, sk: 'c', value: 'added since' });
  rows.set(`kv#other#cache|z`, { pk: 'kv#other#cache', sk: 'z', value: 'not mine' });
  const res = await call('POST', '/backups/2026-12-07/restore', { collection: 'kv:cache' });
  assert.equal(res.status, 200);
  assert.deepEqual([res.body.restored, res.body.removed], [2, 1]);
  assert.equal(rows.get(`${pk}|a`).value, 'old-a');
  assert.equal(rows.get(`${pk}|b`).value, 'b');
  assert.equal(rows.has(`${pk}|c`), false);
  assert.equal(rows.has(`${pk}|gone`), false, 'expired keys stay gone');
  assert.ok(rows.has('kv#other#cache|z'));
  assert.equal((await call('POST', '/backups/2026-12-07/restore', { collection: 'kv:nope' })).status, 404);
  assert.equal((await call('POST', '/backups/2026-12-07/restore', { collection: 'functions' })).status, 404);
});

test('restoring links brings deleted ones back with their redirects, skips slugs taken since, keeps plan limits', async () => {
  writeSnapshot('daily', '2026-12-07', {
    collections: {
      links: {
        kind: 'links',
        items: [
          M({ pk: `lko#${OWNER}`, sk: 'lk_aaaaaaaaaa', ns: '@', slug: 'docs', target: 'https://a.example/docs', title: 'Docs', clicks: 40 }),
          M({ pk: `lko#${OWNER}`, sk: 'lk_bbbbbbbbbb', ns: '@', slug: 'taken', target: 'https://a.example/t', clicks: 1 }),
          M({ pk: `lko#${OWNER}`, sk: 'lk_cccccccccc', ns: '@', slug: 'same', target: 'https://a.example/old', title: null }),
        ],
      },
    },
  });
  rows.set('lk#@|taken', { pk: 'lk#@', sk: 'taken', owner: 'someone-else', id: 'lk_zzzzzzzzzz' });
  rows.set(`lko#${OWNER}|lk_cccccccccc`, { pk: `lko#${OWNER}`, sk: 'lk_cccccccccc', ns: '@', slug: 'same', target: 'https://a.example/new', title: null, clicks: 9 });
  rows.set('lk#@|same', { pk: 'lk#@', sk: 'same', owner: OWNER, id: 'lk_cccccccccc' });
  const res = await call('POST', '/backups/2026-12-07/restore', { collection: 'links' });
  assert.equal(res.status, 200);
  assert.equal(res.body.restored, 2);
  assert.match(res.body.skipped[0], /taken: someone else uses this slug/);
  assert.equal(rows.get(`lko#${OWNER}|lk_aaaaaaaaaa`).clicks, 0);
  assert.equal(rows.get('lk#@|docs').owner, OWNER);
  assert.equal(objects.get('links/s/docs').redirect, 'https://a.example/docs');
  assert.equal(rows.get(`lko#${OWNER}|lk_cccccccccc`).target, 'https://a.example/old', 'changed link goes back');
  assert.equal(rows.get(`lko#${OWNER}|lk_cccccccccc`).clicks, 9, 'its clicks stay');
  assert.equal(rows.get('lk#@|taken').owner, 'someone-else');
});

test('restoring monitors brings deleted ones back as pending, within the plan', async () => {
  writeSnapshot('daily', '2026-12-07', {
    collections: {
      monitors: {
        kind: 'monitors',
        items: [
          M({ pk: 'mon#all', sk: 'm1', owner: OWNER, url: 'https://a.example', status: 'down', fails: 9 }),
          M({ pk: `mpage#${OWNER}`, sk: 'status', title: 'Status', monitors: ['m1'] }),
          M({ pk: 'mslug#status', sk: 'p', owner: OWNER }),
        ],
      },
    },
  });
  let res = await call('POST', '/backups/2026-12-07/restore', { collection: 'monitors' });
  assert.equal(res.body.restored, 2);
  assert.equal(rows.get('mon#all|m1').status, 'pending');
  assert.equal(rows.get('mon#all|m1').fails, 0);
  assert.equal(rows.get('mslug#status|p').owner, OWNER);
  // Already full on the plan: nothing changes.
  rows.delete('mon#all|m1');
  for (let i = 0; i < 10; i++) rows.set(`mon#all|x${i}`, { pk: 'mon#all', sk: `x${i}`, owner: OWNER });
  res = await call('POST', '/backups/2026-12-07/restore', { collection: 'monitors' });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /over your plan’s 10/);
});

test('restoring files copies the backed-up version back from the mirror, leaving unchanged and newer files alone', async () => {
  writeSnapshot('daily', '2026-12-07', {
    collections: {},
    files: [{ bucket: 'photos', key: 'a b.jpg', size: 3, etag: 'e1' }, { bucket: 'photos', key: 'same.jpg', size: 1, etag: 's1' }, { bucket: 'docs', key: 'lost.pdf', size: 1, etag: 'l1' }],
  });
  objects.set(`objects/${OWNER}/photos/a b.jpg`, { etag: 'e2' }); // changed since
  objects.set(`objects/${OWNER}/photos/same.jpg`, { etag: 's1' });
  objects.set(`objects/${OWNER}/photos/new.jpg`, { etag: 'n1' });
  versions[`objects/${OWNER}/photos/a b.jpg`] = [{ VersionId: 'v-new', ETag: '"e2"', LastModified: '2026-12-08T01:00:00Z' }, { VersionId: 'v old', ETag: '"e1"', LastModified: '2026-12-06T01:00:00Z' }];
  let res = await call('POST', '/backups/2026-12-07/restore', { collection: 'files:photos' });
  assert.equal(res.status, 200);
  assert.equal(res.body.restored, 1);
  assert.equal(objects.get(`objects/${OWNER}/photos/a b.jpg`).etag, 'e1');
  assert.ok(objects.has(`objects/${OWNER}/photos/new.jpg`));
  const copy = s3Calls.find(([k]) => k === 'CopyObject')[1];
  assert.equal(copy.CopySource, `mirror/objects/${OWNER}/photos/a%20b.jpg?versionId=v%20old`);
  res = await call('POST', '/backups/2026-12-07/restore', { collection: 'files' });
  assert.match(res.body.skipped[0], /docs\/lost\.pdf: not in the backup mirror/);
});

test('Back up now runs Lyr Backup for the account, at most every 10 minutes', async () => {
  let res = await call('POST', '/backups');
  assert.equal(res.status, 201);
  assert.deepEqual(invoked, [{ task: 'account-backup', owner: OWNER }]);
  writeSnapshot('manual', '2026-12-08T11-55', { collections: {}, files: [] });
  res = await call('POST', '/backups');
  assert.equal(res.status, 429);
  assert.match(res.body.error, /Try again in 5 minutes/);
  t = NOW + 6 * 60_000;
  assert.equal((await call('POST', '/backups')).status, 201);
  res = await call('GET', '/backups');
  assert.equal(res.body.nextBackupNowAt, '2026-12-08T12:05:00.000Z');
});

test('helpers', () => {
  assert.deepEqual(readable(M({ a: new Set([1, 2]), b: { c: 'd' } }), unmarshall), { a: [1, 2], b: { c: 'd' } });
  const s = summarize({ id: 'x', kind: 'daily', at: 'a', collections: { links: { kind: 'links', items: [1, 2] } }, files: [] });
  assert.equal(s.collections[0].label, 'Short links');
});
