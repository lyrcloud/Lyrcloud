// Lyrcloud Links (rules in links.mjs): short links, customer domains, click counting from the links CDN's logs,
// and the /links routes. Used by the API (/links routes and { task: 'links-stats' } every 15 minutes).
//
// Data table rows:
//   lko#<owner>        sk <id>       { ns, slug, target, title, clicks, createdAt, updatedAt }
//   lk#<ns>            sk <slug>     { owner, id }                      who owns a slug ("@" is the shared domain)
//   lkd#<id>           sk <day>      { clicks, "c:US", "d:mobile", "r:twitter.com" }   daily counts (90-day TTL)
//   lkdom#<owner>      sk <domain>   { status, certificateArn, validation, tenantId, message, createdAt }
//   lkdomain#<domain>  sk d          { owner }
//   lkusage#<owner>    sk <month>    { clicks, chargedCents }
import { gunzipSync } from 'node:zlib';
import { DeleteCertificateCommand, DescribeCertificateCommand, RequestCertificateCommand } from '@aws-sdk/client-acm';
import {
  CreateDistributionTenantCommand, DeleteDistributionTenantCommand, GetConnectionGroupCommand, GetDistributionTenantCommand,
  ListConnectionGroupsCommand, UpdateDistributionTenantCommand,
} from '@aws-sdk/client-cloudfront';
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  cleanLink, dailyKey, domainError, domainKey, domainsPk, LINK_ID_RE, LinkInputError, linkLimitsFor, linksPk, newLinkId, objectKey,
  overageCents, randomSlug, rootKey, SHARED_ALIAS, slugKey, STATS_DAYS, summarize, tally, targetError, usageKey,
} from './links.mjs';
import { StorageError } from './storage.mjs';

const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);
const LOG_FILES_PER_RUN = 200;
const LOG_PREFIX = 'AWSLogs/'; // where CloudFront's log delivery writes

// deps: { ddb, s3, acm, cloudfront, dataTable, creditTable?, bucket, logsBucket, sharedUrl, tenantDistribution, planOf }
export function createLinkService(deps) {
  const T = () => deps.dataTable;
  const fail = (status, message) => new StorageError(status, message);
  const nowIso = () => new Date().toISOString();
  const get = async (Key) => (await deps.ddb.send(new GetCommand({ TableName: T(), Key, ConsistentRead: true }))).Item;
  const put = (Item, extra = {}) => deps.ddb.send(new PutCommand({ TableName: T(), Item, ...extra }));
  const del = (Key) => deps.ddb.send(new DeleteCommand({ TableName: T(), Key }));
  async function queryAll(input) {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await deps.ddb.send(new QueryCommand({ TableName: T(), ...input, ExclusiveStartKey }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }
  const clean = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof LinkInputError) throw fail(400, err.message);
      throw err;
    }
  };
  const sharedHost = () => (deps.sharedUrl ? new URL(deps.sharedUrl).host : SHARED_ALIAS);
  const shortUrl = (ns, slug) => (ns === '@' ? `${deps.sharedUrl || `https://${SHARED_ALIAS}`}/${slug}` : `https://${ns}/${slug}`);
  const publicLink = (row) => ({ id: row.sk, domain: row.ns === '@' ? sharedHost() : row.ns, slug: row.slug, url: shortUrl(row.ns, row.slug), target: row.target, title: row.title || null, clicks: row.clicks || 0, createdAt: row.createdAt, updatedAt: row.updatedAt || null });

  const linksOf = (owner) => queryAll({ KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': linksPk(owner) } });
  const domainsOf = (owner) => queryAll({ KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': domainsPk(owner) } });
  async function linkOf(owner, id) {
    if (!LINK_ID_RE.test(String(id))) throw fail(404, 'No such link.');
    const row = await get({ pk: linksPk(owner), sk: id });
    if (!row) throw fail(404, 'No such link.');
    return row;
  }
  const writeObject = (key, target) => deps.s3.send(new PutObjectCommand({ Bucket: deps.bucket, Key: key, Body: '', ContentType: 'text/plain', WebsiteRedirectLocation: target }));

  async function createLink(owner, plan, body = {}) {
    if (!deps.bucket) throw fail(503, 'Links aren’t switched on yet.');
    const domains = await domainsOf(owner);
    const fields = clean(() => cleanLink({ ...body, ownDomains: domains.map((d) => d.sk) }));
    let ns = '@';
    if (body.domain && body.domain !== SHARED_ALIAS && body.domain !== sharedHost()) {
      const domain = domains.find((d) => d.sk === String(body.domain).toLowerCase());
      if (!domain) throw fail(400, `${body.domain} isn’t one of your link domains. Add it first.`);
      if (domain.status !== 'live') throw fail(400, `${domain.sk} isn’t ready yet (${domain.status}).`);
      ns = domain.sk;
    }
    const limit = linkLimitsFor(plan).links;
    if ((await linksOf(owner)).length >= limit) throw fail(403, `Your plan includes ${limit.toLocaleString('en')} links. Delete some, or upgrade your plan.`);
    const id = newLinkId();
    let slug = fields.slug;
    for (let attempt = 0; ; attempt += 1) {
      const candidate = slug || randomSlug(attempt < 5 ? 6 : 8);
      try {
        await put({ ...slugKey(ns, candidate), owner, id }, { ConditionExpression: 'attribute_not_exists(pk)' });
        slug = candidate;
        break;
      } catch (err) {
        if (err.name !== 'ConditionalCheckFailedException') throw err;
        if (fields.slug) throw fail(409, `${shortUrl(ns, fields.slug)} is taken. Pick another slug.`);
        if (attempt > 10) throw fail(503, 'Couldn’t find a free short name. Try again.');
      }
    }
    await writeObject(objectKey(ns, slug), fields.target);
    const row = { pk: linksPk(owner), sk: id, ns, slug, target: fields.target, title: fields.title || null, clicks: 0, createdAt: nowIso() };
    await put(row);
    return publicLink(row);
  }
  async function updateLink(owner, id, body = {}) {
    const row = await linkOf(owner, id);
    const domains = await domainsOf(owner);
    const fields = clean(() => cleanLink({ ...body, ownDomains: domains.map((d) => d.sk) }, { target: row.target, title: row.title }));
    if (fields.target !== row.target) await writeObject(objectKey(row.ns, row.slug), fields.target);
    const next = { ...row, target: fields.target, title: fields.title ?? null, updatedAt: nowIso() };
    await put(next);
    return publicLink(next);
  }
  async function deleteLink(owner, id) {
    const row = await linkOf(owner, id);
    await deps.s3.send(new DeleteObjectCommand({ Bucket: deps.bucket, Key: objectKey(row.ns, row.slug) }));
    await del(slugKey(row.ns, row.slug));
    await del({ pk: row.pk, sk: row.sk });
    return { deleted: id };
  }
  async function linkStats(owner, id, days = 30) {
    const row = await linkOf(owner, id);
    const from = new Date(Date.now() - (days - 1) * 86400_000).toISOString().slice(0, 10);
    const rows = await queryAll({ KeyConditionExpression: 'pk = :pk AND sk >= :from', ExpressionAttributeValues: { ':pk': `lkd#${id}`, ':from': from } });
    return { link: publicLink(row), stats: summarize(rows, days) };
  }
  async function overview(owner, plan) {
    const [links, domains, usage] = await Promise.all([linksOf(owner), domainsOf(owner), get(usageKey(owner, monthOf()))]);
    return {
      links: links.map(publicLink).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      domains: await Promise.all(domains.map(async (d) => publicDomain(await advanceDomain(d)))),
      sharedDomain: sharedHost(),
      usage: { month: monthOf(), clicks: usage?.clicks || 0, chargedCents: usage?.chargedCents || 0, limits: linkLimitsFor(plan) },
      plan,
    };
  }

  // ---- customer domains: certificate -> CloudFront tenant -> live
  let endpoint;
  async function routingEndpoint() {
    if (endpoint) return endpoint;
    const groups = (await deps.cloudfront.send(new ListConnectionGroupsCommand({}))).ConnectionGroups || [];
    const group = groups.find((g) => g.IsDefault) || groups[0];
    if (!group) return null;
    endpoint = (await deps.cloudfront.send(new GetConnectionGroupCommand({ Identifier: group.Id }))).ConnectionGroup.RoutingEndpoint;
    return endpoint;
  }
  const publicDomain = (row) => ({
    domain: row.sk, status: row.status, message: row.message || null, createdAt: row.createdAt,
    records: [...(row.validation || []).map((v) => ({ type: 'CNAME', name: v.name, value: v.value, purpose: 'Proves you own the domain, for its HTTPS certificate' })),
      ...(row.endpoint ? [{ type: 'CNAME', name: row.sk, value: row.endpoint, purpose: 'Sends the domain’s visitors to Lyrcloud Links' }] : [])],
  });
  const tenantName = (domain) => `links-${domain.replace(/[^a-z0-9-]/g, '-')}`.slice(0, 120);
  async function addDomain(owner, plan, body = {}) {
    if (!deps.tenantDistribution) throw fail(503, 'Link domains aren’t switched on yet.');
    const domain = String(body.domain || '').toLowerCase().replace(/\.$/, '');
    const problem = domainError(domain);
    if (problem) throw fail(400, problem);
    const limit = linkLimitsFor(plan).domains;
    if ((await domainsOf(owner)).length >= limit) throw fail(403, `Your plan includes ${limit} link domain${limit === 1 ? '' : 's'}. Remove one, or upgrade your plan.`);
    try {
      await put({ ...domainKey(domain), owner }, { ConditionExpression: 'attribute_not_exists(pk)' });
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') throw fail(409, `${domain} is already in use on Lyrcloud Links.`);
      throw err;
    }
    const cert = await deps.acm.send(new RequestCertificateCommand({
      DomainName: domain, ValidationMethod: 'DNS', IdempotencyToken: `lk${domain.replace(/[^a-z0-9]/g, '')}`.slice(0, 32),
      Tags: [{ Key: 'lyrcloud', Value: 'links' }, { Key: 'domain', Value: domain }], Options: { CertificateTransparencyLoggingPreference: 'ENABLED' },
    }));
    const row = { pk: domainsPk(owner), sk: domain, status: 'certificate', certificateArn: cert.CertificateArn, endpoint: await routingEndpoint(), message: 'Add the DNS records below. The certificate is issued a few minutes after they appear.', createdAt: nowIso() };
    await put(row);
    return publicDomain(await advanceDomain(row));
  }
  async function advanceDomain(row) {
    try {
      if (row.status === 'certificate') {
        const { Certificate: cert } = await deps.acm.send(new DescribeCertificateCommand({ CertificateArn: row.certificateArn }));
        const options = (cert.DomainValidationOptions || []).filter((o) => o.ResourceRecord);
        if (options.length && !row.validation) {
          row = { ...row, validation: options.map(({ ResourceRecord: r }) => ({ name: r.Name.replace(/\.$/, ''), value: r.Value.replace(/\.$/, '') })) };
          await put(row);
        }
        if (cert.Status === 'FAILED' || cert.Status === 'VALIDATION_TIMED_OUT') {
          row = { ...row, status: 'error', message: `The certificate couldn’t be issued (${cert.FailureReason || cert.Status}). Remove the domain and add it again.` };
          await put(row);
          return row;
        }
        if (cert.Status !== 'ISSUED') return row;
        const made = await deps.cloudfront.send(new CreateDistributionTenantCommand({
          DistributionId: deps.tenantDistribution, Name: tenantName(row.sk), Enabled: true, Domains: [{ Domain: row.sk }],
          Customizations: { Certificate: { Arn: row.certificateArn } }, Tags: { Items: [{ Key: 'lyrcloud', Value: 'links' }, { Key: 'domain', Value: row.sk }] },
        }));
        row = { ...row, status: 'deploying', tenantId: made.DistributionTenant.Id, message: 'Deploying to CloudFront’s edge locations (about 5 minutes).' };
        await put(row);
      }
      if (row.status === 'deploying') {
        const { DistributionTenant: tenant } = await deps.cloudfront.send(new GetDistributionTenantCommand({ Identifier: row.tenantId }));
        if (tenant.Status !== 'Deployed') return row;
        row = { ...row, status: 'live', message: null, liveAt: nowIso() };
        await put(row);
      }
      if (row.status === 'removing') {
        if (row.tenantId) {
          let found;
          try {
            found = await deps.cloudfront.send(new GetDistributionTenantCommand({ Identifier: row.tenantId }));
          } catch (err) {
            if (err.name !== 'EntityNotFound') throw err;
          }
          if (found) {
            if (found.DistributionTenant.Enabled) {
              await deps.cloudfront.send(new UpdateDistributionTenantCommand({ Id: row.tenantId, IfMatch: found.ETag, DistributionId: found.DistributionTenant.DistributionId, Domains: found.DistributionTenant.Domains.map((d) => ({ Domain: d.Domain })), Customizations: found.DistributionTenant.Customizations, Enabled: false }));
              return row;
            }
            if (found.DistributionTenant.Status !== 'Deployed') return row;
            await deps.cloudfront.send(new DeleteDistributionTenantCommand({ Id: row.tenantId, IfMatch: found.ETag }));
          }
        }
        if (row.certificateArn) await deps.acm.send(new DeleteCertificateCommand({ CertificateArn: row.certificateArn })).catch((err) => console.warn('Link domain certificate not deleted yet', row.sk, err.name));
        await del({ pk: row.pk, sk: row.sk });
        await del(domainKey(row.sk));
        return { ...row, status: 'removed' };
      }
    } catch (err) {
      console.error('Link domain step failed', row.sk, err);
      return { ...row, message: `Still working on it (${err.name || 'error'}).` };
    }
    return row;
  }
  async function removeDomain(owner, domain) {
    const row = await get({ pk: domainsPk(owner), sk: String(domain).toLowerCase() });
    if (!row) throw fail(404, 'No such link domain.');
    const inUse = (await linksOf(owner)).filter((l) => l.ns === row.sk).length;
    if (inUse) throw fail(409, `Delete the ${inUse} link${inUse === 1 ? '' : 's'} on ${row.sk} first.`);
    await deps.s3.send(new DeleteObjectCommand({ Bucket: deps.bucket, Key: rootKey(row.sk) })).catch(() => {});
    const next = { ...row, status: 'removing', message: 'Removing (CloudFront takes a few minutes).' };
    await put(next);
    return publicDomain(await advanceDomain(next));
  }
  // Where a domain's bare address (https://go.brand.com/) goes.
  async function setDomainRoot(owner, domain, body = {}) {
    const row = await get({ pk: domainsPk(owner), sk: String(domain).toLowerCase() });
    if (!row) throw fail(404, 'No such link domain.');
    if (!body.target) {
      await deps.s3.send(new DeleteObjectCommand({ Bucket: deps.bucket, Key: rootKey(row.sk) }));
      return { domain: row.sk, root: null };
    }
    const problem = targetError(body.target, [row.sk]);
    if (problem) throw fail(400, problem);
    await writeObject(rootKey(row.sk), new URL(body.target).href);
    await put({ ...row, root: new URL(body.target).href });
    return { domain: row.sk, root: new URL(body.target).href };
  }

  // ---- clicks: read the CDN's new log files, count per link, then delete them
  async function readLog(key) {
    const out = await deps.s3.send(new GetObjectCommand({ Bucket: deps.logsBucket, Key: key }));
    let bytes = Buffer.from(await out.Body.transformToByteArray());
    if (key.endsWith('.gz') || (bytes[0] === 0x1f && bytes[1] === 0x8b)) bytes = gunzipSync(bytes);
    const records = [];
    for (const line of bytes.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        // a header or a broken line
      }
    }
    return records;
  }
  async function stats() {
    if (!T() || !deps.logsBucket) return { files: 0, clicks: 0 };
    const listed = await deps.s3.send(new ListObjectsV2Command({ Bucket: deps.logsBucket, Prefix: LOG_PREFIX, MaxKeys: LOG_FILES_PER_RUN }));
    const keys = (listed.Contents || []).map((o) => o.Key);
    const records = [];
    for (const key of keys) records.push(...(await readLog(key)));
    const counts = tally(records);
    const byOwner = new Map();
    let clicks = 0;
    for (const link of counts.values()) {
      const pointer = await get(slugKey(link.ns, link.slug));
      if (!pointer) continue; // deleted since
      clicks += link.clicks;
      await deps.ddb.send(new UpdateCommand({ TableName: T(), Key: { pk: linksPk(pointer.owner), sk: pointer.id }, ConditionExpression: 'attribute_exists(pk)', UpdateExpression: 'ADD clicks :n', ExpressionAttributeValues: { ':n': link.clicks } })).catch((err) => {
        if (err.name !== 'ConditionalCheckFailedException') throw err;
      });
      for (const [day, d] of link.days) {
        const names = {};
        const values = { ':clicks': d.clicks, ':e': Math.floor(Date.parse(day) / 1000) + STATS_DAYS * 86400 };
        const adds = ['clicks :clicks'];
        Object.entries(d.counts).forEach(([name, n], i) => {
          names[`#n${i}`] = name;
          values[`:v${i}`] = n;
          adds.push(`#n${i} :v${i}`);
        });
        await deps.ddb.send(new UpdateCommand({ TableName: T(), Key: dailyKey(pointer.id, day), UpdateExpression: `ADD ${adds.join(', ')} SET expiresAt = :e`, ExpressionAttributeNames: Object.keys(names).length ? names : undefined, ExpressionAttributeValues: values }));
      }
      byOwner.set(pointer.owner, (byOwner.get(pointer.owner) || 0) + link.clicks);
    }
    for (const [owner, n] of byOwner) await meter(owner, n);
    for (const key of keys) await deps.s3.send(new DeleteObjectCommand({ Bucket: deps.logsBucket, Key: key }));
    return { files: keys.length, records: records.length, clicks, owners: byOwner.size };
  }
  async function meter(owner, n) {
    const add = async (field, value) => (await deps.ddb.send(new UpdateCommand({ TableName: T(), Key: usageKey(owner, monthOf()), UpdateExpression: `ADD ${field} :n`, ExpressionAttributeValues: { ':n': value }, ReturnValues: 'ALL_NEW' }))).Attributes;
    const usage = await add('clicks', n);
    const owed = overageCents(usage.clicks, linkLimitsFor(await deps.planOf(owner)).clicks) - (usage.chargedCents || 0);
    if (owed <= 0 || !deps.creditTable) return;
    try {
      await deps.ddb.send(new UpdateCommand({
        TableName: deps.creditTable, Key: { pk: `credit#${owner}`, sk: 'credit' }, UpdateExpression: 'ADD cents :neg SET updatedAt = :t', ConditionExpression: 'cents >= :c',
        ExpressionAttributeValues: { ':neg': -owed, ':c': owed, ':t': nowIso() },
      }));
      await add('chargedCents', owed);
    } catch (err) {
      if (err.name !== 'ConditionalCheckFailedException') throw err; // no credit: counted, charged when credit is added
    }
  }

  async function routes(event, method, path, who, { json, error, parseJson }) {
    if (!T()) return error(503, 'Links aren’t switched on yet.');
    const owner = who.userId;
    const body = () => parseJson(event) || {};
    if (path === '/links' && method === 'GET') return json(200, await overview(owner, who.plan));
    if (path === '/links' && method === 'POST') return json(200, { link: await createLink(owner, who.plan, body()) });
    if (path === '/links/domains' && method === 'POST') return json(200, { domain: await addDomain(owner, who.plan, body()) });
    let m = /^\/links\/domains\/([^/]+)(\/root)?$/.exec(path);
    if (m) {
      const domain = decodeURIComponent(m[1]).toLowerCase();
      if (m[2] && method === 'POST') return json(200, await setDomainRoot(owner, domain, body()));
      if (method === 'GET') {
        const row = await get({ pk: domainsPk(owner), sk: domain });
        if (!row) return error(404, 'No such link domain.');
        return json(200, { domain: publicDomain(await advanceDomain(row)) });
      }
      if (method === 'DELETE') return json(200, { domain: await removeDomain(owner, domain) });
      return error(404, 'not_found');
    }
    m = /^\/links\/([^/]+)$/.exec(path);
    if (!m) return error(404, 'not_found');
    const id = decodeURIComponent(m[1]);
    if (method === 'GET') {
      const days = Number(event.queryStringParameters?.days || 30);
      if (![7, 30, 90].includes(days)) return error(400, 'Use days 7, 30 or 90.');
      return json(200, await linkStats(owner, id, days));
    }
    if (method === 'POST') return json(200, { link: await updateLink(owner, id, body()) });
    if (method === 'DELETE') return json(200, await deleteLink(owner, id));
    return error(404, 'not_found');
  }

  return { createLink, updateLink, deleteLink, linkStats, overview, addDomain, advanceDomain, removeDomain, setDomainRoot, stats, routes };
}
