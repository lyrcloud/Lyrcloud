// The Lyrcloud Images Lambda (lyrcloud-images). Three kinds of event:
//   - From the images CDN (Function URL behind CloudFront, after S3 had no copy): make a variant, save it
//     to S3 (so the next request never gets here) and return it. Private images need ?exp=&sig=.
//   - S3 ObjectCreated for o/<owner>/<id> (browser direct uploads): check the image and mark it ready.
//   - { op: 'inspect', owner, id } from the API and platform function, for uploads they just stored.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { createImageService } from './image-service.mjs';
import { originalKey, parseVariant, signatureOk } from './images.mjs';
import { planFor } from '../account/roles.mjs';

const MAX_RESPONSE_BYTES = 5_500_000; // Function URL responses stop at 6 MB (base64 adds a third)
const PUBLIC_CACHE = 'public, max-age=86400, s-maxage=31536000';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const s3 = new S3Client({});
const secrets = new SecretsManagerClient({});
let secret;
const platformSecret = async () => (secret ??= process.env.PLATFORM_SECRET || (await secrets.send(new GetSecretValueCommand({ SecretId: process.env.PLATFORM_SECRET_NAME }))).SecretString);
async function planOf(userId) {
  const profile = (await ddb.send(new GetCommand({ TableName: process.env.USERS_TABLE_NAME, Key: { userId } }))).Item || { userId };
  return planFor(profile);
}

let engine;
const loadEngine = async () => (engine ??= await import('./image-engine.mjs'));

export function createImagesHandler(deps) {
  const service = deps.service;
  const owners = new Map();
  const ownerOf = async (hash) => {
    if (!owners.has(hash)) owners.set(hash, await service.ownerOfHash(hash));
    return owners.get(hash);
  };
  const text = (statusCode, body, cache = 'public, max-age=60') => ({ statusCode, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': cache }, body });
  const redirect = (location, cache) => ({ statusCode: cache ? 301 : 302, headers: { location, 'cache-control': cache || 'no-store' }, body: '' });
  const image = (body, contentType, cache) => ({ statusCode: 200, headers: { 'content-type': contentType, 'cache-control': cache }, body: body.toString('base64'), isBase64Encoded: true });

  async function deliver(event) {
    if (!['GET', 'HEAD'].includes(event.requestContext?.http?.method || 'GET')) return text(405, 'Only GET.');
    const m = /^\/i\/([a-f0-9]{12})\/([A-Za-z0-9_-]{1,64})\/([^/]{1,200})\/(avif|webp|jpeg|x)$/.exec(event.rawPath || '');
    if (!m) return text(404, 'Not found.');
    const [, hash, id, rawVariant, segment] = m;
    const qs = event.rawQueryString ? `?${event.rawQueryString}` : '';
    const owner = await ownerOf(hash);
    if (!owner) return text(404, 'Not found.');
    const row = await service.imageOf(owner, id).catch(() => null);
    if (!row || row.status !== 'ready') return text(404, 'Not found.', 'public, max-age=10');
    const variant = decodeURIComponent(rawVariant);
    const [parsed, problem] = parseVariant(variant);
    if (problem) return text(400, problem);
    if (!parsed.named && parsed.canonical !== variant) return redirect(`/i/${hash}/${id}/${parsed.canonical}${qs}`, 'public, max-age=86400');
    const path = `/i/${hash}/${id}/${variant}`;
    const q = event.queryStringParameters || {};
    let cache = PUBLIC_CACHE;
    if (row.private) {
      if (!signatureOk(await deps.secret(), path, q.exp, q.sig)) return text(403, 'This image is private. Use a signed URL.', 'private, no-store');
      const left = Number(q.exp) - Math.floor(Date.now() / 1000);
      cache = `public, max-age=${Math.max(0, Math.min(left, 3600))}`;
    }
    const objectKey = `${row.private ? 'p' : 'i'}/${hash}/${id}/${variant}/${segment}`;
    if (row.private) {
      const saved = await deps.s3.send(new GetObjectCommand({ Bucket: deps.bucket, Key: objectKey })).catch(() => null);
      if (saved) return image(Buffer.from(await saved.Body.transformToByteArray()), saved.ContentType, cache);
    }
    const variantKey = `${variant}/${segment}`;
    const made = await service.variantMade(owner, id, variantKey);
    if (!made && !(await service.meterTransform(owner))) {
      // Out of transforms and credit: serve the standard size rather than a broken image.
      if (variant !== 'public') return redirect(`/i/${hash}/${id}/public${qs}`);
      return text(402, 'This account’s image transformations are used up.', 'no-store');
    }
    const original = await deps.s3.send(new GetObjectCommand({ Bucket: deps.bucket, Key: originalKey(owner, id) }));
    const out = await (await deps.engine()).transform(Buffer.from(await original.Body.transformToByteArray()), parsed.options, segment);
    if (out.body.length > MAX_RESPONSE_BYTES) return text(413, 'That variant is over 5 MB. Ask for a smaller size or a lower quality.');
    await deps.s3.send(new PutObjectCommand({ Bucket: deps.bucket, Key: objectKey, Body: out.body, ContentType: out.contentType, CacheControl: row.private ? 'private, no-store' : PUBLIC_CACHE }));
    if (!made) await service.rememberVariant(owner, id, variantKey);
    return image(out.body, out.contentType, cache);
  }

  return async (event) => {
    if (event?.op === 'inspect') return service.inspectUpload(event.owner, event.id).catch((err) => ({ error: err.message }));
    if (Array.isArray(event?.Records)) {
      for (const record of event.Records) {
        const key = decodeURIComponent(String(record.s3?.object?.key || '').replace(/\+/g, ' '));
        const [, owner, id] = /^o\/([^/]+)\/([^/]+)$/.exec(key) || [];
        if (owner && id) console.log('Inspected', key, JSON.stringify(await service.inspectUpload(owner, id)));
      }
      return { ok: true };
    }
    try {
      return await deliver(event);
    } catch (err) {
      console.error('Image delivery failed', event?.rawPath, err);
      return text(500, 'Lyrcloud couldn’t make that image. Try again.', 'no-store');
    }
  };
}

const service = createImageService({
  ddb, s3, bucket: process.env.IMAGES_BUCKET, dataTable: process.env.DATA_TABLE_NAME, creditTable: process.env.CREDIT_TABLE_NAME,
  imagesUrl: process.env.IMAGES_URL, secret: platformSecret, planOf,
  engine: { inspect: async (buffer) => (await loadEngine()).inspect(buffer) },
});
export const handler = createImagesHandler({ service, s3, bucket: process.env.IMAGES_BUCKET, secret: platformSecret, engine: loadEngine });
