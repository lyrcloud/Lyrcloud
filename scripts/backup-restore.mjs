#!/usr/bin/env node
// Brings data back from Lyr Backup (api/backup/, infra/aws/backups.yml). Every command only shows what it would
// do until you add --write.
//
//   node scripts/backup-restore.mjs list                                   nights kept, with what each saved
//   node scripts/backup-restore.mjs table <day> <table> [--into <table>] [--write]
//        put every item of <table> back as it was that night (items made since are kept; use a fresh --into
//        table to compare first). <day> is YYYY-MM-DD, or YYYY-MM for a monthly copy.
//   node scripts/backup-restore.mjs zone <day> <zoneId> [--write]          put a Route 53 zone's records back
//   node scripts/backup-restore.mjs file <bucket> <key> [--at <ISO time>] [--write]
//        put an uploaded file back as it was at that time (default: its last copy), from the mirror
//   node scripts/backup-restore.mjs users <day> <poolId>                    list a user pool's users that night
//        (Cognito never gives out passwords, so users brought back must reset theirs)
import { BatchWriteItemCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { ChangeResourceRecordSetsCommand, Route53Client } from '@aws-sdk/client-route-53';
import { CopyObjectCommand, GetObjectCommand, ListObjectsV2Command, ListObjectVersionsCommand, S3Client } from '@aws-sdk/client-s3';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { gunzipSync } from 'node:zlib';

const [command, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const i = rest.indexOf(`--${name}`);
  return i === -1 ? undefined : rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[i + 1] : true;
};
const args = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--') && ['into', 'at'].includes(rest[i - 1].slice(2))));
const write = flag('write') === true;
const s3 = new S3Client({});
const account = (await new STSClient({}).send(new GetCallerIdentityCommand({}))).Account;
const SNAPSHOTS = process.env.SNAPSHOT_BUCKET || `lyrcloud-backups-${account}`;
const MIRROR = process.env.MIRROR_BUCKET || `lyrcloud-backup-mirror-${account}`;
const prefixOf = (day) => (/^\d{4}-\d{2}$/.test(day) ? `monthly/${day}` : `daily/${day}`);
const dry = (text) => console.log(write ? text : `[dry run] ${text}  (add --write to do it)`);

async function getText(Key) {
  const obj = await s3.send(new GetObjectCommand({ Bucket: SNAPSHOTS, Key }));
  const bytes = Buffer.from(await obj.Body.transformToByteArray());
  return Key.endsWith('.gz') ? gunzipSync(bytes).toString() : bytes.toString();
}
const lines = (text) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function list() {
  const nights = [];
  for (const Prefix of ['daily/', 'monthly/']) {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: SNAPSHOTS, Prefix, Delimiter: '/' }));
    nights.push(...(page.CommonPrefixes || []).map((p) => p.Prefix.slice(Prefix.length, -1)));
  }
  for (const night of nights.sort()) {
    try {
      const m = JSON.parse(await getText(`${prefixOf(night)}/manifest.json`));
      console.log(`${night}  ${m.tables.length} tables (${m.tables.reduce((a, t) => a + t.items, 0)} items), ${m.userPools.length} user pools, ${m.zones.length} zones, ${m.sites.length} sites${m.errors.length ? `, ${m.errors.length} problems` : ''}`);
    } catch {
      console.log(`${night}  (no manifest: the run didn’t finish)`);
    }
  }
}

async function table(day, name) {
  if (!day || !name) throw new Error('table <day> <table> [--into <table>] [--write]');
  const into = typeof flag('into') === 'string' ? flag('into') : name;
  const items = lines(await getText(`${prefixOf(day)}/dynamodb/${name}.jsonl.gz`));
  dry(`Put ${items.length} items from ${name} (${day}) into ${into}`);
  if (!write) return;
  const ddb = new DynamoDBClient({});
  for (let i = 0; i < items.length; i += 25) {
    let RequestItems = { [into]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) };
    for (let attempt = 0; Object.keys(RequestItems).length; attempt += 1) {
      const out = await ddb.send(new BatchWriteItemCommand({ RequestItems }));
      RequestItems = out.UnprocessedItems || {};
      if (Object.keys(RequestItems).length) await new Promise((r) => setTimeout(r, 200 * 2 ** Math.min(attempt, 5)));
    }
  }
  console.log(`Done: ${items.length} items in ${into}.`);
}

async function zone(day, zoneId) {
  if (!day || !zoneId) throw new Error('zone <day> <zoneId> [--write]');
  const z = JSON.parse(await getText(`${prefixOf(day)}/route53/${zoneId}.json.gz`));
  const sets = z.records.filter((r) => !(['NS', 'SOA'].includes(r.Type) && r.Name.replace(/\.$/, '') === z.name));
  dry(`Upsert ${sets.length} record sets into ${z.name} (${zoneId}) as they were on ${day}`);
  if (!write) return;
  const route53 = new Route53Client({ region: 'us-east-1' });
  for (let i = 0; i < sets.length; i += 500) {
    await route53.send(new ChangeResourceRecordSetsCommand({ HostedZoneId: zoneId, ChangeBatch: { Comment: `Lyr Backup restore ${day}`, Changes: sets.slice(i, i + 500).map((ResourceRecordSet) => ({ Action: 'UPSERT', ResourceRecordSet })) } }));
  }
  console.log('Done.');
}

async function file(bucket, key) {
  if (!bucket || !key) throw new Error('file <bucket> <key> [--at <ISO time>] [--write]');
  const at = typeof flag('at') === 'string' ? Date.parse(flag('at')) : Date.now();
  if (Number.isNaN(at)) throw new Error('--at takes a time such as 2026-12-07T12:00:00Z');
  const Key = `${bucket}/${key}`;
  const out = await s3.send(new ListObjectVersionsCommand({ Bucket: MIRROR, Prefix: Key }));
  const versions = (out.Versions || []).filter((v) => v.Key === Key && new Date(v.LastModified).getTime() <= at).sort((a, b) => new Date(b.LastModified) - new Date(a.LastModified));
  if (!versions.length) throw new Error(`No copy of ${Key} from before then (copies are kept 35 days).`);
  const v = versions[0];
  dry(`Copy ${Key} (saved ${new Date(v.LastModified).toISOString()}, ${v.Size} bytes) back to s3://${bucket}/${key}`);
  if (!write) return;
  await s3.send(new CopyObjectCommand({ Bucket: bucket, Key: key, CopySource: `${MIRROR}/${Key.split('/').map(encodeURIComponent).join('/')}?versionId=${encodeURIComponent(v.VersionId)}` }));
  console.log('Done.');
}

async function users(day, poolId) {
  if (!day || !poolId) throw new Error('users <day> <poolId>');
  for (const u of lines(await getText(`${prefixOf(day)}/cognito/${poolId}.jsonl.gz`))) {
    const attr = Object.fromEntries((u.Attributes || []).map((a) => [a.Name, a.Value]));
    console.log([u.Username, attr.email || '', u.UserStatus, u.Enabled ? 'enabled' : 'disabled'].join('\t'));
  }
}

const commands = { list, table, zone, file, users };
if (!commands[command]) {
  console.log('Use: list | table <day> <table> | zone <day> <zoneId> | file <bucket> <key> | users <day> <poolId>   (add --write to change anything)');
  process.exit(1);
}
try {
  await commands[command](...args);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
