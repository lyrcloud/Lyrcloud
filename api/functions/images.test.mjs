import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import {
  accountHash, formatFor, imageIdError, metadataError, newImageId, originalKey, overageCents, parseVariant, privateAddress, signatureOk, signPath,
} from './images.mjs';
import { createImageService } from './image-service.mjs';
import { createImagesHandler } from './images-handler.mjs';
import * as engine from './image-engine.mjs';
import { makeEnv } from './runtime.mjs';
import { cleanBindings } from './storage.mjs';

test('variants, formats, ids and limits', () => {
  assert.deepEqual(parseVariant('thumbnail')[0], { options: { w: 200, h: 200, fit: 'cover' }, canonical: 'thumbnail', named: true });
  const [v] = parseVariant('height=300,width=400,fit=crop,format=jpg');
  assert.equal(v.canonical, 'w=400,h=300,fit=cover,f=jpeg');
  assert.equal(parseVariant('w=400,f=auto')[0].canonical, 'w=400');
  for (const bad of ['w=0', 'w=5000', 'q=101', 'w=1,w=2', 'size=3', 'rotate=45', 'fit=stretch', 'nope', 'f=auto', '']) assert.ok(parseVariant(bad)[1], bad);
  assert.equal(formatFor({}, 'avif', false), 'avif');
  assert.equal(formatFor({}, 'jpeg', true), 'png');
  assert.equal(formatFor({ f: 'webp' }, 'x', false), 'webp');
  assert.equal(imageIdError('cat_1-a'), null);
  assert.ok(imageIdError('a/b'));
  assert.match(newImageId(), /^[A-Za-z0-9_-]{16}$/);
  assert.equal(accountHash('u1'), accountHash('u1'));
  assert.notEqual(accountHash('u1'), accountHash('u2'));
  assert.equal(overageCents(5_000, 5_000), 0);
  assert.equal(overageCents(5_001, 5_000), 1);
  assert.equal(overageCents(7_000, 5_000), 100);
  assert.equal(metadataError({ alt: 'x' }), null);
  assert.ok(metadataError([1]));
  assert.ok(metadataError({ a: 'x'.repeat(2000) }));
});

test('signed URLs and private addresses', () => {
  const now = 1_000_000;
  const sig = signPath('k', '/i/abc/id/public', now + 60);
  assert.ok(signatureOk('k', '/i/abc/id/public', now + 60, sig, now));
  assert.ok(!signatureOk('k', '/i/abc/id/public', now + 60, sig, now + 61), 'expired');
  assert.ok(!signatureOk('k', '/i/abc/id/small', now + 60, sig, now), 'other variant');
  assert.ok(!signatureOk('other', '/i/abc/id/public', now + 60, sig, now), 'other secret');
  assert.ok(!signatureOk('k', '/i/abc/id/public', 'soon', sig, now));
  for (const ip of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.20.1.1', '192.168.1.1', '100.64.0.1', '::1', 'fd00::1', '::ffff:10.0.0.1']) assert.ok(privateAddress(ip), ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) assert.ok(!privateAddress(ip), ip);
});

test('images binding', async () => {
  assert.deepEqual(cleanBindings({ images: 'IMAGES' })[0], [{ binding: 'IMAGES', type: 'images', name: 'images' }]);
  assert.ok(cleanBindings({ images: 'bad name' })[1]);
  assert.ok(cleanBindings({ images: 'API' }, { API: 'x' })[1], 'clashes with a var');
  const calls = [];
  const env = makeEnv({}, [{ binding: 'IMAGES', type: 'images', name: 'images' }], async (r) => { calls.push(r); return {}; });
  await env.IMAGES.upload(new Uint8Array([1, 2, 3]), { id: 'a' });
  await env.IMAGES.upload('https://example.com/a.png');
  await env.IMAGES.signedUrl('a', { variant: 'small' });
  assert.deepEqual(calls[0], { op: 'images.upload', data: 'AQID', options: { id: 'a' } });
  assert.deepEqual(calls[1], { op: 'images.upload', url: 'https://example.com/a.png', options: {} });
  assert.deepEqual(calls[2], { op: 'images.signedUrl', id: 'a', variant: 'small', expiresIn: 3600 });
});

// ------------------------------------------------------------------ fakes

function fakeDdb() {
  const rows = new Map();
  const id = (t, k) => `${t}|${k.pk}|${k.sk}`;
  const cond = (row, expr, values) => {
    if (!expr) return true;
    if (expr === 'attribute_not_exists(pk)') return !row;
    if (expr.startsWith('attribute_not_exists(images) OR')) return !row || row.images === undefined || row.images < values[':limit'];
    if (expr === 'cents >= :c') return (row?.cents || 0) >= values[':c'];
    throw new Error(`fake: ${expr}`);
  };
  const failed = () => Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' });
  return {
    rows,
    async send(cmd) {
      const input = cmd.input;
      const kind = cmd.constructor.name;
      if (kind === 'GetCommand') return { Item: structuredClone(rows.get(id(input.TableName, input.Key))) };
      if (kind === 'PutCommand') {
        if (!cond(rows.get(id(input.TableName, input.Item)), input.ConditionExpression, input.ExpressionAttributeValues)) throw failed();
        rows.set(id(input.TableName, input.Item), structuredClone(input.Item));
        return {};
      }
      if (kind === 'DeleteCommand') return rows.delete(id(input.TableName, input.Key)), {};
      if (kind === 'QueryCommand') {
        const pk = input.ExpressionAttributeValues[':pk'];
        const items = [...rows.entries()].filter(([k]) => k.startsWith(`${input.TableName}|${pk}|`)).map(([, v]) => structuredClone(v)).sort((a, b) => a.sk.localeCompare(b.sk));
        return { Items: items };
      }
      if (kind === 'UpdateCommand') {
        const key = id(input.TableName, input.Key);
        const row = rows.get(key);
        const values = input.ExpressionAttributeValues || {};
        if (!cond(row, input.ConditionExpression, values)) throw failed();
        const next = { ...(row || input.Key) };
        const names = input.ExpressionAttributeNames || {};
        const expr = input.UpdateExpression;
        const add = /ADD (\w+) (:\w+)/.exec(expr);
        if (add) next[add[1]] = (next[add[1]] || 0) + values[add[2]];
        const set = /SET (.*?)(?: REMOVE (.*))?$/.exec(expr);
        if (set) {
          for (const part of set[1].split(',')) {
            const [l, r] = part.split('=').map((x) => x.trim());
            if (r) next[names[l] || l] = values[r];
          }
          for (const f of (set[2] || '').split(',').map((x) => x.trim()).filter(Boolean)) delete next[f];
        }
        rows.set(key, next);
        return { Attributes: structuredClone(next) };
      }
      throw new Error(`fake ddb: ${kind}`);
    },
  };
}

function fakeS3() {
  const objects = new Map();
  const body = (buf) => ({ transformToByteArray: async () => new Uint8Array(buf) });
  return {
    objects,
    async send(cmd) {
      const i = cmd.input;
      const kind = cmd.constructor.name;
      if (kind === 'PutObjectCommand') return objects.set(i.Key, { body: Buffer.from(i.Body), type: i.ContentType }), {};
      if (kind === 'GetObjectCommand') {
        const o = objects.get(i.Key);
        if (!o) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
        return { Body: body(o.body), ContentType: o.type };
      }
      if (kind === 'DeleteObjectCommand') return objects.delete(i.Key), {};
      if (kind === 'ListObjectsV2Command') return { Contents: [...objects.keys()].filter((k) => k.startsWith(i.Prefix)).map((Key) => ({ Key })) };
      if (kind === 'DeleteObjectsCommand') return i.Delete.Objects.forEach((o) => objects.delete(o.Key)), {};
      throw new Error(`fake s3: ${kind}`);
    },
  };
}

async function setup({ plan = 'launch', credit = 0 } = {}) {
  const ddb = fakeDdb();
  const s3 = fakeS3();
  if (credit) ddb.rows.set('credit|credit#u1|credit', { pk: 'credit#u1', sk: 'credit', cents: credit });
  const invalidations = [];
  const base = {
    ddb, s3, bucket: 'b', dataTable: 'data', creditTable: 'credit', imagesUrl: 'https://img.test', distributionId: 'D1', inspectFunction: 'lyrcloud-images',
    secret: async () => 'secret', planOf: async () => plan, presign: async ({ key, maxBytes }) => ({ url: 'https://b.s3', fields: { key, maxBytes } }),
    cloudfront: { send: async (cmd) => invalidations.push(cmd.input.InvalidationBatch.Paths.Items[0]) },
  };
  const worker = createImageService({ ...base, engine });
  const api = createImageService({
    ...base,
    lambda: { send: async (cmd) => ({ Payload: Buffer.from(JSON.stringify(await worker.inspectUpload(...(({ owner, id }) => [owner, id])(JSON.parse(Buffer.from(cmd.input.Payload)))))) }) },
  });
  const deliver = createImagesHandler({ service: worker, s3, bucket: 'b', secret: async () => 'secret', engine: async () => engine });
  return { ddb, s3, api, worker, deliver, invalidations };
}

const png = (width = 800, height = 600, alpha = false) => sharp({ create: { width, height, channels: alpha ? 4 : 3, background: { r: 200, g: 40, b: 40, alpha: alpha ? 0.5 : 1 } } }).png().toBuffer();
const get = (deliver, path, query = '') => deliver({ rawPath: path, rawQueryString: query, queryStringParameters: Object.fromEntries(new URLSearchParams(query)), requestContext: { http: { method: 'GET' } } });

// ------------------------------------------------------------------ service and delivery

test('upload, deliver variants once, private images, delete', async () => {
  const { s3, api, deliver, invalidations, ddb } = await setup();
  const image = await api.upload('u1', { data: await png(), id: 'red', metadata: { alt: 'Red' } });
  assert.equal(image.status, 'ready');
  assert.equal(image.width, 800);
  assert.equal(image.format, 'png');
  assert.equal(image.urls.thumbnail, `https://img.test/i/${accountHash('u1')}/red/thumbnail`);
  await assert.rejects(api.upload('u1', { data: await png(), id: 'red' }), /already have/);
  await assert.rejects(api.upload('u1', { data: Buffer.from('not an image'), id: 'junk' }), /isn’t an image/);
  assert.ok(!s3.objects.has(originalKey('u1', 'junk')), 'rejected uploads are removed');

  const hash = accountHash('u1');
  const thumb = await get(deliver, `/i/${hash}/red/thumbnail/webp`);
  assert.equal(thumb.statusCode, 200);
  assert.equal(thumb.headers['content-type'], 'image/webp');
  const meta = await sharp(Buffer.from(thumb.body, 'base64')).metadata();
  assert.deepEqual([meta.width, meta.height], [200, 200]);
  assert.ok(s3.objects.has(`i/${hash}/red/thumbnail/webp`), 'saved for the CDN');
  await get(deliver, `/i/${hash}/red/thumbnail/webp`);
  const month = new Date().toISOString().slice(0, 7);
  assert.equal(ddb.rows.get(`data|imgusage#u1|${month}`).transforms, 1, 'made again for free');

  const jpeg = await get(deliver, `/i/${hash}/red/w=100/jpeg`);
  assert.equal(jpeg.headers['content-type'], 'image/jpeg');
  const redirect = await get(deliver, `/i/${hash}/red/width=100,fit=crop/avif`);
  assert.equal(redirect.statusCode, 301);
  assert.equal(redirect.headers.location, `/i/${hash}/red/w=100,fit=cover`);
  assert.equal((await get(deliver, `/i/${hash}/red/w=99999/avif`)).statusCode, 400);
  assert.equal((await get(deliver, `/i/${hash}/nope/public/avif`)).statusCode, 404);
  assert.equal((await get(deliver, `/i/000000000000/red/public/avif`)).statusCode, 404);

  await api.update('u1', 'red', { private: true });
  assert.ok(![...s3.objects.keys()].some((k) => k.startsWith(`i/${hash}/red/`)), 'public copies dropped');
  assert.deepEqual(invalidations, [`/i/${hash}/red/*`]);
  assert.equal((await get(deliver, `/i/${hash}/red/thumbnail/webp`)).statusCode, 403);
  const { url } = await api.signedUrl('u1', 'red', 'height=50', 600);
  const signed = new URL(url);
  assert.equal(signed.pathname, `/i/${hash}/red/h=50`, 'signed in its canonical spelling');
  const ok = await get(deliver, `${signed.pathname}/avif`, signed.search.slice(1));
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['content-type'], 'image/avif');
  assert.ok(s3.objects.has(`p/${hash}/red/h=50/avif`), 'private copies live apart');

  const listed = await api.list('u1');
  assert.deepEqual(listed.images.map((i) => i.id), ['red']);
  assert.equal(listed.images[0].urls, null, 'private images have no public URLs');
  assert.equal((await api.overview('u1', 'launch')).usage.images, 1);
  await api.remove('u1', 'red');
  assert.equal([...s3.objects.keys()].length, 0);
  assert.equal((await api.overview('u1', 'launch')).usage.images, 0);
});

test('direct uploads, plan limits and transform overage', async () => {
  const { s3, api, worker, deliver, ddb } = await setup({ credit: 1 });
  const form = await api.directUpload('u1', { id: 'up' });
  assert.equal(form.fields.key, originalKey('u1', 'up'));
  assert.equal((await api.imageOf('u1', 'up')).status, 'uploading');
  s3.objects.set(originalKey('u1', 'up'), { body: await png(64, 64, true) });
  await createImagesHandler({ service: worker })({ Records: [{ s3: { object: { key: encodeURIComponent(originalKey('u1', 'up')) } } }] });
  const row = await api.imageOf('u1', 'up');
  assert.equal(row.status, 'ready');
  assert.equal(row.hasAlpha, true);
  assert.equal(row.expiresAt, undefined, 'kept once ready');
  // A stray upload to a key nobody asked for is removed.
  s3.objects.set(originalKey('u1', 'stray'), { body: await png(8, 8) });
  assert.ok((await worker.inspectUpload('u1', 'stray')).error);
  assert.ok(!s3.objects.has(originalKey('u1', 'stray')));

  // At the plan's transforms: the next one takes a cent of credit, then falls back to the standard size.
  const month = new Date().toISOString().slice(0, 7);
  ddb.rows.set(`data|imgusage#u1|${month}`, { pk: 'imgusage#u1', sk: month, transforms: 5_000 });
  const hash = accountHash('u1');
  const alpha = await get(deliver, `/i/${hash}/up/w=10/jpeg`);
  assert.equal(alpha.headers['content-type'], 'image/png', 'transparent images stay PNG for old browsers');
  assert.equal(ddb.rows.get('credit|credit#u1|credit').cents, 0);
  assert.equal((await get(deliver, `/i/${hash}/up/w=11/jpeg`)).statusCode, 200, 'that cent covers 20 transforms');
  ddb.rows.get(`data|imgusage#u1|${month}`).transforms = 5_020;
  const fallback = await get(deliver, `/i/${hash}/up/w=12/jpeg`);
  assert.equal(fallback.statusCode, 302);
  assert.equal(fallback.headers.location, `/i/${hash}/up/public`);
  assert.equal(ddb.rows.get(`data|imgusage#u1|${month}`).transforms, 5_020, 'a refused transform isn’t counted');

  // Plan limit on images.
  ddb.rows.set('data|imgusage#u1|count', { pk: 'imgusage#u1', sk: 'count', images: 1_000 });
  await assert.rejects(api.upload('u1', { data: await png(8, 8) }), /1,000 images/);
});

test('routes', async () => {
  const { api } = await setup();
  const json = (statusCode, body) => ({ statusCode, body });
  const error = (statusCode, message) => ({ statusCode, body: { error: message } });
  const parseJson = (e) => (e.body ? JSON.parse(e.body) : null);
  const who = { userId: 'u1', plan: 'launch' };
  const call = (method, path, body) => api.routes({ body: body && JSON.stringify(body), queryStringParameters: {} }, method, path, who, { json, error, parseJson });
  const up = await call('POST', '/images', { data: (await png(40, 30)).toString('base64'), id: 'a' });
  assert.equal(up.body.image.width, 40);
  const all = await call('GET', '/images');
  assert.equal(all.body.images.length, 1);
  assert.equal(all.body.usage.limits.images, 1_000);
  assert.equal((await call('POST', '/images/a', { metadata: { alt: 'A' } })).body.image.metadata.alt, 'A');
  assert.match((await call('POST', '/images/a/signed-url', { variant: 'small' })).body.url, /\/small\?exp=\d+&sig=/);
  await assert.rejects(call('POST', '/images/a/signed-url', { variant: 'huge' }), /Unknown variant/);
  assert.equal((await call('DELETE', '/images/a')).body.deleted, 'a');
  await assert.rejects(call('GET', '/images/a'), /no image a/);
});
