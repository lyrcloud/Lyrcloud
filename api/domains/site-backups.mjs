// Restore points for customer sites, read from Lyr Backup's nightly per-site files (api/backup/backup.mjs):
// site-daily/<domain>/<day>.json.gz and site-monthly/<domain>/<YYYY-MM>.json.gz, each { site, records } where
// records are the zone's Route 53 record sets that night. How far back a customer can go depends on the plan.
//
//   GET  /domains/sites/{domain}/backups              the restore points the plan reaches
//   GET  /domains/sites/{domain}/backups/{id}         that night's records, what restoring would change, a zone file
//   POST /domains/sites/{domain}/backups/{id}/restore { dns?: true, rules?: true } put the records (and security
//                                                     rules) back as they were
import { gunzipSync } from 'node:zlib';

export const KEEP = {
  launch: { daily: 7, monthly: 0 },
  scale: { daily: 30, monthly: 0 },
  enterprise: { daily: 30, monthly: 12 },
};
export const keepFor = (plan) => KEEP[plan] || KEEP.launch;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

// Which restore points `plan` may see, newest first, from the object keys under site-daily/ and site-monthly/.
export function restorePoints(dailyKeys, monthlyKeys, plan, now = Date.now()) {
  const keep = keepFor(plan);
  const idOf = (key) => key.split('/').pop().replace(/\.json\.gz$/, '');
  const oldestDay = new Date(now - keep.daily * 864e5).toISOString().slice(0, 10);
  const daily = dailyKeys.map(idOf).filter((id) => DAY_RE.test(id) && id > oldestDay).sort().reverse().map((id) => ({ id, kind: 'daily' }));
  const monthly = keep.monthly
    ? monthlyKeys.map(idOf).filter((id) => MONTH_RE.test(id)).sort().reverse().slice(0, keep.monthly).map((id) => ({ id, kind: 'monthly' }))
    : [];
  return [...daily, ...monthly];
}

const setName = (set) => String(set.Name).replace(/\.$/, '').replace(/\\052/g, '*');
const keyOf = (set) => `${set.Type} ${setName(set)} ${set.SetIdentifier || ''}`;
const shape = (set) => JSON.stringify({
  ttl: set.TTL ?? null, values: (set.ResourceRecords || []).map((r) => r.Value).sort(),
  w: set.Weight ?? null, r: set.Region ?? null, f: set.Failover ?? null, g: set.GeoLocation ?? null, m: set.MultiValueAnswer ?? null, h: set.HealthCheckId ?? null,
});

// Record sets a restore leaves alone: the zone's own NS and SOA, aliases (the CDN's and others), and whatever the
// CDN owns right now (its host names and its certificate's validation CNAMEs).
export function restorable(site, set) {
  const name = setName(set);
  if (['NS', 'SOA'].includes(set.Type) && name === site.domain) return false;
  if (set.AliasTarget) return false;
  if ((site.cdn?.hosts || []).includes(name) && ['A', 'AAAA', 'CNAME'].includes(set.Type)) return false;
  if ((site.cdn?.validation || []).some((v) => v.name === name)) return false;
  return true;
}

export const publicSet = (set, domain) => {
  const name = setName(set);
  return {
    type: set.Type, name, label: name === domain ? '@' : name.endsWith(`.${domain}`) ? name.slice(0, -(domain.length + 1)) : name,
    values: set.AliasTarget ? [`Alias to ${String(set.AliasTarget.DNSName).replace(/\.$/, '')}`] : (set.ResourceRecords || []).map((r) => r.Value), ttl: set.TTL ?? null,
  };
};

// What putting `snapshot` back over `current` does: Route 53 changes (deletes first) and the same in words.
export function dnsRestorePlan(site, snapshot, current) {
  const then = new Map(snapshot.filter((s) => restorable(site, s)).map((s) => [keyOf(s), s]));
  const now = new Map(current.filter((s) => restorable(site, s)).map((s) => [keyOf(s), s]));
  const removes = [];
  const upserts = [];
  const add = [];
  const remove = [];
  const change = [];
  for (const [key, set] of now) {
    if (!then.has(key)) {
      removes.push({ Action: 'DELETE', ResourceRecordSet: set });
      remove.push(publicSet(set, site.domain));
    }
  }
  for (const [key, set] of then) {
    const live = now.get(key);
    if (!live) add.push(publicSet(set, site.domain));
    else if (shape(live) !== shape(set)) change.push({ before: publicSet(live, site.domain), after: publicSet(set, site.domain) });
    else continue;
    upserts.push({ Action: 'UPSERT', ResourceRecordSet: set });
  }
  return { changes: [...removes, ...upserts], add, remove, change };
}

// A BIND zone file of the snapshot (aliases as comments: they aren't standard DNS).
export function zoneFile(domain, sets, label) {
  const lines = [`; ${domain} — Lyrcloud restore point ${label}`, `$ORIGIN ${domain}.`];
  for (const set of sets) {
    const name = `${setName(set)}.`;
    if (set.AliasTarget) lines.push(`; ${name} ${set.Type} alias to ${set.AliasTarget.DNSName}`);
    else for (const r of set.ResourceRecords || []) lines.push(`${name}\t${set.TTL ?? 300}\tIN\t${set.Type}\t${r.Value}`);
  }
  return `${lines.join('\n')}\n`;
}

// deps: { s3, commands: { GetObject, ListObjectsV2 }, bucket, now }
export function createSiteBackups({ s3, commands, bucket, now = Date.now }) {
  const { GetObject, ListObjectsV2 } = commands;

  async function keys(Prefix) {
    const out = [];
    let ContinuationToken;
    do {
      const page = await s3.send(new ListObjectsV2({ Bucket: bucket, Prefix, ContinuationToken }));
      out.push(...(page.Contents || []).map((o) => o.Key));
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (ContinuationToken);
    return out;
  }

  async function list(domain, plan) {
    const [daily, monthly] = await Promise.all([keys(`site-daily/${domain}/`), keepFor(plan).monthly ? keys(`site-monthly/${domain}/`) : []]);
    return { points: restorePoints(daily, monthly, plan, now()), keep: keepFor(plan) };
  }

  // The snapshot behind restore point `id`, or null when the plan doesn't reach it (or there's none).
  async function read(domain, id, plan) {
    const { points } = await list(domain, plan);
    const point = points.find((p) => p.id === id);
    if (!point) return null;
    try {
      const obj = await s3.send(new GetObject({ Bucket: bucket, Key: `site-${point.kind}/${domain}/${id}.json.gz` }));
      const data = JSON.parse(gunzipSync(Buffer.from(await obj.Body.transformToByteArray())).toString());
      return data.domain === domain ? { ...data, point } : null;
    } catch (err) {
      if (err.name === 'NoSuchKey') return null;
      throw err;
    }
  }

  return { list, read };
}
