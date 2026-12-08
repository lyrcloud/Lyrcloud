// Restore points for every Lyrcloud account's own data (the Backups page, api/functions/account-backups.mjs).
// Lyr Backup (backup.mjs) already copies every table and file each night; this cuts that copy into one small
// file per account, so an account reads and restores only its own things:
//
//   account-daily/<owner>/<YYYY-MM-DD>.json.gz        every night (kept 35 days; the plan decides how many show)
//   account-monthly/<owner>/<YYYY-MM>.json.gz         the 1st of each month (kept 400 days)
//   account-manual/<owner>/<YYYY-MM-DDTHH-MM>.json.gz "Back up now" (the newest MANUAL_KEPT are kept)
//
// Each file: { version, owner, id, kind, at, filesAt, collections: { <name>: { kind, name, items } }, files }
// with the items as raw DynamoDB AttributeValue maps, so nothing (sets, binary) is lost on the way back.
//
// What an account owns, by key (the Functions API's tables, see storage.mjs, links.mjs, monitors.mjs):
//   kv:<namespace>  kv#<owner>#<ns>                              key-value data
//   links           lko#<owner> and lk#<ns> rows with owner      short links and the slugs they hold
//   monitors        mon#all rows with owner, mpage#<owner>, mslug#<slug> rows with owner   uptime monitors and status pages
//   functions       fn#<name> rows with ownerId (Functions table) settings, kept for reference (Rollback restores code)
//   files           <owner>/<bucket>/<key> in the objects bucket  listed with their ETag; the bytes are in the mirror
// Usage counters, rate limits, caches, logs and running workflow state aren't kept: restoring them would be wrong.

export const MANUAL_KEPT = 5;
export const MANUAL_EVERY_MS = 10 * 60 * 1000;
export const FILES_LISTED_MAX = 20_000;

const S = (item, name) => item?.[name]?.S;

// Which account and collection a Functions data-table item belongs to, or null.
export function placeDataItem(item) {
  const pk = S(item, 'pk') || '';
  const owner = S(item, 'owner');
  let m;
  if ((m = /^kv#([^#]+)#(.+)$/.exec(pk))) return { owner: m[1], collection: `kv:${m[2]}`, kind: 'kv', name: m[2] };
  if ((m = /^lko#(.+)$/.exec(pk))) return { owner: m[1], collection: 'links', kind: 'links' };
  if (/^lk#/.test(pk) && owner) return { owner, collection: 'links', kind: 'links' };
  if (pk === 'mon#all' && owner) return { owner, collection: 'monitors', kind: 'monitors' };
  if ((m = /^mpage#(.+)$/.exec(pk))) return { owner: m[1], collection: 'monitors', kind: 'monitors' };
  if (/^mslug#/.test(pk) && owner) return { owner, collection: 'monitors', kind: 'monitors' };
  return null;
}

// fn#<name> rows from the Functions table.
export function placeFunctionItem(item) {
  const pk = S(item, 'pk') || '';
  const owner = S(item, 'ownerId');
  return /^fn#/.test(pk) && owner ? { owner, collection: 'functions', kind: 'functions' } : null;
}

// <owner>/<bucket>/<key> in the objects bucket (not __releases/, the functions' own release archives).
export function placeObject(obj) {
  const m = /^([^/_][^/]*)\/([^/]+)\/(.+)$/.exec(obj.Key || '');
  return m ? { owner: m[1], file: { bucket: m[2], key: m[3], size: obj.Size || 0, etag: String(obj.ETag || '').replace(/"/g, ''), modified: obj.LastModified ? new Date(obj.LastModified).toISOString() : null } } : null;
}

// Every account's restore point from tonight's raw items and the objects bucket's listing.
export function accountSnapshots({ dataItems = [], fnItems = [], objects = [], id, kind, at, filesAt = at, only = null }) {
  const out = new Map();
  const snap = (owner) => {
    if (!out.has(owner)) out.set(owner, { version: 1, owner, id, kind, at, filesAt, collections: {}, files: [] });
    return out.get(owner);
  };
  const add = (place, item) => {
    if (!place || (only && place.owner !== only)) return;
    const s = snap(place.owner);
    (s.collections[place.collection] ||= { kind: place.kind, name: place.name || place.collection, items: [] }).items.push(item);
  };
  for (const item of dataItems) add(placeDataItem(item), item);
  for (const item of fnItems) add(placeFunctionItem(item), item);
  for (const obj of objects) {
    const place = placeObject(obj);
    if (!place || (only && place.owner !== only)) continue;
    const s = snap(place.owner);
    if (s.files.length < FILES_LISTED_MAX) s.files.push(place.file);
  }
  return out;
}

export const countItems = (snapshot) => Object.values(snapshot.collections).reduce((n, c) => n + c.items.length, 0);

// "Back up now" ids: 2026-12-08T09-41 (no colons, so they sit in a URL and an S3 key as they are).
export const manualId = (ms) => new Date(ms).toISOString().slice(0, 16).replace(':', '-');
export const manualIdTime = (id) => Date.parse(`${id.slice(0, 13)}:${id.slice(14, 16)}:00Z`);
