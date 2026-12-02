// Copies Route 53 hosted zones to the new account and prints the name servers to set at the registrar.
//
//   node scripts/migrate/dns.mjs --from old --to new [--zones lyrshop.com,Z0123...] [--targets targets.json]
//                                [--delegation-set <id>] [--write]
//
// - --zones takes names or zone IDs; the old account has several lyrcloud.com zones, so give an ID when a
//   name is ambiguous. Without --zones every public zone with a unique name is copied.
// - Every record except the zone's own NS and SOA is copied. Alias records keep pointing where they did:
//   an alias to another account's CloudFront or API Gateway still resolves, so the copy is safe before the
//   cut-over. --targets {"d111.cloudfront.net": "d222.cloudfront.net"} repoints them to the new account's.
// - The new zone is created if missing (with --delegation-set to share the Lyrcloud Sites name servers).
//   Records already in it are upserted, so it's safe to run again.
// - Nothing changes for visitors until you switch the name servers at the registrar.
import {
  ChangeResourceRecordSetsCommand,
  CreateHostedZoneCommand,
  GetDNSSECCommand,
  GetHostedZoneCommand,
  ListHostedZonesCommand,
  ListResourceRecordSetsCommand,
  Route53Client,
} from '@aws-sdk/client-route-53';
import { accounts, all, parseArgs, readJson, retry } from './lib.mjs';

const USAGE = 'node scripts/migrate/dns.mjs --from <profile> --to <profile> [--zones a,b] [--targets file.json] [--delegation-set id] [--write]';
const args = parseArgs();
const ctx = await accounts(args, USAGE);
const oldR53 = ctx.client(Route53Client, 'from');
const newR53 = ctx.client(Route53Client, 'to');
const targets = args.targets ? readJson(args.targets) : {};
const norm = (name) => name.toLowerCase().replace(/\.$/, '');

const zones = (r53) => all((t) => r53.send(new ListHostedZonesCommand(t)), (p) => p.HostedZones, 'Marker', 'NextMarker');
const [oldZones, newZones] = await Promise.all([zones(oldR53), zones(newR53)]);
const publicOld = oldZones.filter((z) => !z.Config?.PrivateZone);
const id = (zone) => zone.Id.replace('/hostedzone/', '');

let chosen;
if (args.zones) {
  chosen = [];
  for (const want of String(args.zones).split(',')) {
    const byId = publicOld.filter((z) => id(z) === want);
    const byName = publicOld.filter((z) => norm(z.Name) === norm(want));
    const match = byId.length ? byId : byName;
    if (match.length !== 1) {
      console.log(`${want}: ${match.length ? `${match.length} zones have that name (${match.map(id).join(', ')}): give the ID` : 'no such zone'}`);
      process.exitCode = 1;
      continue;
    }
    chosen.push(match[0]);
  }
} else {
  const counts = {};
  for (const z of publicOld) counts[norm(z.Name)] = (counts[norm(z.Name)] || 0) + 1;
  chosen = publicOld.filter((z) => counts[norm(z.Name)] === 1);
  for (const [name, n] of Object.entries(counts).filter(([, n]) => n > 1)) {
    console.log(`${name}: ${n} zones of that name in the old account (${publicOld.filter((z) => norm(z.Name) === name).map(id).join(', ')}); pick one with --zones <id>.`);
  }
}

const unmapped = new Set();
for (const zone of chosen) {
  const name = norm(zone.Name);
  const dnssec = await oldR53.send(new GetDNSSECCommand({ HostedZoneId: zone.Id })).catch(() => null);
  if (dnssec?.Status?.ServeSignature === 'SIGNING') {
    console.log(`${name}: DNSSEC is signing in the old account. Remove the DS record at the registrar and wait for it to expire before switching name servers, or the domain stops resolving.`);
  }

  // Route 53 pages by name + type (+ identifier for weighted and similar records).
  const records = [];
  for (let page = {}; page; ) {
    const res = await retry(() => oldR53.send(new ListResourceRecordSetsCommand({ HostedZoneId: zone.Id, ...page })));
    records.push(...res.ResourceRecordSets);
    page = res.IsTruncated
      ? { StartRecordName: res.NextRecordName, StartRecordType: res.NextRecordType, ...(res.NextRecordIdentifier ? { StartRecordIdentifier: res.NextRecordIdentifier } : {}) }
      : null;
  }
  const copied = records
    .filter((r) => !(norm(r.Name) === name && (r.Type === 'NS' || r.Type === 'SOA')))
    .map((r) => {
      if (!r.AliasTarget) return r;
      const dns = norm(r.AliasTarget.DNSName);
      const mapped = targets[dns] || targets[`${dns}.`];
      if (!mapped && /cloudfront\.net$|execute-api|elb\.amazonaws\.com$/.test(dns)) unmapped.add(dns);
      // Aliases to a record in the same zone carry the zone's ID, which is different in the new account.
      const sameZone = r.AliasTarget.HostedZoneId === id(zone);
      return { ...r, AliasTarget: { ...r.AliasTarget, DNSName: mapped || r.AliasTarget.DNSName, HostedZoneId: sameZone ? '__NEW_ZONE__' : r.AliasTarget.HostedZoneId } };
    });

  let target = newZones.find((z) => norm(z.Name) === name && !z.Config?.PrivateZone);
  console.log(`${name} (${id(zone)}): ${copied.length} records${target ? ` -> existing zone ${id(target)}` : ' -> new zone'}`);
  for (const r of copied) {
    const value = r.AliasTarget ? `ALIAS ${r.AliasTarget.DNSName}` : (r.ResourceRecords || []).map((x) => x.Value).join(' ');
    console.log(`    ${r.Type.padEnd(5)} ${r.Name} ${value.slice(0, 90)}`);
  }
  if (!ctx.write) continue;

  if (!target) {
    target = (await newR53.send(new CreateHostedZoneCommand({
      Name: name,
      CallerReference: `migrate-${name}-${Date.now()}`,
      HostedZoneConfig: { Comment: `Copied from ${ctx.fromAccount} (${id(zone)})` },
      ...(args['delegation-set'] ? { DelegationSetId: args['delegation-set'] } : {}),
    }))).HostedZone;
  }
  const changes = copied.map((r) => ({
    Action: 'UPSERT',
    ResourceRecordSet: r.AliasTarget?.HostedZoneId === '__NEW_ZONE__' ? { ...r, AliasTarget: { ...r.AliasTarget, HostedZoneId: id(target) } } : r,
  }));
  // Same-zone aliases need their target record in place first, so plain records go in the first batches.
  changes.sort((a, b) => (a.ResourceRecordSet.AliasTarget ? 1 : 0) - (b.ResourceRecordSet.AliasTarget ? 1 : 0));
  for (let i = 0; i < changes.length; i += 500) {
    await retry(() => newR53.send(new ChangeResourceRecordSetsCommand({
      HostedZoneId: target.Id,
      ChangeBatch: { Comment: 'Copied from the old account', Changes: changes.slice(i, i + 500) },
    })));
  }
  const ns = (await newR53.send(new GetHostedZoneCommand({ Id: target.Id }))).DelegationSet?.NameServers || [];
  console.log(`  copied. Name servers to set at the registrar for ${name} at cut-over:\n    ${ns.join('\n    ')}`);
}

if (unmapped.size) {
  console.log(`\nAliases still pointing at the old account (fine until cut-over; map them with --targets):\n  ${[...unmapped].join('\n  ')}`);
}
