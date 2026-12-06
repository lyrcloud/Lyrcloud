// Lyrcloud Images (rules in images.mjs): uploads, records, URLs, deletes and metering. Used by the API
// (/images routes), the platform function (env.IMAGES) and the images Lambda (images-handler.mjs), which
// alone passes an `engine` (sharp) to check uploads and make variants.
//
// Data table rows:
//   img#<owner>             sk <id>          { status, width, height, format, bytes, metadata, private, createdAt }
//   imgacct#<hash>          sk a             { owner } the account behind a delivery URL
//   imgvar#<owner>#<id>     sk <variant>/<f> a variant that was made (made again for free if its object expires)
//   imgusage#<owner>        sk <month>       { transforms, chargedCents }
//   imgusage#<owner>        sk count         { images } ready images, for the plan's limit
import { lookup } from 'node:dns/promises';
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  accountHash, accountKey, countKey, imageIdError, imageKey, imageLimitsFor, imagesPk, MAX_UPLOAD_BYTES, metadataError, NAMED_VARIANTS,
  newImageId, originalKey, overageCents, parseVariant, privateAddress, signPath, usageKey, variantsPk,
} from './images.mjs';
import { StorageError } from './storage.mjs';

const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);
const PENDING_SECONDS = 86_400; // an upload that never arrives is forgotten after a day

// deps: { ddb, s3, lambda?, cloudfront?, bucket, dataTable, creditTable?, imagesUrl, distributionId?, inspectFunction?,
//         secret: async () => string, planOf: async (owner) => plan, presign?: async ({ key, maxBytes, expires }) => { url, fields } }
export function createImageService(deps) {
  const T = () => deps.dataTable;
  const nowIso = () => new Date().toISOString();
  const fail = (status, message) => new StorageError(status, message);
  const get = async (Key) => (await deps.ddb.send(new GetCommand({ TableName: T(), Key, ConsistentRead: true }))).Item;
  const put = (Item, extra = {}) => deps.ddb.send(new PutCommand({ TableName: T(), Item, ...extra }));
  const del = (Key) => deps.ddb.send(new DeleteCommand({ TableName: T(), Key }));
  const add = async (Key, field, n, extra = {}) => (await deps.ddb.send(new UpdateCommand({
    TableName: T(), Key, UpdateExpression: `ADD ${field} :n`, ReturnValues: 'ALL_NEW', ...extra,
    ExpressionAttributeValues: { ':n': n, ...(extra.ExpressionAttributeValues || {}) },
  }))).Attributes;

  const known = new Set();
  async function ensureAccount(owner) {
    const hash = accountHash(owner);
    if (known.has(hash)) return hash;
    await put({ ...accountKey(hash), owner });
    known.add(hash);
    return hash;
  }
  const ownerOfHash = async (hash) => (await get(accountKey(hash)))?.owner || null;

  // ---------------------------------------------------------------- records and URLs

  const base = () => String(deps.imagesUrl || '').replace(/\/$/, '');
  function urlsOf(owner, row) {
    const hash = accountHash(owner);
    const root = `${base()}/i/${hash}/${row.sk}`;
    return Object.fromEntries(Object.keys(NAMED_VARIANTS).map((v) => [v, `${root}/${v}`]));
  }
  const publicImage = (owner, row) => ({
    id: row.sk, status: row.status, width: row.width || null, height: row.height || null, format: row.format || null, bytes: row.bytes || null,
    metadata: row.metadata || null, private: row.private === true, error: row.error || null, createdAt: row.createdAt, readyAt: row.readyAt || null,
    urls: row.status === 'ready' && !row.private ? urlsOf(owner, row) : null,
    base: `${base()}/i/${accountHash(owner)}/${row.sk}/`,
  });

  async function imageOf(owner, id) {
    const problem = imageIdError(id);
    if (problem) throw fail(400, problem);
    const row = await get(imageKey(owner, id));
    if (!row) throw fail(404, `You have no image ${id}.`);
    return row;
  }

  // A signed URL for a private image (or any image): valid for `expiresIn` seconds.
  async function signedUrl(owner, id, variant = 'public', expiresIn = 3600) {
    const row = await imageOf(owner, id);
    if (!Number.isInteger(expiresIn) || expiresIn < 60 || expiresIn > 7 * 86_400) throw fail(400, 'expiresIn must be 60 seconds to 7 days.');
    const [parsed, problem] = parseVariant(String(variant));
    if (problem) throw fail(400, problem);
    const path = `/i/${accountHash(owner)}/${row.sk}/${parsed.canonical}`;
    const exp = Math.floor(Date.now() / 1000) + expiresIn;
    return { url: `${base()}${path}?exp=${exp}&sig=${signPath(await deps.secret(), path, exp)}`, expiresAt: new Date(exp * 1000).toISOString() };
  }

  // ---------------------------------------------------------------- uploads

  async function roomFor(owner) {
    const limit = imageLimitsFor(await deps.planOf(owner)).images;
    const count = (await get(countKey(owner)))?.images || 0;
    if (count >= limit) throw fail(403, `Your plan includes ${limit.toLocaleString('en-US')} images. Delete some, or upgrade your plan.`);
  }

  async function newRecord(owner, options) {
    const id = options.id === undefined || options.id === null ? newImageId() : options.id;
    const problem = imageIdError(id) || metadataError(options.metadata);
    if (problem) throw fail(400, problem);
    if (options.private !== undefined && typeof options.private !== 'boolean') throw fail(400, 'private must be true or false.');
    await roomFor(owner);
    await ensureAccount(owner);
    const row = {
      ...imageKey(owner, id), status: 'uploading', metadata: options.metadata ?? null, private: options.private === true,
      createdAt: nowIso(), expiresAt: Math.floor(Date.now() / 1000) + PENDING_SECONDS,
    };
    try {
      await put(row, { ConditionExpression: 'attribute_not_exists(pk)' });
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') throw fail(409, `You already have an image ${id}. Delete it first, or pick another id.`);
      throw err;
    }
    return row;
  }

  // Bytes from a URL: https only, never an address inside a network, at most 20 MB.
  async function fetchImage(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw fail(400, 'That isn’t a URL.');
    }
    if (parsed.protocol !== 'https:') throw fail(400, 'Image URLs must start with https://.');
    const addresses = await lookup(parsed.hostname, { all: true }).catch(() => []);
    if (!addresses.length) throw fail(400, `Couldn’t find ${parsed.hostname}.`);
    if (addresses.some((a) => privateAddress(a.address))) throw fail(400, 'That address isn’t reachable from Lyrcloud.');
    const res = await (deps.fetch || fetch)(parsed, { redirect: 'error', signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (!res || !res.ok) throw fail(400, `Couldn’t download the image (${res ? res.status : 'no answer'}).`);
    if (Number(res.headers.get('content-length') || 0) > MAX_UPLOAD_BYTES) throw fail(413, 'Images can be at most 20 MB.');
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > MAX_UPLOAD_BYTES) throw fail(413, 'Images can be at most 20 MB.');
    return body;
  }

  // { data: Buffer } or { url }, plus { id?, metadata?, private? } -> the image, checked and ready.
  async function upload(owner, options = {}) {
    let data = options.data;
    if (!data && options.url) data = await fetchImage(options.url);
    if (!data?.length) throw fail(400, 'Send the image as data (base64) or a url.');
    if (data.length > MAX_UPLOAD_BYTES) throw fail(413, 'Images can be at most 20 MB.');
    const row = await newRecord(owner, options);
    await deps.s3.send(new PutObjectCommand({ Bucket: deps.bucket, Key: originalKey(owner, row.sk), Body: data }));
    // Checked by the images Lambda now (an S3 event would also get there, a moment later).
    const out = await deps.lambda.send(new InvokeCommand({ FunctionName: deps.inspectFunction, Payload: Buffer.from(JSON.stringify({ op: 'inspect', owner, id: row.sk })) }));
    const result = JSON.parse(Buffer.from(out.Payload || []).toString() || '{}');
    if (out.FunctionError || result.error) throw fail(400, result.error || 'Lyrcloud couldn’t read that image.');
    return publicImage(owner, await get(imageKey(owner, row.sk)));
  }

  // A one-time form the browser posts the file to (straight to storage, up to 20 MB).
  async function directUpload(owner, options = {}) {
    const row = await newRecord(owner, options);
    const form = await deps.presign({ key: originalKey(owner, row.sk), maxBytes: MAX_UPLOAD_BYTES, expires: 1800 });
    return { id: row.sk, uploadURL: form.url, fields: form.fields, expiresAt: new Date(Date.now() + 1800_000).toISOString() };
  }

  // Called by the images Lambda (with deps.engine) when an original lands: check it and mark it ready.
  async function inspectUpload(owner, id) {
    const row = await get(imageKey(owner, id));
    const key = originalKey(owner, id);
    if (!row) {
      await deps.s3.send(new DeleteObjectCommand({ Bucket: deps.bucket, Key: key }));
      return { error: 'No upload was expected here.' };
    }
    if (row.status === 'ready') return { ok: true };
    const object = await deps.s3.send(new GetObjectCommand({ Bucket: deps.bucket, Key: key })).catch(() => null);
    if (!object) return { error: 'The upload hasn’t arrived yet.' };
    const body = Buffer.from(await object.Body.transformToByteArray());
    const reject = async (message) => {
      await deps.s3.send(new DeleteObjectCommand({ Bucket: deps.bucket, Key: key }));
      await del(imageKey(owner, id));
      return { error: message };
    };
    if (body.length > MAX_UPLOAD_BYTES) return reject('Images can be at most 20 MB.');
    let info;
    try {
      info = await deps.engine.inspect(body);
    } catch (err) {
      return reject(err.message);
    }
    const limit = imageLimitsFor(await deps.planOf(owner)).images;
    try {
      await add(countKey(owner), 'images', 1, { ConditionExpression: 'attribute_not_exists(images) OR images < :limit', ExpressionAttributeValues: { ':limit': limit } });
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return reject(`Your plan includes ${limit.toLocaleString('en-US')} images. Delete some, or upgrade your plan.`);
      throw err;
    }
    await deps.ddb.send(new UpdateCommand({
      TableName: T(), Key: imageKey(owner, id),
      UpdateExpression: 'SET #s = :s, width = :w, height = :h, #f = :f, bytes = :b, hasAlpha = :a, animated = :an, readyAt = :t REMOVE expiresAt',
      ExpressionAttributeNames: { '#s': 'status', '#f': 'format' },
      ExpressionAttributeValues: { ':s': 'ready', ':w': info.width, ':h': info.height, ':f': info.format, ':b': body.length, ':a': info.hasAlpha, ':an': info.animated, ':t': nowIso() },
    }));
    return { ok: true, ...info };
  }

  // ---------------------------------------------------------------- variants (images Lambda)

  // Counts a first-time variant; false when it's past the plan and credit can't cover it.
  async function meterTransform(owner) {
    const limits = imageLimitsFor(await deps.planOf(owner));
    const usage = await add(usageKey(owner, monthOf()), 'transforms', 1);
    const owed = overageCents(usage.transforms, limits.transforms) - (usage.chargedCents || 0);
    if (owed <= 0) return true;
    if (deps.creditTable) {
      try {
        await deps.ddb.send(new UpdateCommand({
          TableName: deps.creditTable, Key: { pk: `credit#${owner}`, sk: 'credit' }, UpdateExpression: 'ADD cents :neg SET updatedAt = :t', ConditionExpression: 'cents >= :c',
          ExpressionAttributeValues: { ':neg': -owed, ':c': owed, ':t': nowIso() },
        }));
        await add(usageKey(owner, monthOf()), 'chargedCents', owed);
        return true;
      } catch (err) {
        if (err.name !== 'ConditionalCheckFailedException') throw err;
      }
    }
    await add(usageKey(owner, monthOf()), 'transforms', -1);
    return false;
  }
  const variantMade = async (owner, id, key) => Boolean(await get({ pk: variantsPk(owner, id), sk: key }));
  const rememberVariant = (owner, id, key) => put({ pk: variantsPk(owner, id), sk: key, at: nowIso() });

  // ---------------------------------------------------------------- managing

  async function list(owner, { cursor, limit = 50 } = {}) {
    const page = await deps.ddb.send(new QueryCommand({
      TableName: T(), KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': imagesPk(owner) }, Limit: Math.min(Math.max(1, Number(limit) || 50), 100),
      ...(cursor ? { ExclusiveStartKey: { pk: imagesPk(owner), sk: String(cursor) } } : {}),
    }));
    return { images: (page.Items || []).map((row) => publicImage(owner, row)), cursor: page.LastEvaluatedKey?.sk || null };
  }

  async function update(owner, id, changes = {}) {
    const row = await imageOf(owner, id);
    const problem = metadataError(changes.metadata);
    if (problem) throw fail(400, problem);
    if (changes.private !== undefined && typeof changes.private !== 'boolean') throw fail(400, 'private must be true or false.');
    const next = { ...row, ...(changes.metadata !== undefined ? { metadata: changes.metadata } : {}), ...(changes.private !== undefined ? { private: changes.private } : {}) };
    await put(next);
    // Going private: public copies that were already made must go, and the CDN must forget them.
    if (changes.private === true && !row.private) await dropVariants(owner, id);
    return publicImage(owner, next);
  }

  async function dropVariants(owner, id) {
    const hash = accountHash(owner);
    for (const prefix of [`i/${hash}/${id}/`, `p/${hash}/${id}/`]) {
      let ContinuationToken;
      do {
        const page = await deps.s3.send(new ListObjectsV2Command({ Bucket: deps.bucket, Prefix: prefix, ContinuationToken }));
        const keys = (page.Contents || []).map((o) => ({ Key: o.Key }));
        if (keys.length) await deps.s3.send(new DeleteObjectsCommand({ Bucket: deps.bucket, Delete: { Objects: keys, Quiet: true } }));
        ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (ContinuationToken);
    }
    const { Items = [] } = await deps.ddb.send(new QueryCommand({ TableName: T(), KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': variantsPk(owner, id) } }));
    for (const item of Items) await del({ pk: item.pk, sk: item.sk });
    if (deps.cloudfront && deps.distributionId) {
      await deps.cloudfront.send(new CreateInvalidationCommand({
        DistributionId: deps.distributionId,
        InvalidationBatch: { CallerReference: `${hash}-${id}-${Date.now()}`, Paths: { Quantity: 1, Items: [`/i/${hash}/${id}/*`] } },
      })).catch((err) => console.warn('Invalidation failed', err?.name));
    }
  }

  async function remove(owner, id) {
    const row = await imageOf(owner, id);
    await deps.s3.send(new DeleteObjectCommand({ Bucket: deps.bucket, Key: originalKey(owner, id) }));
    await dropVariants(owner, id);
    await del(imageKey(owner, id));
    if (row.status === 'ready') await add(countKey(owner), 'images', -1);
    return { deleted: id };
  }

  async function overview(owner, plan) {
    const [count, usage] = await Promise.all([get(countKey(owner)), get(usageKey(owner, monthOf()))]);
    return {
      deliveryUrl: `${base()}/i/${accountHash(owner)}/`, variants: Object.keys(NAMED_VARIANTS),
      usage: { month: monthOf(), images: count?.images || 0, transforms: usage?.transforms || 0, chargedCents: usage?.chargedCents || 0, limits: imageLimitsFor(plan) },
      plan,
    };
  }

  // env.IMAGES ops from functions.
  async function perform(owner, request) {
    const { op } = request;
    if (op === 'images.upload') {
      const options = request.options || {};
      const data = typeof request.data === 'string' ? Buffer.from(request.data, 'base64') : null;
      return upload(owner, { ...options, data, url: request.url });
    }
    if (op === 'images.direct') return directUpload(owner, request.options || {});
    if (op === 'images.get') return publicImage(owner, await imageOf(owner, request.id));
    if (op === 'images.list') return list(owner, request.options || {});
    if (op === 'images.update') return update(owner, request.id, request.changes || {});
    if (op === 'images.delete') return remove(owner, request.id);
    if (op === 'images.signedUrl') return signedUrl(owner, request.id, request.variant || 'public', request.expiresIn ?? 3600);
    throw fail(400, `Unknown images operation ${op}.`);
  }

  // ---------------------------------------------------------------- API routes

  async function routes(event, method, path, who, { json, error, parseJson }) {
    if (!T() || !deps.bucket) return error(503, 'Images aren’t switched on yet.');
    const owner = who.userId;
    const q = event.queryStringParameters || {};
    if (path === '/images' && method === 'GET') return json(200, { ...(await overview(owner, who.plan)), ...(await list(owner, { cursor: q.cursor, limit: q.limit })) });
    if (path === '/images' && method === 'POST') {
      const body = parseJson(event);
      if (!body) return error(400, 'Invalid JSON body.');
      const data = typeof body.data === 'string' ? Buffer.from(body.data, 'base64') : null;
      return json(200, { image: await upload(owner, { data, url: body.url, id: body.id, metadata: body.metadata, private: body.private }) });
    }
    if (path === '/images/direct-upload' && method === 'POST') return json(200, await directUpload(owner, parseJson(event) || {}));
    const match = path.match(/^\/images\/([^/]+)(\/signed-url)?$/);
    if (!match) return error(404, 'not_found');
    const id = decodeURIComponent(match[1]);
    if (match[2] && method === 'POST') {
      const body = parseJson(event) || {};
      return json(200, await signedUrl(owner, id, body.variant || 'public', body.expiresIn ?? 3600));
    }
    if (method === 'GET') return json(200, { image: publicImage(owner, await imageOf(owner, id)) });
    if (method === 'POST') return json(200, { image: await update(owner, id, parseJson(event) || {}) });
    if (method === 'DELETE') return json(200, await remove(owner, id));
    return error(404, 'not_found');
  }

  return {
    upload, directUpload, inspectUpload, list, update, remove, signedUrl, overview, perform, routes,
    ownerOfHash, imageOf, meterTransform, variantMade, rememberVariant, publicImage,
  };
}
