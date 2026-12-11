// Lyrcloud Sites: DNS, CDN and HTTPS for any domain, bought here or elsewhere.
//
//   GET    /domains/sites                         your sites
//   POST   /domains/sites                         { domain } add one: a Route 53 zone with Lyrcloud's name servers,
//                                                 pre-filled with the records the domain answers today
//   GET    /domains/sites/{domain}                one site, its records, name server and CDN status
//   DELETE /domains/sites/{domain}                remove it (CDN off first; not for domains registered here)
//   PUT    /domains/sites/{domain}/records        { type, name, values[], ttl? } create or replace a record set
//   DELETE /domains/sites/{domain}/records?type=&name=
//   PUT    /domains/sites/{domain}/cdn            { mode: 'proxy', origin } | { mode: 'function', fn } | { mode: 'app', origin } turn the CDN on
//                                                 ('app': a cloud app such as Cloud Run, sent its own Host instead of the visitor's)
//                                                 or change the origin; { mode: 'off' } turns it off
//   PUT    /domains/sites/{domain}/routing        { routes: [{ path, origin }], spa } send paths such as /api/* to another
//                                                 origin and serve index.html for a single-page app's page paths
//   POST   /domains/sites/{domain}/purge          { paths?: ['/a', '/b*'] } clear the CDN cache (everything by default)
//
// Every zone uses one reusable delegation set, so all sites share four name servers. A site is "pending"
// until the domain's name servers point at them, then "active". Only active sites can use the CDN.
//
// The CDN for a site is a CloudFront distribution tenant (infra/aws/sites.yml) covering the domain and www.
// Turning it on goes certificate -> deploying -> live, advanced whenever the site is read and by the
// scheduled run:
//   certificate: an ACM certificate (domain + www) validated through a CNAME we add to the zone, so it's
//                issued before any traffic moves and renews by itself while the CNAME stays.
//   deploying:   a tenant on the proxy or function distribution, with that certificate.
//   live:        once the tenant is deployed, the domain and www become aliases of CloudFront's routing
//                endpoint. Their old records are kept and put back when the CDN is turned off.
// Turning it off restores the records, disables the tenant (removing), then deletes it and the certificate.
// Takeover: when another distribution in this AWS account already serves the domain (a site that ran on its own
// CloudFront before), the tenant is made with a staging name (lyr-cdn.<domain>), then the domain and www are moved
// onto it with UpdateDomainAssociation, so nothing goes offline. Turning the CDN off moves them back.
import { randomUUID } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  ChangeResourceRecordSetsCommand, CreateHostedZoneCommand, CreateReusableDelegationSetCommand, DeleteHostedZoneCommand,
  GetHostedZoneCommand, GetReusableDelegationSetCommand, ListHostedZonesByNameCommand, ListResourceRecordSetsCommand,
  ListReusableDelegationSetsCommand, Route53Client,
} from '@aws-sdk/client-route-53';
import {
  CloudFrontClient, CreateDistributionTenantCommand, CreateInvalidationForDistributionTenantCommand, DeleteDistributionTenantCommand,
  GetConnectionGroupCommand, GetDistributionCommand, GetDistributionTenantCommand, ListConnectionGroupsCommand, ListDistributionsCommand,
  UpdateDistributionTenantCommand, UpdateDomainAssociationCommand,
} from '@aws-sdk/client-cloudfront';
import { ACMClient, DeleteCertificateCommand, DescribeCertificateCommand, RequestCertificateCommand } from '@aws-sdk/client-acm';
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { cleanDomain, fromRecordSet, recordError, recordName, route53RecordSet } from './rules.mjs';
import { cleanProtect, cleanRouting, DEFAULT_PROTECT, EdgeError, isS3Host, newEdgeSecret, tenantCustomizations, writeEdge, ensureAttackKey } from './edge.mjs';
import { DnssecError } from './dnssec.mjs';
import { MailError } from './mail.mjs';
import { siteStats, STATS_RANGES } from './stats.mjs';
import { dnsRestorePlan, publicSet, zoneFile } from './site-backups.mjs';
import { siteSecurity } from './security.mjs';
import { DMARC_RANGES, reportsHere, suggestRecord } from './dmarc.mjs';

export const route53 = new Route53Client({ region: 'us-east-1' });
export const cloudfront = new CloudFrontClient({ region: 'us-east-1' });
export const acm = new ACMClient({ region: 'us-east-1' }); // CloudFront only takes certificates from us-east-1
export const resolver = { current: null };

const CLOUDFRONT_ZONE = 'Z2FDTNDATAQYW2'; // the hosted zone of every *.cloudfront.net alias target
const SITE_LIMITS = { launch: 3 }; // sites per plan; plans not listed are unlimited
// Names whose records are copied into a new zone, besides the domain itself.
const IMPORT_LABELS = ['www', 'mail', 'webmail', 'smtp', 'imap', 'pop', 'ftp', 'api', 'app', 'blog', 'shop', 'store', 'admin', 'dev', 'staging',
  'cdn', 'static', 'm', 'portal', 'autodiscover', 'autoconfig', '_dmarc', 'default._domainkey', 'google._domainkey', 'selector1._domainkey', 'selector2._domainkey', 'k1._domainkey'];
const ORIGIN_LABEL = 'lyr-origin'; // origin.<domain> for proxies whose origin is an IP address
const now = () => new Date().toISOString();
const siteKey = (domain) => ({ pk: `site#${domain}`, sk: 'site' });
const DELEGATION_KEY = { pk: 'system', sk: 'delegation-set' };
const ROUTING_KEY = { pk: 'system', sk: 'cdn-routing' };

// Errors the customer may read. Everything else is logged and reported as a generic failure.
export class SiteError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// What the public answers for a name right now, from public resolvers (not from our own zone).
function publicResolver() {
  if (resolver.current) return resolver.current;
  const r = new Resolver({ timeout: 2500, tries: 2 });
  r.setServers(['1.1.1.1', '8.8.8.8']);
  return r;
}

const lower = (list) => list.map((ns) => String(ns).toLowerCase().replace(/\.$/, ''));

// True when the domain's public NS records are exactly our name servers.
export async function delegatedTo(domain, nameservers) {
  try {
    const answer = lower(await publicResolver().resolveNs(domain));
    const ours = lower(nameservers);
    return answer.length > 0 && answer.every((ns) => ours.includes(ns));
  } catch {
    return false;
  }
}

// A label nobody creates: whatever it answers comes from a wildcard record.
const PROBE_LABEL = 'lyr-probe-7c3f2a';
const sameValues = (a, b) => a.type === b.type && a.values.length === b.values.length && a.values.every((v) => b.values.includes(v));

// The records `domain` answers today for the common names (and `extraLabels`), as our record sets, for
// pre-filling its zone. Wildcards (*, *._domainkey) are found with a probe name, and names that only answer
// because of them are left to the wildcard. A "flattened" apex (Cloudflare answers the apex with the IPs of
// a CNAME target) that matches www's CloudFront target becomes an alias, since those IPs change. CAA
// records come across as they are.
export async function currentRecords(domain, { extraLabels = [] } = {}) {
  const r = publicResolver();
  const tryResolve = async (fn) => {
    try {
      return await fn();
    } catch {
      return [];
    }
  };
  const lookup = async (label) => {
    const sets = [];
    const host = label === '@' ? domain : `${label}.${domain}`;
    const cname = label === '@' ? [] : await tryResolve(() => r.resolveCname(host));
    if (cname.length) return [{ type: 'CNAME', name: label, values: [cname[0]], ttl: 300 }];
    const [a, aaaa, mx, txt] = await Promise.all([
      tryResolve(() => r.resolve4(host)), tryResolve(() => r.resolve6(host)), tryResolve(() => r.resolveMx(host)), tryResolve(() => r.resolveTxt(host)),
    ]);
    if (a.length) sets.push({ type: 'A', name: label, values: a, ttl: 300 });
    if (aaaa.length) sets.push({ type: 'AAAA', name: label, values: aaaa, ttl: 300 });
    if (mx.length) sets.push({ type: 'MX', name: label, values: mx.map(({ priority, exchange }) => `${priority} ${exchange}`), ttl: 300 });
    if (txt.length) sets.push({ type: 'TXT', name: label, values: txt.map((parts) => parts.join('')), ttl: 300 });
    return sets;
  };
  const labels = [...new Set(['@', ...IMPORT_LABELS, ...extraLabels])];
  const [found, wildAll, wildDkim, caa] = await Promise.all([
    Promise.all(labels.map(async (label) => [label, await lookup(label)])),
    lookup(PROBE_LABEL),
    lookup(`${PROBE_LABEL}._domainkey`),
    tryResolve(() => r.resolveCaa(domain)),
  ]);
  const wildcards = [
    ...wildAll.map((set) => ({ ...set, name: '*' })),
    ...wildDkim.filter((set) => !wildAll.some((w) => sameValues(w, set))).map((set) => ({ ...set, name: '*._domainkey' })),
  ];
  const coveredBy = (label, set) => wildcards.some((w) => sameValues(w, set) && (w.name === '*' || (w.name === '*._domainkey' && label.endsWith('._domainkey'))));
  const sets = [];
  for (const [label, list] of found) for (const set of list) if (label === '@' || !coveredBy(label, set)) sets.push(set);
  sets.push(...wildcards);

  // A flattened apex: its addresses are those of www's CloudFront target, so alias the apex to it.
  const www = sets.find((set) => set.name === 'www' && set.type === 'CNAME');
  const target = www?.values[0]?.toLowerCase().replace(/\.$/, '');
  if (target?.endsWith('.cloudfront.net')) {
    const targetA = await tryResolve(() => r.resolve4(target));
    const apexA = sets.find((set) => set.name === '@' && set.type === 'A');
    if (apexA && apexA.values.some((ip) => targetA.includes(ip))) {
      for (const type of ['A', 'AAAA']) {
        const index = sets.findIndex((set) => set.name === '@' && set.type === type);
        if (index !== -1) sets.splice(index, 1);
        sets.push({ type, name: '@', alias: target });
      }
    }
  }
  const valid = sets.filter((set) => set.alias || !recordError(set, domain));
  if (caa.length) {
    valid.push({ type: 'CAA', name: '@', raw: caa.map((c) => `${c.critical ? 128 : 0} ${c.issue !== undefined ? 'issue' : c.issuewild !== undefined ? 'issuewild' : 'iodef'} "${c.issue ?? c.issuewild ?? c.iodef ?? ''}"`) });
  }
  return valid;
}

// One imported record -> a Route 53 change (aliases and raw CAA sets included).
export function importChange(record, domain) {
  if (record.alias) {
    return { Action: 'UPSERT', ResourceRecordSet: { Name: domain, Type: record.type, AliasTarget: { HostedZoneId: CLOUDFRONT_ZONE, DNSName: record.alias, EvaluateTargetHealth: false } } };
  }
  if (record.raw) return { Action: 'UPSERT', ResourceRecordSet: { Name: recordName(record.name, domain), Type: record.type, TTL: 300, ResourceRecords: record.raw.map((Value) => ({ Value })) } };
  return { Action: 'UPSERT', ResourceRecordSet: route53RecordSet(record, domain) };
}

// ---------------------------------------------------------------- the sites service

export function createSites(ctx) {
  const { ddb, TABLE, FUNCTIONS_TABLE, PROXY_DISTRIBUTION_ID, FUNCTION_DISTRIBUTION_ID, APP_DISTRIBUTION_ID } = ctx;
  // Optional features, each off until its infrastructure exists: edge rules (KeyValueStore + shared firewall),
  // DNSSEC, email forwarding and traffic statistics.
  const { kvs = null, KVS_ARN = '', FIREWALL_ARN = '', logs = null, CDN_LOG_GROUP = '', SHIELD_LOG_GROUP = '' } = ctx;
  const dnssec = () => ctx.dnssec?.();
  const mail = () => ctx.mail?.();
  const getItem = async (key, table = TABLE) => (await ddb.send(new GetCommand({ TableName: table, Key: key }))).Item;
  const putItem = (item, condition) => ddb.send(new PutCommand({ TableName: TABLE, Item: item, ...(condition || {}) }));
  async function save(site, set, remove = []) {
    const next = { ...site, ...set, updatedAt: now() };
    for (const field of remove) delete next[field];
    await putItem(next);
    return next;
  }
  const cdnOn = () => Boolean(PROXY_DISTRIBUTION_ID && FUNCTION_DISTRIBUTION_ID);
  // White-label name servers (ns1-ns4.lyrcloud.com): our own names for the delegation set's four servers,
  // each with the A/AAAA of one of them, registered at the .com registry as host objects (glue). Off
  // (Route 53's awsdns names are shown) unless all four are given. Either set of names delegates the same.
  const BRAND = lower(ctx.BRAND_NAMESERVERS || []).filter(Boolean);
  const branded = BRAND.length === 4;
  const shown = (set) => ({ ...set, awsNameservers: set.nameservers, nameservers: branded ? BRAND : set.nameservers });

  // The shared name servers: one reusable delegation set, made the first time a site is added.
  // `nameservers` are the ones customers use (white-label when on); `awsNameservers` are Route 53's.
  async function delegationSet() {
    const stored = await getItem(DELEGATION_KEY);
    if (stored?.id) return shown(stored);
    let set;
    const existing = (await route53.send(new ListReusableDelegationSetsCommand({}))).DelegationSets || [];
    const ours = existing.find((item) => item.CallerReference === 'lyrcloud-sites');
    if (ours) set = ours;
    else set = (await route53.send(new CreateReusableDelegationSetCommand({ CallerReference: 'lyrcloud-sites' }))).DelegationSet;
    const item = { ...DELEGATION_KEY, id: set.Id.replace('/delegationset/', ''), nameservers: lower(set.NameServers), createdAt: now() };
    await putItem(item);
    return shown(item);
  }

  // Points a zone's own NS and SOA records at the white-label names (Route 53 fills them with awsdns names).
  // Delegation works without this; it keeps answers consistent with what the registry says.
  async function brandZone(zoneId, domain) {
    if (!branded) return;
    const apex = `${domain}.`;
    const sets = (await route53.send(new ListResourceRecordSetsCommand({ HostedZoneId: zoneId, StartRecordName: apex, StartRecordType: 'NS', MaxItems: 2 }))).ResourceRecordSets || [];
    const changes = [{ Action: 'UPSERT', ResourceRecordSet: { Name: apex, Type: 'NS', TTL: 172800, ResourceRecords: BRAND.map((ns) => ({ Value: `${ns}.` })) } }];
    const soa = sets.find((set) => set.Name === apex && set.Type === 'SOA');
    const fields = String(soa?.ResourceRecords?.[0]?.Value || '').split(/\s+/);
    if (fields.length === 7) {
      fields[0] = `${BRAND[0]}.`;
      changes.push({ Action: 'UPSERT', ResourceRecordSet: { Name: apex, Type: 'SOA', TTL: soa.TTL, ResourceRecords: [{ Value: fields.join(' ') }] } });
    }
    await change(zoneId, changes, 'Lyrcloud white-label name servers');
  }

  // CloudFront's routing endpoint for tenants (the default connection group's address).
  async function routingEndpoint() {
    const stored = await getItem(ROUTING_KEY);
    if (stored?.endpoint) return stored.endpoint;
    const groups = (await cloudfront.send(new ListConnectionGroupsCommand({}))).ConnectionGroups || [];
    const group = groups.find((item) => item.IsDefault) || groups[0];
    if (!group) throw new Error('CloudFront has no connection group yet');
    const detail = (await cloudfront.send(new GetConnectionGroupCommand({ Identifier: group.Id }))).ConnectionGroup;
    const endpoint = detail?.RoutingEndpoint || group.RoutingEndpoint;
    await putItem({ ...ROUTING_KEY, endpoint, groupId: group.Id, at: now() });
    return endpoint;
  }

  async function zoneRecords(zoneId) {
    const records = [];
    let start = {};
    for (;;) {
      const page = await route53.send(new ListResourceRecordSetsCommand({ HostedZoneId: zoneId, MaxItems: 300, ...start }));
      records.push(...(page.ResourceRecordSets || []));
      if (!page.IsTruncated) break;
      start = { StartRecordName: page.NextRecordName, StartRecordType: page.NextRecordType };
    }
    return records;
  }
  const setName = (set) => String(set.Name).replace(/\.$/, '').replace(/\\052/g, '*');
  const change = (zoneId, changes, comment = 'Lyrcloud') => (changes.length
    ? route53.send(new ChangeResourceRecordSetsCommand({ HostedZoneId: zoneId, ChangeBatch: { Comment: comment, Changes: changes } }))
    : null);

  // Makes the Route 53 zone for `domain` with the shared name servers. Returns { zoneId, nameservers }.
  async function createZone(domain) {
    const set = await delegationSet();
    try {
      const made = await route53.send(new CreateHostedZoneCommand({
        Name: domain, CallerReference: `site-${domain}-${randomUUID()}`, DelegationSetId: set.id,
        HostedZoneConfig: { Comment: 'Lyrcloud site', PrivateZone: false },
      }));
      const zoneId = made.HostedZone.Id.replace('/hostedzone/', '');
      await brandZone(zoneId, domain).catch((err) => console.error('white-label NS/SOA not set', domain, err.name, err.message));
      return { zoneId, nameservers: set.nameservers };
    } catch (err) {
      if (err.name === 'HostedZoneAlreadyExists' || err.name === 'ConflictingDomainExists') throw new SiteError(409, `${domain} is already set up on Lyrcloud.`);
      if (err.name === 'DelegationSetNotAvailable') throw new SiteError(409, `${domain} can’t use Lyrcloud’s name servers. Contact support.`);
      if (err.name === 'TooManyHostedZones' || err.name === 'LimitsExceeded') {
        console.error('ROUTE 53 LIMIT REACHED: raise the hosted zone / delegation set quota', err.name, err.message);
        throw new SiteError(503, 'Lyrcloud can’t add more sites right now. Contact support.');
      }
      throw err;
    }
  }

  // ---- public shape

  function publicSite(site, records) {
    const cdn = site.cdn || null;
    return {
      domain: site.domain, status: site.status, source: site.source, nameservers: site.nameservers, createdAt: site.createdAt,
      activatedAt: site.activatedAt || null, checkedAt: site.checkedAt || null, registered: site.source === 'registered',
      cdn: cdn ? { mode: cdn.mode, origin: cdn.origin || null, fn: cdn.fn || null, status: cdn.status, hosts: cdn.hosts, movedFrom: cdn.takeover?.from || null, message: cdn.message || null, liveAt: cdn.liveAt || null } : null,
      cdnAvailable: cdnOn(),
      routing: { routes: site.routing?.routes || [], spa: site.routing?.spa === true },
      ...(bucketPolicyFor(site) ? { bucketPolicy: bucketPolicyFor(site) } : {}),
      protect: { ...DEFAULT_PROTECT, ...(site.protect || {}) },
      features: { edge: Boolean(KVS_ARN), firewall: Boolean(KVS_ARN), dnssec: Boolean(dnssec()?.available()), email: Boolean(mail()?.on()), stats: Boolean(logs && CDN_LOG_GROUP), security: Boolean(logs && SHIELD_LOG_GROUP), backups: Boolean(ctx.siteBackups?.()) },
      securityAlerts: site.securityAlerts !== false,
      dnssec: dnssec() ? dnssec().publicState(site) : { status: 'off' },
      email: mail() ? mail().publicState(site) : { status: 'off', routes: [] },
      ...(records ? { records } : {}),
    };
  }

  // The origin the edge sees for the site (not for Edge Functions, whose origin is the router).
  const mainOrigin = (site) => (site.cdn && site.cdn.mode !== 'function' ? site.cdn.originHost : null);
  // The hosts with edge entries: the domain, www, and a takeover's staging name (so it can be tried first).
  const edgeHosts = (site) => [site.domain, `www.${site.domain}`, ...(site.cdn?.takeover?.staging ? [site.cdn.takeover.staging] : [])];
  const s3Origins = (site) => [mainOrigin(site)].filter(isS3Host);

  // What a private S3 bucket's policy needs so this site's CDN can read it: signed by the distribution, with the
  // site's secret Referer (so no other site on the same distribution can read the bucket).
  function bucketPolicyFor(site) {
    const buckets = [...new Set(s3Origins(site).map((host) => host.replace(/\.s3[.-].*$/, '')))];
    if (!buckets.length || !site.routing?.secret || !site.cdn) return null;
    const account = String(KVS_ARN).split(':')[4];
    return {
      Version: '2012-10-17',
      Statement: [{
        Sid: 'LyrcloudCdnRead', Effect: 'Allow', Principal: { Service: 'cloudfront.amazonaws.com' }, Action: 's3:GetObject',
        Resource: buckets.map((bucket) => `arn:aws:s3:::${bucket}/*`),
        Condition: { StringEquals: { 'AWS:SourceArn': `arn:aws:cloudfront::${account}:distribution/${distributionFor(site.cdn.mode)}`, 'aws:Referer': site.routing.secret } },
      }],
    };
  }

  // Writes the site's edge entries (security, redirects, routing). A site with an S3 origin gets a secret first.
  async function syncEdge(site) {
    if (!KVS_ARN) return site;
    if (s3Origins(site).length && !site.routing?.secret) site = await save(site, { routing: { routes: [], spa: false, ...(site.routing || {}), secret: newEdgeSecret() } });
    const protect = { ...DEFAULT_PROTECT, ...(site.protect || {}) };
    await writeEdge(kvs, KVS_ARN, edgeHosts(site), protect, site.domain, site.routing || null, mainOrigin(site));
    return site;
  }

  async function setRouting(site, body) {
    if (!KVS_ARN) throw new SiteError(503, 'Path routing isn’t switched on for Lyrcloud yet.');
    let routing;
    try {
      routing = cleanRouting(body, site.domain);
    } catch (err) {
      if (err instanceof EdgeError) throw new SiteError(400, err.message);
      throw err;
    }
    if (site.cdn?.mode === 'function' && routing.routes.length) throw new SiteError(400, 'Sites served by an Edge Function route paths in the function itself.');
    const next = await save(site, { routing: { ...routing, ...(site.routing?.secret ? { secret: site.routing.secret } : {}) } });
    return syncEdge(next);
  }

  // Customer-editable records, plus read-only entries for what the CDN and its certificate manage.
  async function recordsOf(site) {
    const sets = await zoneRecords(site.zoneId);
    const endpoint = site.cdn?.status === 'live' ? await routingEndpoint().catch(() => null) : null;
    const out = [];
    for (const set of sets) {
      const name = setName(set);
      if (set.AliasTarget) {
        const target = String(set.AliasTarget.DNSName).toLowerCase().replace(/\.$/, '');
        const cdn = endpoint && target === String(endpoint).toLowerCase().replace(/\.$/, '');
        out.push({ type: set.Type, name, label: name === site.domain ? '@' : name.slice(0, -(site.domain.length + 1)), values: [cdn ? 'Lyrcloud CDN' : `Alias to ${target}`], ttl: null, managed: cdn ? 'cdn' : 'alias' });
        continue;
      }
      if (site.cdn?.validation?.some((v) => v.name === name && set.Type === 'CNAME')) {
        out.push({ ...fromRecordSet(set, site.domain), managed: 'certificate' });
        continue;
      }
      const record = fromRecordSet(set, site.domain);
      if (record) out.push(record);
    }
    return out;
  }

  // ---- adding and removing

  // `records`, when given, is the complete record list to start with (a registrar zone read in full) instead
  // of what public DNS answers for the common names.
  // A public zone for `domain` already in this AWS account but not a site (made by hand before), or null.
  async function existingZone(domain) {
    const listed = await route53.send(new ListHostedZonesByNameCommand({ DNSName: domain, MaxItems: 10 }));
    const zones = (listed.HostedZones || []).filter((zone) => zone.Name === `${domain}.` && !zone.Config?.PrivateZone);
    if (zones.length !== 1) return null; // none, or ambiguous: don't guess
    const zoneId = zones[0].Id.replace('/hostedzone/', '');
    const detail = await route53.send(new GetHostedZoneCommand({ Id: zoneId }));
    const set = await delegationSet();
    const ours = detail.DelegationSet?.Id?.replace('/delegationset/', '') === set.id;
    return { zoneId, nameservers: ours ? set.nameservers : lower(detail.DelegationSet?.NameServers || []), adopted: true };
  }

  // `adopt`: if this account already has a zone for the domain, use it (keeping its records) instead of failing.
  async function addSite({ domain: input, ownerId, ownerEmail, plan, source = 'external', importRecords = true, isStaffCaller = false, records: given, adopt = false }) {
    const domain = cleanDomain(input);
    if (!domain) throw new SiteError(400, 'Enter a domain like example.com.');
    if (await getItem(siteKey(domain))) throw new SiteError(409, `${domain} is already on Lyrcloud.`);
    const limit = SITE_LIMITS[plan || 'launch'];
    if (limit && !isStaffCaller && source === 'external') {
      const mine = (await ctx.itemsOf(ownerId)).filter((item) => item.kind === 'site');
      if (mine.length >= limit) throw new SiteError(409, `Your plan includes ${limit} sites. Upgrade to add more.`);
    }
    const extraLabels = ctx.extraLabels ? await ctx.extraLabels(domain).catch(() => []) : [];
    const records = given || (importRecords ? await currentRecords(domain, { extraLabels }).catch(() => []) : []);
    let zone;
    try {
      zone = await createZone(domain);
    } catch (err) {
      zone = adopt && err instanceof SiteError && err.status === 409 ? await existingZone(domain) : null;
      if (!zone) throw err;
    }
    const { zoneId, nameservers } = zone;
    const site = {
      ...siteKey(domain), kind: 'site', domain, ownerId, ownerEmail: ownerEmail || null, source, zoneId, nameservers,
      status: 'pending', createdAt: now(), importedRecords: records.length, ...(zone.adopted ? { adoptedZone: true } : {}),
    };
    try {
      await putItem(site, { ConditionExpression: 'attribute_not_exists(pk)' });
    } catch (err) {
      if (!zone.adopted) await route53.send(new DeleteHostedZoneCommand({ Id: zoneId })).catch(() => {});
      if (err.name === 'ConditionalCheckFailedException') throw new SiteError(409, `${domain} is already on Lyrcloud.`);
      throw err;
    }
    // An adopted zone keeps what it has; only names and types it lacks are added.
    let changes = records.map((record) => importChange(record, domain));
    if (zone.adopted) {
      // A CNAME can't share its name with anything, so a name the zone already uses keeps what it has.
      const sets = await zoneRecords(zoneId);
      const have = new Set(sets.map((set) => `${setName(set)}|${set.Type}`));
      const names = new Map();
      for (const set of sets) names.set(setName(set), [...(names.get(setName(set)) || []), set.Type]);
      const nameOf = (c) => String(c.ResourceRecordSet.Name).replace(/\.$/, '').replace(/\\052/g, '*');
      changes = changes.filter((c) => {
        const name = nameOf(c);
        const types = names.get(name) || [];
        if (have.has(`${name}|${c.ResourceRecordSet.Type}`)) return false;
        return !(types.length && (c.ResourceRecordSet.Type === 'CNAME' || types.includes('CNAME')));
      });
    }
    // Route 53 takes up to 1000 changes in a batch; a domain's common names are far fewer.
    await change(zoneId, changes, 'Copied when the site was added')
      ?.catch((err) => console.error('record import failed', domain, err.name, err.message));
    return site;
  }

  // Deletes a site and its zone regardless of where it came from (a DNS move that was called off).
  async function discardSite(site) {
    if (site.cdn) throw new SiteError(409, 'Turn the CDN off first.');
    if (site.adoptedZone) {
      await ddb.send(new DeleteCommand({ TableName: TABLE, Key: siteKey(site.domain) }));
      return;
    }
    const sets = await zoneRecords(site.zoneId);
    const deletable = sets.filter((set) => !(['NS', 'SOA'].includes(set.Type) && setName(set) === site.domain));
    await change(site.zoneId, deletable.map((set) => ({ Action: 'DELETE', ResourceRecordSet: set })));
    await route53.send(new DeleteHostedZoneCommand({ Id: site.zoneId }));
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: siteKey(site.domain) }));
  }

  async function removeSite(site) {
    if (site.cdn) throw new SiteError(409, 'Turn the CDN off first.');
    if (site.source === 'registered') throw new SiteError(409, 'This domain is registered with Lyrcloud and uses this DNS. It can’t be removed here.');
    const sets = await zoneRecords(site.zoneId);
    const deletable = sets.filter((set) => !(['NS', 'SOA'].includes(set.Type) && setName(set) === site.domain));
    await change(site.zoneId, deletable.map((set) => ({ Action: 'DELETE', ResourceRecordSet: set })));
    await route53.send(new DeleteHostedZoneCommand({ Id: site.zoneId }));
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: siteKey(site.domain) }));
  }

  // ---- records

  // The apex and www belong to the CDN while it's on (its certificate's CNAMEs always do).
  const cdnHosts = (site) => (site.cdn ? site.cdn.hosts : []);
  async function putRecord(site, record) {
    const refused = recordError(record, site.domain);
    if (refused) throw new SiteError(...refused);
    const name = recordName(record.name, site.domain);
    if (cdnHosts(site).includes(name) && ['A', 'AAAA', 'CNAME'].includes(record.type)) {
      throw new SiteError(409, `${name} is served by the Lyrcloud CDN. Change the CDN’s origin instead, or turn the CDN off.`);
    }
    if (site.cdn?.validation?.some((v) => v.name === name)) throw new SiteError(409, `${name} validates the site’s HTTPS certificate and can’t be changed.`);
    const existing = (await zoneRecords(site.zoneId)).filter((set) => setName(set) === name);
    const conflict = existing.find((set) => (set.Type === 'CNAME') !== (record.type === 'CNAME') && !['NS', 'SOA'].includes(set.Type));
    if (conflict) throw new SiteError(400, `${name} already has a ${conflict.Type} record. A CNAME can’t share its name with other records.`);
    try {
      await change(site.zoneId, [{ Action: 'UPSERT', ResourceRecordSet: route53RecordSet(record, site.domain) }], 'Lyrcloud dashboard');
    } catch (err) {
      if (err.name === 'InvalidChangeBatch' || err.name === 'InvalidInput') throw new SiteError(400, err.message);
      throw err;
    }
  }

  async function deleteRecord(site, type, rawName) {
    const name = recordName(rawName, site.domain);
    if (cdnHosts(site).includes(name) && ['A', 'AAAA', 'CNAME'].includes(type)) throw new SiteError(409, `${name} is served by the Lyrcloud CDN. Turn the CDN off to change it.`);
    const existing = (await zoneRecords(site.zoneId)).find((set) => set.Type === type && setName(set) === name && !set.AliasTarget);
    if (!existing || !['A', 'AAAA', 'CNAME', 'MX', 'TXT'].includes(type)) throw new SiteError(404, 'No such record.');
    if (site.cdn?.validation?.some((v) => v.name === name)) throw new SiteError(409, `${name} validates the site’s HTTPS certificate and can’t be removed.`);
    await change(site.zoneId, [{ Action: 'DELETE', ResourceRecordSet: existing }]);
  }

  // ---- name servers

  async function checkDelegation(site) {
    if (site.status === 'active') return site;
    // Our awsdns names and the white-label names both count, whichever the site was shown.
    const set = await delegationSet();
    const ours = site.nameservers.every((ns) => set.awsNameservers.includes(ns) || BRAND.includes(ns));
    const ok = await delegatedTo(site.domain, ours ? [...set.awsNameservers, ...BRAND] : site.nameservers);
    return save(site, ok ? { status: 'active', activatedAt: now(), checkedAt: now() } : { checkedAt: now() });
  }

  // ---- CDN

  // Validates { mode, origin | fn } and returns the CDN settings (without status), resolving IP origins.
  async function cdnSettings(site, body) {
    if (body?.mode === 'proxy') {
      const raw = String(body.origin || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/\.$/, '');
      if (isIP(raw) === 4) return { mode: 'proxy', origin: raw, originHost: `${ORIGIN_LABEL}.${site.domain}` };
      if (isIP(raw) === 6 || raw.includes(':')) throw new SiteError(400, 'Use an IPv4 address or a host name for the origin.');
      if (isS3Host(raw)) throw new SiteError(400, 'To serve a site from an S3 bucket, choose “Cloud app” and enter the bucket’s address.');
      const host = cleanDomain(raw) || (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(raw) ? raw : null);
      if (!host) throw new SiteError(400, 'Enter your server’s IPv4 address or host name, like 203.0.113.10 or origin.example.net.');
      if ([site.domain, `www.${site.domain}`].includes(host)) {
        throw new SiteError(400, `The origin can’t be ${host} itself, because that will point at the CDN. Use your server’s IP address or another host name.`);
      }
      return { mode: 'proxy', origin: host, originHost: host };
    }
    if (body?.mode === 'app') {
      if (!APP_DISTRIBUTION_ID) throw new SiteError(503, 'Putting cloud apps behind the CDN isn’t switched on yet.');
      const host = String(body.origin || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/\.$/, '');
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || isIP(host)) throw new SiteError(400, 'Enter your app’s own address, like web-abc.a.run.app.');
      if ([site.domain, `www.${site.domain}`].includes(host)) throw new SiteError(400, 'Use the app’s own address, not this domain.');
      if (isS3Host(host)) {
        const region = process.env.AWS_REGION || 'us-east-1';
        const m = /^([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])\.s3[.-](?:([a-z0-9-]+)\.)?amazonaws\.com$/.exec(host);
        if (!m || m[1].includes('.')) throw new SiteError(400, 'Enter the bucket’s address, like my-site.s3.us-east-1.amazonaws.com.');
        if ((m[2] || 'us-east-1') !== region) throw new SiteError(400, `The bucket needs to be in ${region} for now.`);
        return { mode: 'app', origin: host, originHost: `${m[1]}.s3.${region}.amazonaws.com` };
      }
      return { mode: 'app', origin: host, originHost: host };
    }
    if (body?.mode === 'function') {
      const fn = String(body.fn || '').trim().toLowerCase();
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(fn)) throw new SiteError(400, 'Choose one of your Edge Functions.');
      const item = FUNCTIONS_TABLE ? await getItem({ pk: `fn#${fn}`, sk: 'fn' }, FUNCTIONS_TABLE) : null;
      if (!item || item.ownerId !== site.ownerId) throw new SiteError(404, `You don’t have an Edge Function called ${fn}.`);
      return { mode: 'function', fn };
    }
    throw new SiteError(400, 'Send { "mode": "proxy", "origin": "…" }, { "mode": "app", "origin": "…" }, { "mode": "function", "fn": "…" } or { "mode": "off" }.');
  }

  // Which hosts the CDN covers: the domain, and www unless www points somewhere other than the site.
  async function hostsFor(site) {
    const www = `www.${site.domain}`;
    const sets = await zoneRecords(site.zoneId);
    const wwwSet = sets.find((set) => setName(set) === www && ['A', 'AAAA', 'CNAME'].includes(set.Type));
    if (!wwwSet || wwwSet.Type !== 'CNAME') return [site.domain, www];
    const target = String(wwwSet.ResourceRecords?.[0]?.Value || '').toLowerCase().replace(/\.$/, '');
    return target === site.domain ? [site.domain, www] : [site.domain];
  }

  // A cloud app served from a private S3 bucket also fills the distribution's "bucket" origin.
  const originParam = (cdn) => (cdn.mode === 'function' ? [{ Name: 'fn', Value: cdn.fn }]
    : [{ Name: 'origin', Value: cdn.originHost }, ...(cdn.mode === 'app' && isS3Host(cdn.originHost) ? bucketParams(cdn.originHost) : [])]);
  // bucket.s3.us-east-1.amazonaws.com -> the bucket's name (the distribution's bucket origin is in this Region).
  const bucketParams = (host) => [{ Name: 'bucket', Value: host.replace(/\.s3[.-].*$/, '') }];
  const distributionFor = (mode) => (mode === 'proxy' ? PROXY_DISTRIBUTION_ID : mode === 'app' ? APP_DISTRIBUTION_ID : FUNCTION_DISTRIBUTION_ID);
  const STAGING_LABEL = 'lyr-cdn';
  const ourDistributions = () => [PROXY_DISTRIBUTION_ID, APP_DISTRIBUTION_ID, FUNCTION_DISTRIBUTION_ID].filter(Boolean);

  // Standard distributions in this account that already have the domain or www as an alternate name
  // (the apex and www can sit on two different ones).
  async function existingDistribution(site) {
    const names = [site.domain, `www.${site.domain}`];
    const sources = {};
    let Marker;
    do {
      const { DistributionList: list } = await cloudfront.send(new ListDistributionsCommand({ Marker }));
      for (const dist of list?.Items || []) {
        if (ourDistributions().includes(dist.Id)) continue;
        const aliases = (dist.Aliases?.Items || []).map((a) => a.toLowerCase());
        for (const name of names) if (aliases.includes(name)) sources[name] = dist.Id;
      }
      Marker = list?.IsTruncated ? list.NextMarker : undefined;
    } while (Marker);
    const hosts = names.filter((name) => sources[name]);
    return hosts.length ? { from: sources[hosts[0]], hosts, sources } : null;
  }

  // Moves each host onto the tenant (forward) or back to the distribution it came from. Safe to repeat.
  async function moveDomains(cdn, back) {
    for (const host of cdn.takeover.hosts) {
      const from = cdn.takeover.sources?.[host] || cdn.takeover.from;
      const target = back ? { DistributionId: from } : { DistributionTenantId: cdn.tenantId };
      let ETag;
      if (back) {
        const got = await cloudfront.send(new GetDistributionCommand({ Id: from }));
        if ((got.Distribution?.DistributionConfig?.Aliases?.Items || []).includes(host)) continue;
        ETag = got.ETag;
      } else {
        const got = await cloudfront.send(new GetDistributionTenantCommand({ Identifier: cdn.tenantId }));
        if (got.DistributionTenant.Domains.some(({ Domain }) => Domain === host)) continue;
        ETag = got.ETag;
      }
      await cloudfront.send(new UpdateDomainAssociationCommand({ Domain: host, TargetResource: target, IfMatch: ETag }));
    }
  }
  const tenantName = (domain) => `site-${domain.replace(/[^a-z0-9-]/g, '-')}`.slice(0, 120);

  // An IP origin gets lyr-origin.<domain> in the site's own zone, since CloudFront origins are host names.
  async function writeOriginRecord(site, cdn) {
    if (cdn.mode !== 'proxy' || cdn.originHost !== `${ORIGIN_LABEL}.${site.domain}`) return;
    await change(site.zoneId, [{ Action: 'UPSERT', ResourceRecordSet: { Name: cdn.originHost, Type: 'A', TTL: 300, ResourceRecords: [{ Value: cdn.origin }] } }], 'Lyrcloud CDN origin');
  }

  async function setCdn(site, body) {
    if (body?.mode === 'off') return turnCdnOff(site);
    if (!cdnOn()) throw new SiteError(503, 'The Lyrcloud CDN isn’t switched on yet.');
    if (site.status !== 'active') throw new SiteError(409, 'Point the domain at Lyrcloud’s name servers first. The CDN can be turned on once they’re in place.');
    if (site.cdn && site.cdn.status === 'removing') throw new SiteError(409, 'The CDN is still turning off. Try again in a few minutes.');
    if (site.cdn && ['proxy', 'function', 'app'].includes(body?.mode) && site.cdn.mode !== body.mode) {
      throw new SiteError(409, 'Turn the CDN off before switching between your own server, a cloud app and an Edge Function.');
    }
    const settings = await cdnSettings(site, body);
    if (site.cdn) {
      // Same mode, new origin: update the tenant in place (or just the settings, if it isn't made yet).
      await writeOriginRecord(site, settings);
      const cdn = { ...site.cdn, ...settings };
      if (site.cdn.tenantId) {
        const { DistributionTenant: tenant, ETag } = await cloudfront.send(new GetDistributionTenantCommand({ Identifier: site.cdn.tenantId }));
        await cloudfront.send(new UpdateDistributionTenantCommand({
          Id: tenant.Id, IfMatch: ETag, DistributionId: tenant.DistributionId, Domains: tenant.Domains.map(({ Domain }) => ({ Domain })),
          Parameters: originParam(cdn), Customizations: tenant.Customizations, Enabled: true,
        }));
      }
      return syncEdge(await save(site, { cdn }));
    }
    let hosts = await hostsFor(site);
    const takeover = await existingDistribution(site);
    if (takeover) hosts = [...new Set([site.domain, ...hosts, ...takeover.hosts])];
    const staging = takeover ? `${STAGING_LABEL}.${site.domain}` : null;
    await writeOriginRecord(site, settings);
    const cert = await acm.send(new RequestCertificateCommand({
      DomainName: site.domain, SubjectAlternativeNames: [...hosts, ...(staging ? [staging] : [])].filter((host) => host !== site.domain), ValidationMethod: 'DNS',
      IdempotencyToken: site.domain.replace(/[^a-z0-9]/g, '').slice(0, 32), Tags: [{ Key: 'lyrcloud', Value: 'site' }, { Key: 'site', Value: site.domain }],
      Options: { CertificateTransparencyLoggingPreference: 'ENABLED' },
    }));
    const next = await syncEdge(await save(site, { cdn: { ...settings, hosts, ...(takeover ? { takeover: { ...takeover, staging } } : {}), status: 'certificate', certificateArn: cert.CertificateArn, startedAt: now(), message: 'Issuing the HTTPS certificate.' } }));
    return advanceCdn(next);
  }

  async function turnCdnOff(site) {
    if (!site.cdn) return site;
    if (site.cdn.status === 'removing') return site;
    // Put the domain's own records back first, so visitors go straight to the old destination.
    // Domains taken over from another distribution go back to it, before their old records return.
    if (site.cdn.takeover?.moved) {
      try {
        await moveDomains(site.cdn, true);
      } catch (err) {
        if (err.name !== 'NoSuchDistribution') throw err;
      }
    }
    if (site.cdn.status === 'live') await restoreRecords(site);
    const cdn = { ...site.cdn, status: 'removing', message: 'Turning the CDN off.' };
    if (cdn.takeover) cdn.takeover = { ...cdn.takeover, moved: false };
    if (cdn.tenantId) {
      try {
        const { DistributionTenant: tenant, ETag } = await cloudfront.send(new GetDistributionTenantCommand({ Identifier: cdn.tenantId }));
        if (tenant.Enabled) {
          await cloudfront.send(new UpdateDistributionTenantCommand({
            Id: tenant.Id, IfMatch: ETag, DistributionId: tenant.DistributionId, Domains: tenant.Domains.map(({ Domain }) => ({ Domain })),
            Parameters: tenant.Parameters, Customizations: tenant.Customizations, Enabled: false,
          }));
        }
      } catch (err) {
        if (err.name !== 'EntityNotFound') throw err;
        delete cdn.tenantId;
      }
    }
    return advanceCdn(await save(site, { cdn }));
  }

  // Keeps the apex and www record sets that the CDN's aliases replace, then points them at CloudFront.
  async function switchToCdn(site) {
    const endpoint = await routingEndpoint();
    const sets = await zoneRecords(site.zoneId);
    const ours = (set) => set.AliasTarget && String(set.AliasTarget.DNSName).toLowerCase().replace(/\.$/, '') === String(endpoint).toLowerCase().replace(/\.$/, '');
    const previous = sets.filter((set) => site.cdn.hosts.includes(setName(set)) && ['A', 'AAAA', 'CNAME'].includes(set.Type) && !ours(set));
    const alias = (name, type) => ({ Action: 'UPSERT', ResourceRecordSet: { Name: name, Type: type, AliasTarget: { HostedZoneId: CLOUDFRONT_ZONE, DNSName: endpoint, EvaluateTargetHealth: false } } });
    await change(site.zoneId, [
      ...previous.map((set) => ({ Action: 'DELETE', ResourceRecordSet: set })),
      ...site.cdn.hosts.flatMap((host) => [alias(host, 'A'), alias(host, 'AAAA')]),
    ], 'Lyrcloud CDN on');
    return previous;
  }

  async function restoreRecords(site) {
    const sets = await zoneRecords(site.zoneId);
    const endpoint = String(await routingEndpoint()).toLowerCase().replace(/\.$/, '');
    const aliases = sets.filter((set) => set.AliasTarget && site.cdn.hosts.includes(setName(set)) && String(set.AliasTarget.DNSName).toLowerCase().replace(/\.$/, '') === endpoint);
    await change(site.zoneId, [
      ...aliases.map((set) => ({ Action: 'DELETE', ResourceRecordSet: set })),
      ...(site.cdn.previous || []).map((set) => ({ Action: 'CREATE', ResourceRecordSet: set })),
    ], 'Lyrcloud CDN off');
  }

  // Moves an in-progress CDN change on as far as it can go right now. Never throws for AWS being slow.
  async function advanceCdn(site) {
    const cdn = site.cdn;
    if (!cdn || cdn.status === 'live') return site;
    try {
      if (cdn.status === 'certificate') {
        const { Certificate: cert } = await acm.send(new DescribeCertificateCommand({ CertificateArn: cdn.certificateArn }));
        const options = (cert.DomainValidationOptions || []).filter((option) => option.ResourceRecord);
        if (options.length && !cdn.validation) {
          const validation = [...new Map(options.map(({ ResourceRecord: r }) => [r.Name, { name: r.Name.replace(/\.$/, ''), value: r.Value }])).values()];
          await change(site.zoneId, validation.map((v) => ({ Action: 'UPSERT', ResourceRecordSet: { Name: v.name, Type: 'CNAME', TTL: 300, ResourceRecords: [{ Value: v.value }] } })), 'Certificate validation');
          site = await save(site, { cdn: { ...cdn, validation } });
        }
        if (cert.Status === 'FAILED' || cert.Status === 'VALIDATION_TIMED_OUT') {
          return save(site, { cdn: { ...site.cdn, status: 'error', message: `The certificate couldn’t be issued (${cert.FailureReason || cert.Status}). Turn the CDN off and on to try again.` } });
        }
        if (cert.Status !== 'ISSUED') return site;
        const made = await cloudfront.send(new CreateDistributionTenantCommand({
          DistributionId: distributionFor(site.cdn.mode), Name: tenantName(site.domain), Enabled: true,
          Domains: (site.cdn.takeover ? [site.cdn.takeover.staging] : site.cdn.hosts).map((Domain) => ({ Domain })), Parameters: originParam(site.cdn),
          Customizations: tenantCustomizations(site.protect, site.cdn.certificateArn, FIREWALL_ARN),
          Tags: { Items: [{ Key: 'lyrcloud', Value: 'site' }, { Key: 'site', Value: site.domain }] },
        }));
        return advanceCdn(await save(site, { cdn: { ...site.cdn, status: 'deploying', tenantId: made.DistributionTenant.Id, message: 'Deploying to CloudFront’s edge locations.' } }));
      }
      if (cdn.status === 'deploying') {
        const { DistributionTenant: tenant } = await cloudfront.send(new GetDistributionTenantCommand({ Identifier: cdn.tenantId }));
        if (tenant.Status !== 'Deployed') return site;
        let next = cdn;
        if (cdn.takeover && !cdn.takeover.moved) {
          await moveDomains(cdn, false);
          next = { ...cdn, takeover: { ...cdn.takeover, moved: true, movedAt: now() } };
          site = await save(site, { cdn: next });
        }
        const previous = await switchToCdn(site);
        // The tenant keeps the staging name (it has no DNS record), so it never ends up with no domains
        // when they move back to the old distribution.
        return save(site, { cdn: { ...next, status: 'live', previous, liveAt: now(), message: null } });
      }
      if (cdn.status === 'removing') {
        if (cdn.tenantId) {
          let found;
          try {
            found = await cloudfront.send(new GetDistributionTenantCommand({ Identifier: cdn.tenantId }));
          } catch (err) {
            if (err.name !== 'EntityNotFound') throw err;
          }
          if (found) {
            if (found.DistributionTenant.Enabled || found.DistributionTenant.Status !== 'Deployed') return site;
            await cloudfront.send(new DeleteDistributionTenantCommand({ Id: cdn.tenantId, IfMatch: found.ETag }));
          }
        }
        // The certificate goes once nothing uses it; its validation CNAMEs and any origin record with it.
        if (cdn.certificateArn) {
          await acm.send(new DeleteCertificateCommand({ CertificateArn: cdn.certificateArn })).catch((err) => {
            if (err.name !== 'ResourceNotFoundException') throw err;
          });
        }
        const sets = await zoneRecords(site.zoneId);
        const leftovers = sets.filter((set) => (cdn.validation || []).some((v) => v.name === setName(set) && set.Type === 'CNAME')
          || (cdn.mode === 'proxy' && setName(set) === `${ORIGIN_LABEL}.${site.domain}`));
        await change(site.zoneId, leftovers.map((set) => ({ Action: 'DELETE', ResourceRecordSet: set })), 'Lyrcloud CDN removed');
        return save(site, {}, ['cdn']);
      }
    } catch (err) {
      if (err.name === 'CNAMEAlreadyExists' || err.name === 'EntityAlreadyExists') {
        return save(site, { cdn: { ...cdn, status: 'error', message: 'A CloudFront distribution in another AWS account already serves this domain. Remove the domain there first, then turn the CDN off and on.' } });
      }
      if (err.name === 'ResourceInUseException' || err.name === 'PreconditionFailed' || err.name === 'ThrottlingException' || err.name === 'TooManyRequestsException') return site;
      console.error('CDN step failed', site.domain, cdn.status, err.name, err.message);
      return site;
    }
    return site;
  }

  // Clears CloudFront's cache for the site, and the router's own cache for an Edge Function.
  async function purge(site, body) {
    if (site.cdn?.status !== 'live') throw new SiteError(409, 'The CDN isn’t on for this site.');
    const paths = Array.isArray(body?.paths) && body.paths.length ? body.paths.map(String) : ['/*'];
    if (paths.length > 30 || !paths.every((p) => /^\/[^\s]{0,500}$/.test(p))) throw new SiteError(400, 'Send up to 30 paths, each starting with /, like /index.html or /blog/*.');
    await cloudfront.send(new CreateInvalidationForDistributionTenantCommand({
      Id: site.cdn.tenantId, InvalidationBatch: { CallerReference: randomUUID(), Paths: { Quantity: paths.length, Items: paths } },
    }));
    if (site.cdn.mode === 'function' && FUNCTIONS_TABLE) {
      await ddb.send(new UpdateCommand({
        TableName: FUNCTIONS_TABLE, Key: { pk: `fn#${site.cdn.fn}`, sk: 'fn' },
        UpdateExpression: 'ADD cacheVersion :one', ExpressionAttributeValues: { ':one': 1 }, ConditionExpression: 'attribute_exists(pk)',
      })).catch((err) => console.error('router cache purge failed', site.cdn.fn, err.name));
    }
    return { purged: paths };
  }

  // ---- security and redirects (edge.mjs)

  async function setProtect(site, body) {
    if (!KVS_ARN) throw new SiteError(503, 'Security rules aren’t switched on for Lyrcloud yet.');
    let protect;
    try {
      protect = cleanProtect({ ...DEFAULT_PROTECT, ...(site.protect || {}), ...(body || {}) }, site.domain);
    } catch (err) {
      if (err instanceof EdgeError) throw new SiteError(400, err.message);
      throw err;
    }
    if (protect.ips.allow.length && protect.ips.block.length) throw new SiteError(400, 'Use either an allow list or a block list of IP addresses, not both.');
    if (protect.attack === 'on') await ensureAttackKey(kvs, KVS_ARN);
    await writeEdge(kvs, KVS_ARN, edgeHosts(site), protect, site.domain, site.routing || null, mainOrigin(site));
    // The firewall and country rules belong to the CDN tenant; update it if it exists.
    if (site.cdn?.tenantId) {
      const { DistributionTenant: tenant, ETag } = await cloudfront.send(new GetDistributionTenantCommand({ Identifier: site.cdn.tenantId }));
      await cloudfront.send(new UpdateDistributionTenantCommand({
        Id: tenant.Id, IfMatch: ETag, DistributionId: tenant.DistributionId, Domains: tenant.Domains.map(({ Domain }) => ({ Domain })),
        Parameters: tenant.Parameters, Customizations: tenantCustomizations(protect, tenant.Customizations?.Certificate?.Arn || site.cdn.certificateArn, FIREWALL_ARN), Enabled: tenant.Enabled,
      }));
    }
    return save(site, { protect });
  }

  // ---- routes

  async function owned(domain, who) {
    const site = await getItem(siteKey(cleanDomain(domain) || '-'));
    if (!site || (site.ownerId !== who.userId && !ctx.isStaff(who.role))) return null;
    return site;
  }

  async function routes(event, method, path, who) {
    const { json, error, parseJson } = ctx;
    try {
      if (path === '/domains/sites') {
        if (method === 'GET') {
          const mine = (await ctx.itemsOf(who.userId)).filter((item) => item.kind === 'site');
          return json(200, { sites: mine.map((site) => publicSite(site)), cdnAvailable: cdnOn(), limit: SITE_LIMITS[who.plan || 'launch'] || null });
        }
        if (method === 'POST') {
          const body = parseJson(event);
          const site = await addSite({ domain: body?.domain, ownerId: who.userId, ownerEmail: who.email, plan: who.plan, isStaffCaller: ctx.isStaff(who.role) });
          return json(201, { site: publicSite(await checkDelegation(site)) });
        }
        return error(404, 'not_found');
      }
      const match = path.match(/^\/domains\/sites\/([^/]+)(\/records|\/cdn|\/routing|\/purge|\/protect|\/dnssec|\/email|\/email\/destinations|\/stats|\/security|\/dmarc|\/backups(?:\/[0-9-]+(?:\/restore)?)?)?$/);
      if (!match) return error(404, 'not_found');
      let site = await owned(decodeURIComponent(match[1]), who);
      if (!site) return error(404, 'That site isn’t in your account.');
      const part = match[2];
      if (!part) {
        if (method === 'GET') {
          site = await advanceCdn(await checkDelegation(site));
          if (site.dnssec && site.dnssec.status !== 'on' && dnssec()) site = await dnssec().advance(site);
          if (site.email?.status === 'setting-up' && mail()) site = await mail().advance(site);
          return json(200, { site: publicSite(site, await recordsOf(site)) });
        }
        if (method === 'DELETE') {
          await removeSite(site);
          return json(200, { deleted: true });
        }
        return error(404, 'not_found');
      }
      if (part?.startsWith('/backups')) return await backupRoutes(event, method, site, part, who);
      if (part === '/records') {
        if (method === 'PUT') await putRecord(site, parseJson(event));
        else if (method === 'DELETE') await deleteRecord(site, event.queryStringParameters?.type, event.queryStringParameters?.name);
        else return error(404, 'not_found');
        return json(200, { saved: true });
      }
      if (part === '/cdn' && method === 'PUT') return json(200, { site: publicSite(await setCdn(site, parseJson(event))) });
      if (part === '/routing' && method === 'PUT') return json(200, { site: publicSite(await setRouting(site, parseJson(event))) });
      if (part === '/purge' && method === 'POST') return json(200, await purge(site, parseJson(event)));
      if (part === '/protect' && method === 'PUT') return json(200, { site: publicSite(await setProtect(site, parseJson(event))) });
      if (part === '/dnssec' && method === 'PUT') {
        if (!dnssec()) return error(503, 'DNSSEC isn’t switched on for Lyrcloud yet.');
        const body = parseJson(event);
        site = body?.enabled === true ? await dnssec().enable(site) : body?.enabled === false ? await dnssec().disable(site) : null;
        if (!site) return error(400, 'Send { "enabled": true | false }.');
        return json(200, { site: publicSite(site) });
      }
      if (part === '/email') {
        if (!mail()) return error(503, 'Email forwarding isn’t switched on for Lyrcloud yet.');
        if (method === 'GET') return json(200, { email: mail().publicState(site), destinations: await mail().destinations(site.ownerId) });
        if (method === 'PUT') {
          const body = parseJson(event);
          site = body?.enabled === false ? await mail().disable(site) : await mail().enable(site, body?.routes, { replaceMx: body?.replaceMx === true });
          return json(200, { email: mail().publicState(site), destinations: await mail().destinations(site.ownerId) });
        }
        return error(404, 'not_found');
      }
      if (part === '/email/destinations') {
        if (!mail()) return error(503, 'Email forwarding isn’t switched on for Lyrcloud yet.');
        if (method === 'POST') {
          const added = await mail().addDestination(site.ownerId, parseJson(event)?.address, `https://${event.requestContext?.domainName}/public/mail/verify`);
          return json(200, { destination: added, destinations: await mail().destinations(site.ownerId) });
        }
        if (method === 'DELETE') {
          const address = String(event.queryStringParameters?.address || '').toLowerCase();
          if ((site.email?.routes || []).some((route) => route.to === address)) return error(409, 'An address still forwards there. Change that first.');
          await mail().removeDestination(site.ownerId, address);
          return json(200, { destinations: await mail().destinations(site.ownerId) });
        }
        return error(404, 'not_found');
      }
      if (part === '/stats' && method === 'GET') {
        if (!logs || !CDN_LOG_GROUP) return error(503, 'Traffic statistics aren’t switched on for Lyrcloud yet.');
        const range = event.queryStringParameters?.range in STATS_RANGES ? event.queryStringParameters.range : '7d';
        try {
          return json(200, { stats: await siteStats(logs, CDN_LOG_GROUP, [site.domain, `www.${site.domain}`], range) });
        } catch (err) {
          if (err.status === 504) return error(504, err.message);
          throw err;
        }
      }
      if (part === '/dmarc') {
        if (!ctx.dmarc) return error(503, 'DMARC reports aren’t switched on for Lyrcloud yet.');
        const name = `_dmarc.${site.domain}`;
        const currentRecord = async () => (await zoneRecords(site.zoneId))
          .filter((set) => set.Type === 'TXT' && setName(set) === name).map((set) => fromRecordSet(set, site.domain)?.values || []).flat()
          .find((v) => /^v=DMARC1/i.test(v)) || null;
        if (method === 'PUT') {
          const policy = parseJson(event)?.policy;
          if (!['none', 'quarantine', 'reject'].includes(policy)) return error(400, 'Send { "policy": "none" | "quarantine" | "reject" }.');
          const value = suggestRecord(await currentRecord(), policy);
          await putRecord(site, { type: 'TXT', name: '_dmarc', values: [value], ttl: 300 });
          return json(200, { record: value, reporting: true });
        }
        if (method !== 'GET') return error(404, 'not_found');
        const range = event.queryStringParameters?.range in DMARC_RANGES ? event.queryStringParameters.range : '30d';
        const record = await currentRecord();
        return json(200, { dmarc: await ctx.dmarc.summary(site.domain, range), record, reporting: reportsHere(record), suggested: suggestRecord(record), address: 'dmarc@lyrcloud.com' });
      }
      if (part === '/security') {
        if (method === 'PUT') {
          const body = parseJson(event);
          if (typeof body?.alerts !== 'boolean') return error(400, 'Send { "alerts": true | false }.');
          site = await save(site, { securityAlerts: body.alerts });
          return json(200, { alerts: site.securityAlerts !== false });
        }
        if (method !== 'GET') return error(404, 'not_found');
        if (!logs || !SHIELD_LOG_GROUP) return error(503, 'Security events aren’t switched on for Lyrcloud yet.');
        const range = event.queryStringParameters?.range in STATS_RANGES ? event.queryStringParameters.range : '7d';
        try {
          return json(200, { security: await siteSecurity(logs, SHIELD_LOG_GROUP, [site.domain, `www.${site.domain}`], range), alerts: site.securityAlerts !== false });
        } catch (err) {
          if (err.status === 504) return error(504, err.message);
          throw err;
        }
      }
      return error(404, 'not_found');
    } catch (err) {
      if (err instanceof SiteError || err instanceof DnssecError || err instanceof MailError) return error(err.status, err.message);
      throw err;
    }
  }

  // The scheduled run: name server checks for pending sites, and CDN changes in progress.
  async function tickSite(site) {
    let next = site;
    if (next.status !== 'active') next = await checkDelegation(next);
    if (next.cdn && next.cdn.status !== 'live') next = await advanceCdn(next);
    if (next.dnssec && next.dnssec.status !== 'on' && dnssec()) next = await dnssec().advance(next);
    if (next.email?.status === 'setting-up' && mail()) next = await mail().advance(next);
    return next;
  }


  // ---- restore points (site-backups.mjs, from Lyr Backup's nightly files)

  async function backupRoutes(event, method, site, part, who) {
    const { json, error, parseJson } = ctx;
    const backups = ctx.siteBackups?.();
    if (!backups) return error(503, 'Backups aren’t switched on for Lyrcloud yet.');
    const [, , id, restore] = part.split('/');
    if (!id && method === 'GET') {
      const { points, keep } = await backups.list(site.domain, who.plan);
      return json(200, { points, keep, plan: who.plan });
    }
    if (!id) return error(404, 'not_found');
    const snap = await backups.read(site.domain, id, who.plan);
    if (!snap || snap.ownerId !== site.ownerId) return error(404, `There’s no restore point ${id} for ${site.domain} on your plan.`);
    const plan = dnsRestorePlan(site, snap.records || [], await zoneRecords(site.zoneId));
    const rulesThen = snap.site?.protect || null;
    const rulesDiffer = JSON.stringify(rulesThen || null) !== JSON.stringify(site.protect || null);
    if (!restore && method === 'GET') {
      return json(200, {
        point: snap.point, records: (snap.records || []).map((set) => publicSet(set, site.domain)),
        restore: { add: plan.add, remove: plan.remove, change: plan.change, rulesDiffer: rulesDiffer && Boolean(rulesThen) },
        zoneFile: zoneFile(site.domain, snap.records || [], snap.point.id),
      });
    }
    if (restore && method === 'POST') {
      const body = parseJson(event) || {};
      const out = { dns: 0, rules: false };
      if (body.dns !== false && plan.changes.length) {
        try {
          await change(site.zoneId, plan.changes, `Lyrcloud restore ${snap.point.id}`);
        } catch (err) {
          if (err.name === 'InvalidChangeBatch' || err.name === 'InvalidInput') throw new SiteError(400, `Route 53 refused the restore: ${err.message}`);
          throw err;
        }
        out.dns = plan.changes.length;
      }
      if (body.rules === true && rulesThen && rulesDiffer) {
        await setProtect(site, rulesThen);
        out.rules = true;
      }
      return json(200, { restored: out, point: snap.point });
    }
    return error(404, 'not_found');
  }

  return {
    routes, addSite, discardSite, tickSite, publicSite, delegationSet, createZone, checkDelegation, advanceCdn, putRecord, deleteRecord, recordsOf, save, zoneRecords, change,
    getSite: (domain) => getItem(siteKey(domain)),
  };
}
