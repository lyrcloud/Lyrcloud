// Lyr Backup: one nightly run that keeps copies of everything Lyr's products and Lyrcloud's customers keep in
// this AWS account, in two private buckets (infra/aws/backups.yml):
//
//   SNAPSHOT_BUCKET (no versioning; lifecycle by prefix)
//     daily/<day>/manifest.json                    what the run saved, with counts and sizes
//     daily/<day>/dynamodb/<table>.jsonl.gz        every item of every table, one per line in DynamoDB's own JSON
//                                                  ({"pk":{"S":…}}), so sets and binary values come back exactly
//     daily/<day>/cognito/<poolId>.jsonl.gz        every user of every user pool (attributes, status; no passwords:
//                                                  Cognito never gives them out)
//     daily/<day>/route53/<zoneId>.json.gz         every record of every hosted zone
//     monthly/<YYYY-MM>/…                          the first run of each month, copied (kept a year)
//     site-daily/<domain>/<day>.json.gz            one customer site: its settings and its zone's records, read
//     site-monthly/<domain>/<YYYY-MM>.json.gz      by the domains API's restore points (api/domains/backups.mjs)
//
//   MIRROR_BUCKET (versioned; old versions kept 35 days)
//     <bucket>/<key>                               uploaded files (shop images, mail, customer objects), copied
//                                                  when new or changed and deleted when deleted, so any file can
//                                                  be brought back as it was on any of the last 35 days
//
// Daily snapshots are kept 35 days and monthly ones 400 days by the buckets' lifecycle rules, so the run never
// deletes anything itself. Secrets Manager values are deliberately not copied.
import { gzipSync } from 'node:zlib';
import { accountSnapshots, countItems, MANUAL_KEPT, manualId } from './accounts.mjs';

export const dayOf = (date) => new Date(date).toISOString().slice(0, 10);
export const monthOf = (date) => new Date(date).toISOString().slice(0, 7);

// Tables that only hold counters that expire within hours: not worth keeping.
export const SKIP_TABLES = [/rate-limits?$/i];

export const toJsonl = (items) => items.map((item) => JSON.stringify(item)).join('\n') + (items.length ? '\n' : '');
export const gz = (text) => gzipSync(Buffer.from(text));

// The domains table's customer sites: { pk: "site#<domain>", sk: "site", zoneId, ownerId, ... }.
export const sitesIn = (items) => items.filter((item) => typeof item.pk === 'string' && item.pk.startsWith('site#') && item.sk === 'site' && item.zoneId);

// Which mirror changes bring `dest` (list of { Key, LastModified, Size }) in line with `source`.
export function mirrorPlan(source, dest) {
  const have = new Map(dest.map((o) => [o.Key, o]));
  const copy = [];
  for (const o of source) {
    const d = have.get(o.Key);
    if (!d || d.Size !== o.Size || new Date(o.LastModified) > new Date(d.LastModified)) copy.push(o.Key);
    have.delete(o.Key);
  }
  return { copy, remove: [...have.keys()] };
}

// Runs `work` over `list` with at most `limit` at a time.
export async function pool(list, limit, work) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const i = next;
      next += 1;
      await work(list[i], i);
    }
  });
  await Promise.all(runners);
}

// deps: {
//   send: { ddb, cognito, route53, s3 } AWS clients (each .send(command)),
//   commands: { ListTables, Scan, ListUserPools, ListUsers, ListHostedZones, ListResourceRecordSets,
//               PutObject, CopyObject, DeleteObject, ListObjectsV2 } command classes,
//   snapshotBucket, mirrorBucket, mirrorBuckets: [names], sitesTable,
//   accountTables: { functions, data }, objectsBucket   (every account's own restore points, accounts.mjs)
//   notify(subject, text) on failure, now: () => ms
// }
export function createBackup(deps) {
  const { clients, commands: c, snapshotBucket, mirrorBucket, mirrorBuckets = [], sitesTable, now = Date.now, notify = async () => {}, unmarshall = (x) => x } = deps;
  const accountTables = deps.accountTables || {};
  const objectsBucket = deps.objectsBucket || '';

  const put = (Key, Body, ContentType = 'application/gzip') => clients.s3.send(new c.PutObject({ Bucket: snapshotBucket, Key, Body, ContentType }));

  async function listTables() {
    const names = [];
    let ExclusiveStartTableName;
    do {
      const page = await clients.ddb.send(new c.ListTables({ ExclusiveStartTableName }));
      names.push(...(page.TableNames || []));
      ExclusiveStartTableName = page.LastEvaluatedTableName;
    } while (ExclusiveStartTableName);
    return names.filter((name) => !SKIP_TABLES.some((re) => re.test(name)));
  }

  async function scanAll(TableName) {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await clients.ddb.send(new c.Scan({ TableName, ExclusiveStartKey }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }

  async function poolUsers(UserPoolId) {
    const users = [];
    let PaginationToken;
    do {
      const page = await clients.cognito.send(new c.ListUsers({ UserPoolId, PaginationToken, Limit: 60 }));
      users.push(...(page.Users || []));
      PaginationToken = page.PaginationToken;
    } while (PaginationToken);
    return users;
  }

  async function userPools() {
    const pools = [];
    let NextToken;
    do {
      const page = await clients.cognito.send(new c.ListUserPools({ MaxResults: 60, NextToken }));
      pools.push(...(page.UserPools || []));
      NextToken = page.NextToken;
    } while (NextToken);
    return pools;
  }

  async function zones() {
    const list = [];
    let Marker;
    do {
      const page = await clients.route53.send(new c.ListHostedZones({ Marker }));
      list.push(...(page.HostedZones || []));
      Marker = page.IsTruncated ? page.NextMarker : undefined;
    } while (Marker);
    return list.map((z) => ({ id: z.Id.replace('/hostedzone/', ''), name: z.Name.replace(/\.$/, ''), private: z.Config?.PrivateZone === true }));
  }

  async function zoneRecords(HostedZoneId) {
    const records = [];
    let start = {};
    for (;;) {
      const page = await clients.route53.send(new c.ListResourceRecordSets({ HostedZoneId, MaxItems: 300, ...start }));
      records.push(...(page.ResourceRecordSets || []));
      if (!page.IsTruncated) break;
      start = { StartRecordName: page.NextRecordName, StartRecordType: page.NextRecordType, ...(page.NextRecordIdentifier ? { StartRecordIdentifier: page.NextRecordIdentifier } : {}) };
    }
    return records;
  }

  async function listObjects(Bucket, Prefix = '') {
    const out = [];
    let ContinuationToken;
    do {
      const page = await clients.s3.send(new c.ListObjectsV2({ Bucket, Prefix, ContinuationToken }));
      out.push(...(page.Contents || []));
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (ContinuationToken);
    return out;
  }

  // Brings mirror/<bucket>/… in line with the bucket. Stops early near the deadline; the next run carries on.
  async function mirror(bucket, deadline, prefix = '', listed = null) {
    const source = listed || await listObjects(bucket, prefix);
    const dest = (await listObjects(mirrorBucket, `${bucket}/${prefix}`)).map((o) => ({ ...o, Key: o.Key.slice(bucket.length + 1) }));
    const plan = mirrorPlan(source, dest);
    let copied = 0;
    let removed = 0;
    let unfinished = false;
    await pool(plan.copy, 16, async (Key) => {
      if (now() > deadline) return void (unfinished = true);
      await clients.s3.send(new c.CopyObject({ Bucket: mirrorBucket, Key: `${bucket}/${Key}`, CopySource: `${bucket}/${Key.split('/').map(encodeURIComponent).join('/')}` }));
      copied += 1;
    });
    await pool(plan.remove, 16, async (Key) => {
      if (now() > deadline) return void (unfinished = true);
      await clients.s3.send(new c.DeleteObject({ Bucket: mirrorBucket, Key: `${bucket}/${Key}` }));
      removed += 1;
    });
    return { bucket, objects: source.length, bytes: source.reduce((a, o) => a + (o.Size || 0), 0), copied, removed, unfinished };
  }

  async function run({ deadlineMs = 13 * 60_000 } = {}) {
    const started = now();
    const deadline = started + deadlineMs;
    const day = dayOf(started);
    const monthStart = day.endsWith('-01');
    const manifest = { day, startedAt: new Date(started).toISOString(), tables: [], userPools: [], zones: [], sites: [], mirrors: [], errors: [] };
    const saved = [];
    const save = async (key, body) => {
      await put(`daily/${day}/${key}`, body);
      saved.push([key, body]);
    };
    const step = async (label, work) => {
      try {
        await work();
      } catch (err) {
        console.error('backup step failed', label, err);
        manifest.errors.push(`${label}: ${err.name || 'Error'}: ${err.message}`);
      }
    };

    let siteItems = [];
    const accountItems = { functions: [], data: [] };
    for (const table of await listTables()) {
      await step(`table ${table}`, async () => {
        const items = await scanAll(table);
        const body = gz(toJsonl(items));
        await save(`dynamodb/${table}.jsonl.gz`, body);
        manifest.tables.push({ table, items: items.length, bytes: body.length });
        if (table === sitesTable) siteItems = sitesIn(items.map((item) => unmarshall(item)));
        if (table === accountTables.functions) accountItems.functions = items;
        if (table === accountTables.data) accountItems.data = items;
      });
    }
    await step('user pools', async () => {
      for (const p of await userPools()) {
        await step(`user pool ${p.Name}`, async () => {
          const users = await poolUsers(p.Id);
          const body = gz(toJsonl(users));
          await save(`cognito/${p.Id}.jsonl.gz`, body);
          manifest.userPools.push({ id: p.Id, name: p.Name, users: users.length, bytes: body.length });
        });
      }
    });
    const zoneRecordsById = new Map();
    await step('zones', async () => {
      for (const z of (await zones()).filter((zone) => !zone.private)) {
        await step(`zone ${z.name}`, async () => {
          const records = await zoneRecords(z.id);
          zoneRecordsById.set(z.id, records);
          const body = gz(JSON.stringify({ ...z, records }));
          await save(`route53/${z.id}.json.gz`, body);
          manifest.zones.push({ id: z.id, name: z.name, records: records.length });
        });
      }
    });
    // Customers' restore points: one small file per site, so the domains API reads only what it needs.
    for (const site of siteItems) {
      await step(`site ${site.domain}`, async () => {
        const records = zoneRecordsById.get(site.zoneId);
        if (!records) return;
        const body = gz(JSON.stringify({ day, domain: site.domain, ownerId: site.ownerId, site, records }));
        await clients.s3.send(new c.PutObject({ Bucket: snapshotBucket, Key: `site-daily/${site.domain}/${day}.json.gz`, Body: body, ContentType: 'application/gzip' }));
        if (monthStart) await clients.s3.send(new c.PutObject({ Bucket: snapshotBucket, Key: `site-monthly/${site.domain}/${monthOf(started)}.json.gz`, Body: body, ContentType: 'application/gzip' }));
        manifest.sites.push({ domain: site.domain, records: records.length });
      });
    }
    if (monthStart) {
      for (const [key, body] of saved) await step(`monthly ${key}`, () => put(`monthly/${monthOf(started)}/${key}`, body));
    }
    let objectsListing = null;
    if (mirrorBucket) {
      for (const bucket of mirrorBuckets) {
        await step(`mirror ${bucket}`, async () => {
          const listed = bucket === objectsBucket ? (objectsListing = await listObjects(bucket)) : null;
          manifest.mirrors.push(await mirror(bucket, deadline, '', listed));
        });
      }
    }
    // Every account's own restore point, cut from the same copy (after the mirror, so the files are in it).
    manifest.accounts = [];
    if (accountTables.data || accountTables.functions) {
      await step('accounts', async () => {
        const objects = objectsListing || (objectsBucket ? await listObjects(objectsBucket) : []);
        const snaps = accountSnapshots({ dataItems: accountItems.data, fnItems: accountItems.functions, objects, id: day, kind: 'daily', at: new Date(started).toISOString(), filesAt: new Date(now()).toISOString() });
        for (const snap of snaps.values()) {
          await step(`account ${snap.owner}`, async () => {
            const body = gz(JSON.stringify(snap));
            await put(`account-daily/${snap.owner}/${day}.json.gz`, body);
            if (monthStart) await put(`account-monthly/${snap.owner}/${monthOf(started)}.json.gz`, gz(JSON.stringify({ ...snap, id: monthOf(started), kind: 'monthly' })));
            manifest.accounts.push({ owner: snap.owner, items: countItems(snap), files: snap.files.length });
          });
        }
      });
    }
    manifest.finishedAt = new Date(now()).toISOString();
    manifest.seconds = Math.round((now() - started) / 1000);
    await put(`daily/${day}/manifest.json`, JSON.stringify(manifest, null, 2), 'application/json');
    if (monthStart) await put(`monthly/${monthOf(started)}/manifest.json`, JSON.stringify(manifest, null, 2), 'application/json');
    if (manifest.errors.length) {
      await notify(`Lyr Backup: ${manifest.errors.length} problem${manifest.errors.length === 1 ? '' : 's'} on ${day}`,
        `The nightly backup finished with problems:\n\n${manifest.errors.map((e) => `- ${e}`).join('\n')}\n\nEverything else was saved. Manifest: s3://${snapshotBucket}/daily/${day}/manifest.json`).catch((err) => console.error('notify failed', err));
    }
    const summary = {
      day, tables: manifest.tables.length, items: manifest.tables.reduce((a, t) => a + t.items, 0), userPools: manifest.userPools.length,
      zones: manifest.zones.length, sites: manifest.sites.length, accounts: manifest.accounts.length, mirrored: manifest.mirrors.map((m) => `${m.bucket}: +${m.copied} -${m.removed}${m.unfinished ? ' (continues tomorrow)' : ''}`),
      errors: manifest.errors.length, seconds: manifest.seconds,
    };
    console.log('backup done', JSON.stringify(summary));
    return summary;
  }

  // "Back up now" for one account: its rows from the two Functions tables, and its files copied to the mirror
  // first, so the restore point can always find their bytes. Older manual points past MANUAL_KEPT go.
  async function runAccount(owner) {
    if (!/^[A-Za-z0-9-]{2,64}$/.test(String(owner || ''))) throw new Error('bad owner');
    const started = now();
    // Whole-table scans, filtered to the owner by accountSnapshots: both tables are small (move to per-owner
    // queries once they aren't).
    const dataItems = accountTables.data ? await scanAll(accountTables.data) : [];
    const fnItems = accountTables.functions ? await scanAll(accountTables.functions) : [];
    let objects = [];
    if (objectsBucket) {
      objects = await listObjects(objectsBucket, `${owner}/`);
      if (mirrorBucket) await mirror(objectsBucket, started + 10 * 60_000, `${owner}/`, objects);
    }
    const id = manualId(started);
    const snap = accountSnapshots({ dataItems, fnItems, objects, id, kind: 'manual', at: new Date(started).toISOString(), filesAt: new Date(now()).toISOString(), only: owner }).get(owner)
      || { version: 1, owner, id, kind: 'manual', at: new Date(started).toISOString(), filesAt: new Date(now()).toISOString(), collections: {}, files: [] };
    await put(`account-manual/${owner}/${id}.json.gz`, gz(JSON.stringify(snap)));
    const manual = (await listObjects(snapshotBucket, `account-manual/${owner}/`)).map((o) => o.Key).sort().reverse();
    for (const Key of manual.slice(MANUAL_KEPT)) await clients.s3.send(new c.DeleteObject({ Bucket: snapshotBucket, Key }));
    return { id, kind: 'manual', items: countItems(snap), files: snap.files.length };
  }

  return { run, runAccount, mirror, listTables };
}
