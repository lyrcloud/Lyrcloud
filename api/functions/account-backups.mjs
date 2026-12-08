// Backups for every Lyrcloud account (the Backups page and `lyrcloud backups`). Lyr Backup writes one restore
// point per account each night, plus "Back up now" ones (api/backup/accounts.mjs); this reads and restores them.
//
//   GET  /backups                      the restore points the plan reaches, and when "Back up now" works again
//   POST /backups                      back up now (once every 10 minutes; the newest 5 are kept)
//   GET  /backups/{id}                 what that point holds; ?download=1 for all of it as readable JSON
//   POST /backups/{id}/restore         { collection: "kv:<namespace>" | "links" | "monitors" | "files" | "files:<bucket>" }
//
// What a restore does:
//   kv:<ns>    the namespace becomes exactly what it was: keys added since go, changed and deleted ones come back
//   links      links deleted since come back (redirects too) and changed ones go back to their old target; links
//              made since stay. A slug someone else has taken since, or a domain no longer yours, is skipped
//   monitors   monitors and status pages deleted since come back (checks start again); the rest stay as they are
//   files      files deleted or changed since come back from the backup mirror; files added since stay
// Plan limits still hold: a restore that would go past them stops and says so.
import { gunzipSync } from 'node:zlib';
import { keepFor, restorePoints } from '../domains/site-backups.mjs';
import { linkLimitsFor, objectKey } from './links.mjs';
import { monitorLimitsFor } from './monitors.mjs';

export const MANUAL_KEPT = 5;
export const MANUAL_EVERY_MS = 10 * 60 * 1000;
export const DOWNLOAD_MAX_BYTES = 5 * 1024 * 1024; // under Lambda's 6 MB response
export const FILES_PER_RESTORE = 300;
const ID_RE = /^(\d{4}-\d{2}-\d{2}|\d{4}-\d{2}|\d{4}-\d{2}-\d{2}T\d{2}-\d{2})$/;
const manualTime = (id) => Date.parse(`${id.slice(0, 13)}:${id.slice(14, 16)}:00Z`);

export class BackupError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// The restore points an account can see: its plan's nightly and monthly ones, and its manual ones.
export function accountPoints(keys, plan, nowMs = Date.now()) {
  const under = (prefix) => keys.filter((k) => k.includes(`/${prefix}/`) || k.startsWith(`${prefix}/`));
  const idOf = (key) => key.split('/').pop().replace(/\.json\.gz$/, '');
  const manual = under('account-manual').map(idOf).filter((id) => ID_RE.test(id) && id.includes('T')).sort().reverse().slice(0, MANUAL_KEPT)
    .map((id) => ({ id, kind: 'manual', at: new Date(manualTime(id)).toISOString() }));
  const scheduled = restorePoints(under('account-daily'), under('account-monthly'), plan, nowMs)
    .map((p) => ({ ...p, at: p.kind === 'daily' ? `${p.id}T03:30:00.000Z` : `${p.id}-01T03:30:00.000Z` }));
  return [...manual, ...scheduled].sort((a, b) => b.at.localeCompare(a.at));
}

export const keyFor = (owner, point) => `account-${point.kind}/${owner}/${point.id}.json.gz`;

// JSON for people: DynamoDB values as plain values (sets as lists, binary as base64).
export function readable(raw, unmarshall) {
  const plain = (v) => (v instanceof Set ? [...v].map(plain)
    : v instanceof Uint8Array ? { base64: Buffer.from(v).toString('base64') }
      : Array.isArray(v) ? v.map(plain)
        : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v);
  return plain(unmarshall(raw));
}

const LABELS = { links: 'Short links', monitors: 'Uptime monitors and status pages', functions: 'Edge Function settings' };
export function summarize(snap) {
  const collections = Object.entries(snap.collections || {}).map(([name, c]) => ({
    name, kind: c.kind, label: c.kind === 'kv' ? `Key-value namespace “${c.name}”` : LABELS[c.kind] || name, count: c.items.length,
    restorable: c.kind !== 'functions',
    note: c.kind === 'functions' ? 'Kept for reference. Use Rollback on a function to put earlier code and settings back.' : null,
  }));
  const buckets = {};
  for (const f of snap.files || []) {
    const b = (buckets[f.bucket] ||= { name: f.bucket, count: 0, bytes: 0 });
    b.count += 1;
    b.bytes += f.size || 0;
  }
  return { id: snap.id, kind: snap.kind, at: snap.at, collections, files: { count: (snap.files || []).length, buckets: Object.values(buckets) } };
}

// deps: { ddb, s3, lambda, unmarshall, commands: { Query, Put, Delete, Get, ListObjectsV2, GetObject, ListObjectVersions,
//         CopyObject, PutObject, Invoke }, snapshotBucket, mirrorBucket, objectsBucket, linksBucket, dataTable,
//         backupFunction, planOf(owner), now }
export function createAccountBackups(deps) {
  const { ddb, s3, lambda, unmarshall, commands: C, snapshotBucket, mirrorBucket, objectsBucket, linksBucket, dataTable, backupFunction, planOf, now = Date.now } = deps;

  async function listKeys(Prefix) {
    const keys = [];
    let ContinuationToken;
    do {
      const page = await s3.send(new C.ListObjectsV2({ Bucket: snapshotBucket, Prefix, ContinuationToken }));
      keys.push(...(page.Contents || []).map((o) => o.Key));
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (ContinuationToken);
    return keys;
  }

  async function points(owner, plan) {
    const keys = (await Promise.all(['account-daily', 'account-monthly', 'account-manual'].map((p) => listKeys(`${p}/${owner}/`)))).flat();
    return accountPoints(keys, plan, now());
  }

  async function load(owner, plan, id) {
    if (!ID_RE.test(id)) throw new BackupError(404, 'There’s no backup with that name.');
    const point = (await points(owner, plan)).find((p) => p.id === id);
    if (!point) throw new BackupError(404, `There’s no backup from ${id} that your plan keeps.`);
    const res = await s3.send(new C.GetObject({ Bucket: snapshotBucket, Key: keyFor(owner, point) }));
    const snap = JSON.parse(gunzipSync(Buffer.from(await res.Body.transformToByteArray())).toString());
    if (snap.owner !== owner) throw new BackupError(404, 'There’s no backup with that name.');
    return snap;
  }

  async function queryAll(input) {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(new C.Query({ TableName: dataTable, ...input, ExclusiveStartKey }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }
  const get = async (pk, sk) => (await ddb.send(new C.Get({ TableName: dataTable, Key: { pk, sk } }))).Item || null;
  const put = (Item) => ddb.send(new C.Put({ TableName: dataTable, Item }));
  const del = (pk, sk) => ddb.send(new C.Delete({ TableName: dataTable, Key: { pk, sk } }));
  const items = (snap, name) => (snap.collections?.[name]?.items || []).map((raw) => unmarshall(raw));

  async function restoreKv(owner, snap, name) {
    const ns = name.slice(3);
    const pk = `kv#${owner}#${ns}`;
    const nowSec = Math.floor(now() / 1000);
    const then = items(snap, name).filter((it) => it.pk === pk && !(it.expiresAt && it.expiresAt < nowSec));
    const keep = new Set(then.map((it) => it.sk));
    const current = await queryAll({ KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk }, ProjectionExpression: 'pk, sk' });
    let removed = 0;
    for (const row of current) {
      if (!keep.has(row.sk)) {
        await del(row.pk, row.sk);
        removed += 1;
      }
    }
    for (const it of then) await put(it);
    return { restored: then.length, removed, skipped: [] };
  }

  async function restoreLinks(owner, plan, snap) {
    const rows = items(snap, 'links');
    const links = rows.filter((r) => r.pk === `lko#${owner}`);
    const current = await queryAll({ KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': `lko#${owner}` } });
    const have = new Map(current.map((r) => [r.sk, r]));
    const missing = links.filter((l) => !have.has(l.sk));
    const limit = linkLimitsFor(plan).links;
    if (current.length + missing.length > limit) throw new BackupError(409, `That would make ${current.length + missing.length} links, over your plan’s ${limit.toLocaleString()}. Delete some first, or move to a bigger plan.`);
    const skipped = [];
    let restored = 0;
    for (const link of links) {
      const live = have.get(link.sk);
      if (live && live.target === link.target && live.title === link.title) continue;
      if (link.ns !== '@') {
        const domain = await get(`lkdomain#${link.ns}`, 'd');
        if (domain?.owner !== owner) { skipped.push(`${link.ns}/${link.slug}: ${link.ns} isn’t one of your link domains any more`); continue; }
      }
      const slug = await get(`lk#${link.ns}`, link.slug);
      if (slug && slug.owner !== owner) { skipped.push(`${link.ns === '@' ? '' : `${link.ns}/`}${link.slug}: someone else uses this slug now`); continue; }
      await put({ pk: `lk#${link.ns}`, sk: link.slug, owner, id: link.sk });
      await put(live ? { ...live, target: link.target, title: link.title ?? null } : { ...link, clicks: 0 });
      if (linksBucket) await s3.send(new C.PutObject({ Bucket: linksBucket, Key: objectKey(link.ns, link.slug), Body: '', ContentType: 'text/plain', WebsiteRedirectLocation: link.target }));
      restored += 1;
    }
    return { restored, removed: 0, skipped };
  }

  async function restoreMonitors(owner, plan, snap) {
    const rows = items(snap, 'monitors');
    const monitorsThen = rows.filter((r) => r.pk === 'mon#all' && r.owner === owner);
    const pagesThen = rows.filter((r) => r.pk === `mpage#${owner}`);
    const allNow = await queryAll({ KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': 'mon#all' }, ProjectionExpression: 'pk, sk, #o', ExpressionAttributeNames: { '#o': 'owner' } });
    const mineNow = allNow.filter((r) => r.owner === owner);
    const haveIds = new Set(allNow.map((r) => r.sk));
    const missing = monitorsThen.filter((m) => !haveIds.has(m.sk));
    const pagesNow = await queryAll({ KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': `mpage#${owner}` } });
    const havePages = new Set(pagesNow.map((p) => p.sk));
    const missingPages = pagesThen.filter((p) => !havePages.has(p.sk));
    const limits = monitorLimitsFor(plan);
    if (mineNow.length + missing.length > limits.monitors) throw new BackupError(409, `That would make ${mineNow.length + missing.length} monitors, over your plan’s ${limits.monitors}. Delete some first, or move to a bigger plan.`);
    if (pagesNow.length + missingPages.length > limits.pages) throw new BackupError(409, `That would make ${pagesNow.length + missingPages.length} status pages, over your plan’s ${limits.pages}.`);
    const at = new Date(now()).toISOString();
    for (const m of missing) await put({ ...m, status: 'pending', fails: 0, since: at, lastError: null });
    const skipped = [];
    let pages = 0;
    for (const page of missingPages) {
      const slug = await get(`mslug#${page.sk}`, 'p');
      if (slug && slug.owner !== owner) { skipped.push(`status page ${page.sk}: someone else uses this address now`); continue; }
      await put({ pk: `mslug#${page.sk}`, sk: 'p', owner });
      await put(page);
      pages += 1;
    }
    return { restored: missing.length + pages, removed: 0, skipped };
  }

  // The mirror keeps every version of a file for 35 days; the one with the backed-up ETag is the file as it was.
  async function restoreFiles(owner, snap, bucket) {
    if (!mirrorBucket || !objectsBucket) throw new BackupError(503, 'File backups aren’t set up yet.');
    const wanted = (snap.files || []).filter((f) => !bucket || f.bucket === bucket);
    if (bucket && !wanted.length) throw new BackupError(404, `This backup has no files in ${bucket}.`);
    const current = new Map();
    let ContinuationToken;
    do {
      const page = await s3.send(new C.ListObjectsV2({ Bucket: objectsBucket, Prefix: `${owner}/${bucket ? `${bucket}/` : ''}`, ContinuationToken }));
      for (const o of page.Contents || []) current.set(o.Key, String(o.ETag || '').replace(/"/g, ''));
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (ContinuationToken);
    const todo = wanted.filter((f) => current.get(`${owner}/${f.bucket}/${f.key}`) !== f.etag);
    const skipped = [];
    let restored = 0;
    for (const f of todo.slice(0, FILES_PER_RESTORE)) {
      const Key = `${owner}/${f.bucket}/${f.key}`;
      const mirrorKey = `${objectsBucket}/${Key}`;
      const { Versions = [] } = await s3.send(new C.ListObjectVersions({ Bucket: mirrorBucket, Prefix: mirrorKey }));
      const version = Versions.filter((v) => v.Key === mirrorKey && String(v.ETag || '').replace(/"/g, '') === f.etag)
        .sort((a, b) => new Date(b.LastModified) - new Date(a.LastModified))[0];
      if (!version) { skipped.push(`${f.bucket}/${f.key}: not in the backup mirror any more`); continue; }
      await s3.send(new C.CopyObject({
        Bucket: objectsBucket, Key,
        CopySource: `${mirrorBucket}/${mirrorKey.split('/').map(encodeURIComponent).join('/')}?versionId=${encodeURIComponent(version.VersionId)}`,
      }));
      restored += 1;
    }
    return { restored, removed: 0, skipped, more: Math.max(0, todo.length - FILES_PER_RESTORE) };
  }

  async function restore(owner, plan, snap, collection) {
    const name = String(collection || '');
    if (name === 'files' || name.startsWith('files:')) return restoreFiles(owner, snap, name.slice(6) || null);
    if (!snap.collections?.[name]) throw new BackupError(404, `This backup has nothing called ${name || '(nothing)'}.`);
    if (name.startsWith('kv:')) return restoreKv(owner, snap, name);
    if (name === 'links') return restoreLinks(owner, plan, snap);
    if (name === 'monitors') return restoreMonitors(owner, plan, snap);
    throw new BackupError(400, 'Edge Function settings are kept for reference. Use Rollback on the function to put earlier code and settings back.');
  }

  async function backUpNow(owner, plan) {
    if (!backupFunction) throw new BackupError(503, 'Backups aren’t switched on yet.');
    const latest = (await points(owner, plan)).find((p) => p.kind === 'manual');
    const wait = latest ? manualTime(latest.id) + MANUAL_EVERY_MS - now() : 0;
    if (wait > 0) throw new BackupError(429, `You backed up a moment ago. Try again in ${Math.ceil(wait / 60000)} minute${wait > 60000 ? 's' : ''}.`);
    const res = await lambda.send(new C.Invoke({ FunctionName: backupFunction, Payload: Buffer.from(JSON.stringify({ task: 'account-backup', owner })) }));
    const out = JSON.parse(Buffer.from(res.Payload || []).toString() || '{}');
    if (res.FunctionError || !out.id) throw new Error(`account backup failed: ${out.errorMessage || res.FunctionError || 'no id'}`);
    return out;
  }

  async function routes(event, method, path, who, { json, error, parseJson }) {
    const owner = who.userId;
    try {
      const plan = await planOf(owner);
      if (path === '/backups' && method === 'GET') {
        const list = await points(owner, plan);
        const latest = list.find((p) => p.kind === 'manual');
        return json(200, { points: list, plan, keep: { ...keepFor(plan), manual: MANUAL_KEPT }, nextBackupNowAt: latest ? new Date(manualTime(latest.id) + MANUAL_EVERY_MS).toISOString() : null });
      }
      if (path === '/backups' && method === 'POST') return json(201, { point: await backUpNow(owner, plan) });
      const m = /^\/backups\/([0-9T-]+)(\/restore)?$/.exec(path);
      if (!m) return error(404, 'not_found');
      const snap = await load(owner, plan, m[1]);
      if (!m[2] && method === 'GET') {
        if (event.queryStringParameters?.download === '1') {
          const body = {
            lyrcloudBackup: 1, account: owner, id: snap.id, kind: snap.kind, at: snap.at,
            collections: Object.fromEntries(Object.entries(snap.collections).map(([name, c]) => [name, c.items.map((raw) => readable(raw, unmarshall))])),
            files: snap.files,
          };
          const text = JSON.stringify(body);
          if (text.length > DOWNLOAD_MAX_BYTES) return error(413, 'This backup is too big to download here. Restore from it, or ask support for a copy.');
          return { statusCode: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="lyrcloud-backup-${snap.id}.json"` }, body: text };
        }
        return json(200, summarize(snap));
      }
      if (m[2] && method === 'POST') {
        const body = parseJson(event);
        if (!body?.collection) return error(400, 'Send { "collection": "kv:<namespace>" | "links" | "monitors" | "files" }.');
        return json(200, { collection: body.collection, from: snap.id, ...(await restore(owner, plan, snap, body.collection)) });
      }
      return error(404, 'not_found');
    } catch (err) {
      if (err instanceof BackupError) return error(err.status, err.message);
      if (err.name === 'NoSuchKey') return error(404, 'That backup has expired.');
      throw err;
    }
  }

  return { routes, points, load, restore, backUpNow };
}
