// Moves sites that already exist onto the white-label name servers (ns1-ns4.lyrcloud.com): each zone on the
// Lyrcloud delegation set gets its NS and SOA records rewritten to those names, and its site item shows them
// in the dashboard. New sites get them by themselves once the domains stack has BrandNameservers set.
//
//   AWS_PROFILE=newacct-sdk node scripts/brand-nameservers.mjs ns1.lyrcloud.com,ns2.lyrcloud.com,ns3.lyrcloud.com,ns4.lyrcloud.com [--write]
//
// Without --write it only prints what it would change. Run it only after every name has A/AAAA records and is
// registered at the .com registry (check: node scripts/brand-nameservers.mjs <names> prints "resolves" for each).
// Domains whose registrar still lists the awsdns names keep working: both sets point at the same servers.
import { resolve4, resolve6 } from 'node:dns/promises';
import { ChangeResourceRecordSetsCommand, ListResourceRecordSetsCommand, ListReusableDelegationSetsCommand, Route53Client } from '@aws-sdk/client-route-53';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

const TABLE = process.env.TABLE_NAME || 'lyrcloud-domains';
const brand = String(process.argv[2] || '').toLowerCase().split(',').map((ns) => ns.trim().replace(/\.$/, '')).filter(Boolean);
const write = process.argv.includes('--write');
if (brand.length !== 4) {
  console.error('Give the four white-label names, comma-separated: ns1.lyrcloud.com,ns2.lyrcloud.com,ns3.lyrcloud.com,ns4.lyrcloud.com');
  process.exit(1);
}

const route53 = new Route53Client({ region: 'us-east-1' });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));

// The stored delegation set, or (before the API has stored it) the one with Lyrcloud's caller reference.
let aws = (await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: 'system', sk: 'delegation-set' } }))).Item?.nameservers;
if (!aws?.length) {
  const sets = (await route53.send(new ListReusableDelegationSetsCommand({}))).DelegationSets || [];
  aws = sets.find((set) => set.CallerReference === 'lyrcloud-sites')?.NameServers?.map((ns) => ns.toLowerCase().replace(/\.$/, ''));
}
if (!aws?.length) throw new Error('No Lyrcloud delegation set in this account yet.');

// Each white-label name must answer with the addresses of one of the delegation set's servers.
const addresses = async (name) => [...(await resolve4(name).catch(() => [])), ...(await resolve6(name).catch(() => []))].sort();
const awsAddresses = await Promise.all(aws.map(addresses));
let ready = true;
for (const name of brand) {
  const got = await addresses(name);
  const match = awsAddresses.findIndex((list) => list.length && list.join() === got.join());
  console.log(`${name}: ${match >= 0 ? `resolves (${aws[match]})` : got.length ? `answers ${got.join(', ')}, which is none of ${aws.join(', ')}` : 'does not resolve yet'}`);
  if (match < 0) ready = false;
}
if (!ready && write) {
  console.error('Not changing anything until every name resolves to one of the delegation set’s servers.');
  process.exit(1);
}

const sites = [];
let start;
do {
  const page = await ddb.send(new ScanCommand({ TableName: TABLE, FilterExpression: 'kind = :site', ExpressionAttributeValues: { ':site': 'site' }, ExclusiveStartKey: start }));
  sites.push(...(page.Items || []));
  start = page.LastEvaluatedKey;
} while (start);

for (const site of sites) {
  const ns = (site.nameservers || []).map((n) => String(n).toLowerCase());
  if (!ns.length || !ns.every((n) => aws.includes(n))) {
    if (!ns.every((n) => brand.includes(n))) console.log(`skip ${site.domain}: not on the Lyrcloud delegation set (${ns.join(', ') || 'no name servers'})`);
    continue;
  }
  const apex = `${site.domain}.`;
  const records = (await route53.send(new ListResourceRecordSetsCommand({ HostedZoneId: site.zoneId, StartRecordName: apex, StartRecordType: 'NS', MaxItems: 2 }))).ResourceRecordSets || [];
  const changes = [{ Action: 'UPSERT', ResourceRecordSet: { Name: apex, Type: 'NS', TTL: 172800, ResourceRecords: brand.map((n) => ({ Value: `${n}.` })) } }];
  const soa = records.find((r) => r.Name === apex && r.Type === 'SOA');
  const fields = String(soa?.ResourceRecords?.[0]?.Value || '').split(/\s+/);
  if (fields.length === 7) {
    fields[0] = `${brand[0]}.`;
    changes.push({ Action: 'UPSERT', ResourceRecordSet: { Name: apex, Type: 'SOA', TTL: soa.TTL, ResourceRecords: [{ Value: fields.join(' ') }] } });
  }
  console.log(`${write ? 'update' : 'would update'} ${site.domain} (zone ${site.zoneId}): NS/SOA -> ${brand[0]}…, dashboard shows ${brand.join(', ')}`);
  if (!write) continue;
  await route53.send(new ChangeResourceRecordSetsCommand({ HostedZoneId: site.zoneId, ChangeBatch: { Comment: 'Lyrcloud white-label name servers', Changes: changes } }));
  await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...site, nameservers: brand, updatedAt: new Date().toISOString() } }));
}
if (!write) console.log('Dry run: nothing changed. Add --write to apply.');
