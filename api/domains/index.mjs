// Lyrcloud Domains API: search, buy, transfer in and renew domains, resold from two registrars with
// Lyrcloud's commission on top (rules.mjs) and paid with Stripe Checkout or Lyrpay:
//   - OpenSRS (opensrs.mjs) sells every TLD it can with the standard checkout, once a live key is stored;
//   - DNA (Domain Name API, dna.mjs) sells the rest, and everything until OpenSRS is connected.
// Each is the other's backup: when the chosen one can't act for account reasons (funds, key, IP, outage)
// before anything happened, the other takes the order if it costs no more than the customer paid.
// The super admin can make DNA the main registrar or keep TLDs on it (PUT /admin/registrar { routing }).
//
//   GET    /public/domains/search?q=name     availability and prices for a name across TLDs
//   GET    /public/domains/prices            the price list for every TLD Lyrcloud sells
//   POST   /public/stripe/webhook            Stripe events: payment done -> register/transfer/renew
//   POST   /public/lyrpay/callback           Lyrpay: paid from a Lyrpay balance -> register/transfer/renew (lyrpay.mjs)
//   GET|POST /domains/plan[/checkout|/orders/{id}/check]   Lyrcloud plans paid with Lyrpay (plans.mjs)
//   GET    /domains                          your domains, your saved registrant contact, payments status
//   POST   /domains/checkout                 { action, domain, years?, autoRenew?, contact?, authCode?, payWith? } -> Stripe
//                                            URL, or the Lyrpay page with payWith: 'lyrpay'
//   GET    /domains/{name}                   one domain, its registrar details, DNS records and e-mail verification
//   PUT    /domains/{name}                   { autoRenew }
//   POST   /domains/{name}/verify-email      send the registrant's verification e-mail again
//   PUT    /domains/{name}/records           { type, name, values[], ttl? } create or replace a record set
//   DELETE /domains/{name}/records?type=&name=   delete a record set
//   POST   /domains/subdomains               { label, autoRenew? } claim label.<SUBDOMAIN_ZONE>: free on some plans, else Stripe
//   GET|PUT|DELETE /domains/subdomains/{label}   one subdomain; { autoRenew }; release it
//   PUT|DELETE /domains/subdomains/{label}/records   its DNS records, as for domains
//   POST   /domains/lyr-waitlist             { name } reserve a .lyr name for free, for when .lyr becomes official
//   DELETE /domains/lyr-waitlist/{name}      give the reservation up (and switch the name off if it's live)
//   GET    /domains/lyr/{name}               a .lyr name you hold: its records and HTTPS certificate
//   PUT    /domains/lyr/{name}               { records[] } switch your reserved name on / replace its records
//   POST   /domains/lyr/{name}/certificate   { csr? } an HTTPS certificate from the Lyr Root CA (lyrca.mjs)
//   GET    /admin/domains                    every domain and recent order (staff)
//   GET    /admin/domain-pricing             commission settings, cost and price per TLD, Stripe status (staff)
//   PUT    /admin/domain-pricing             { percent?, flatCents?, dnsCentsPerYear?, round99?, tlds?, overrides? } (super admin)
//   PUT    /admin/stripe                     { secretKey } connect Stripe and register the webhook (super admin)
//   DELETE /admin/stripe                     disconnect Stripe (super admin)
//
// The .lyr namespace (preview, lyrdns.mjs; not an ICANN TLD and not for sale yet):
//   GET|POST /dns-query                      Lyrcloud's DNS-over-HTTPS resolver: answers .lyr, forwards the rest
//   GET    /public/lyr/lookup?name=&type=    a .lyr name's answer as JSON (for the /lyr/ page)
//   GET    /public/lyr/available?name=       whether a .lyr name can be reserved
//   GET    /admin/lyr                        every .lyr name (staff)
//   PUT    /admin/lyr/{name}                 { owner?, note?, records[] } create or update a name (super admin)
//   DELETE /admin/lyr/{name}                 release a name (super admin)
//
// Money only moves one way: the customer pays Lyrcloud first, and only then does Lyrcloud buy the domain
// from DNA, out of Lyrcloud's prepaid DNA balance. If the registrar refuses, the payment is refunded. A
// scheduled run (every 15 minutes) follows registrations and transfers until they're live, and charges the
// saved card for renewals RENEW_DAYS_BEFORE days ahead, renewing at DNA only once that charge succeeds.
// Stripe test-mode orders go to DNA's test environment, which simulates the registry and charges nothing.
//
// Domains registered here get DNA's name servers and are edited through DNA's free DNS records API.
// Domains from before the switch to DNA were bought from Route 53 Domains (no `registrar` field); their
// Route 53 hosted zones can still be edited, but nothing renews or follows them automatically any more.
import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { GetSecretValueCommand, PutSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { ChangeResourceRecordSetsCommand, ListResourceRecordSetsCommand, Route53Client } from '@aws-sdk/client-route-53';
import { GetEmailIdentityCommand, SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import { SESClient } from '@aws-sdk/client-ses';
import { GetObjectCommand as GetS3Object, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { ACMClient, DescribeCertificateCommand, ListCertificatesCommand } from '@aws-sdk/client-acm';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import {
  alreadyDone,
  dnaAvailability,
  dnaCall,
  dnaContact,
  dnaDate,
  DnaError,
  DNA_LIVE,
  DNA_NAMESERVERS,
  dnaPriceTable,
  DNA_TEST,
  fromDnaZone,
  dnaLabel,
  RENEW_REFUSALS,
  TRANSFER_REFUSALS,
  zoneStruct,
} from './dna.mjs';
import {
  nameserverList,
  OPENSRS_LIVE,
  OPENSRS_TEST,
  opensrsAccountProblem,
  opensrsAvailability,
  opensrsCall,
  opensrsContactSet,
  opensrsDate,
  OpenSrsError,
  opensrsMaybeDone,
  opensrsPriceEntry,
  opensrsTransferRefusal,
  opensrsTransferState,
  opensrsVerification,
  profileCredentials,
} from './opensrs.mjs';
import { isStaff, planFor, roleFor } from '../account/roles.mjs';
import { recordSale, reverseSale } from '../account/affiliate-ledger.mjs';
import { createSites, SiteError } from './sites.mjs';
import { createDmarc, DMARC_ADDRESS } from './dmarc.mjs';
import { checkEmail, cleanCheckDomain } from './emailcheck.mjs';
import { createReports } from './report.mjs';
import { createAudit } from './audit.mjs';
import { createSiteBackups } from './site-backups.mjs';
import { siteSecurity } from './security.mjs';
import { siteStats } from './stats.mjs';
import { createDnssec, DnssecError } from './dnssec.mjs';
import { createMail } from './mail.mjs';
import { issueCertificate, LEAF_DAYS, publicKeyFrom } from './lyrca.mjs';
import * as lyrpay from './lyrpay.mjs';
import { extendPlan, PAID_PLANS, PERIODS as PLAN_PERIODS, planLapsed, planOrderFrom, planPriceCents, planReference } from './plans.mjs';
import {
  answerLyr,
  buildResponse,
  cleanLyrName,
  DnsFormatError,
  fromJsonAnswers,
  isLyrQuestion,
  isReservedLyr,
  lyrRecordsError,
  parseQuery,
  RCODE,
  registeredLyrName,
  TYPES,
} from './lyrdns.mjs';
import {
  checkoutError,
  cleanContact,
  cleanLabel,
  cleanDomain,
  HOLD_MINUTES,
  MAX_LYR_RESERVATIONS,
  MAX_SUBDOMAINS,
  orderAmount,
  pricingConfig,
  pricingError,
  quote,
  recordError,
  recordName,
  renewalDue,
  RESERVED_SUBDOMAINS,
  route53RecordSet,
  fromRecordSet,
  searchName,
  stripeFeeCents,
  stripeForm,
  stripeMode,
  tldOf,
  validStripeSignature,
  pricesAt,
  routePrices,
} from './rules.mjs';

const env = process.env;
const TABLE = env.TABLE_NAME;
const USERS_TABLE = env.USERS_TABLE_NAME;
// Lyr affiliate commissions (account API's lyr-affiliates table); unset turns them off.
const AFFILIATES_TABLE = env.AFFILIATES_TABLE_NAME;
const AFFILIATE_LABELS = { register: 'Domain registration', transfer: 'Domain transfer', renew: 'Domain renewal', subdomain: 'Subdomain', 'subdomain-renew': 'Subdomain renewal' };
const affiliateSale = (order) => ({ source: 'lyrcloud-domain', orderId: order.orderId, customerId: order.ownerId });
const STRIPE_SECRET_NAME = env.STRIPE_SECRET_NAME;
// DNA credentials: { apiKey, resellerId, testApiKey }, written by deploy-domains.sh.
const DNA_SECRET_NAME = env.DNA_SECRET_NAME;
// OpenSRS credentials: { username, apiKey, testUsername, testApiKey }, written by deploy-domains.sh. Until a live
// key is stored, every sale goes to DNA exactly as before.
const OPENSRS_SECRET_NAME = env.OPENSRS_SECRET_NAME;
// The Lyr Root CA's key and certificate: { keyPem, certPem }, written once by scripts/lyr-root-ca.mjs.
const LYR_CA_SECRET_NAME = env.LYR_CA_SECRET_NAME;
const SUPER_ADMIN_EMAIL = env.SUPER_ADMIN_EMAIL || 'lyrclouds@gmail.com';
// name.<zone> subdomains (lyr.cloud): off until the zone is registered and both are set (deploy-domains.sh finds them).
const SUB_ZONE = env.SUBDOMAIN_ZONE || '';
const SUB_ZONE_ID = env.SUBDOMAIN_ZONE_ID || '';
const SITE_URL = env.SITE_URL || 'https://www.lyrcloud.com';
// Sender of the low-balance alerts to the super admin (an SES-verified identity); blank turns them off.
const MAIL_FROM = env.MAIL_FROM || '';
const ALLOWED_ORIGINS = String(env.ALLOWED_ORIGINS || SITE_URL).split(',').map((origin) => origin.trim());

export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
export const secrets = new SecretsManagerClient({});
// Route 53 still hosts the name.lyr.cloud zone and the zones of domains bought before the switch to DNA.
export const dns = new Route53Client({ region: 'us-east-1' });
export const ses = new SESv2Client({});

const STRIPE_EVENTS = ['checkout.session.completed', 'checkout.session.expired'];
const LIVE_STATUSES = ['registering', 'transferring', 'active'];
const PRICES_MAX_AGE_MS = 12 * 3600_000;
const AVAILABILITY_CACHE_SECONDS = 300;

// ---------------------------------------------------------------- helpers

const json = (statusCode, body) => ({ statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(body) });
const error = (statusCode, message) => json(statusCode, { error: message });
const now = () => new Date().toISOString();
const rawBody = (event) => (event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body || '');
function parseJson(event) {
  try {
    return JSON.parse(rawBody(event) || '{}');
  } catch {
    return null;
  }
}

const domainKey = (domain) => ({ pk: `domain#${domain}`, sk: 'domain' });
const orderKey = (orderId) => ({ pk: `order#${orderId}`, sk: 'order' });
const billingKey = (userId) => ({ pk: `user#${userId}`, sk: 'billing' });
// Pricing moved to a new key with the switch to DNA, so the commission starts at DNA's defaults (1%)
// instead of the margin set for Route 53's higher prices. The old settings seed it (see getPricing).
const PRICING_KEY = { pk: '#pricing', sk: 'dna' };
const LEGACY_PRICING_KEY = { pk: '#pricing', sk: 'config' };
const PRICES_KEY = { pk: '#prices', sk: 'dna' };
const OPENSRS_PRICES_KEY = { pk: '#prices', sk: 'opensrs' };
// Which registrar sells what: { primary: 'opensrs' | 'dna', dnaOnly: [tld] } (super admin, Admin -> Domains).
const ROUTING_KEY = { pk: '#registrar', sk: 'routing' };
const OPENSRS_BALANCE_KEY = { pk: '#registrar', sk: 'opensrs-balance' };
export const REGISTRARS = ['dna', 'opensrs'];

const getItem = async (key) => (await ddb.send(new GetCommand({ TableName: TABLE, Key: key }))).Item;
const isConditionFailure = (err) => err?.name === 'ConditionalCheckFailedException';

// SET/REMOVE fields on an item; `condition` is [expression, names, values].
async function update(key, set, remove = [], condition) {
  const names = { ...(condition?.[1] || {}) };
  const values = { ...(condition?.[2] || {}) };
  const parts = Object.entries(set).filter(([, value]) => value !== undefined).map(([field, value], i) => {
    names[`#f${i}`] = field;
    values[`:v${i}`] = value;
    return `#f${i} = :v${i}`;
  });
  const removes = remove.map((field, i) => {
    names[`#r${i}`] = field;
    return `#r${i}`;
  });
  const { Attributes } = await ddb.send(new UpdateCommand({
    TableName: TABLE,
    Key: key,
    UpdateExpression: [parts.length ? `SET ${parts.join(', ')}` : '', removes.length ? `REMOVE ${removes.join(', ')}` : ''].filter(Boolean).join(' '),
    ...(condition ? { ConditionExpression: condition[0] } : {}),
    ExpressionAttributeNames: names,
    ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
    ReturnValues: 'ALL_NEW',
  }));
  return Attributes;
}

async function collect(Command, input) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(new Command({ TableName: TABLE, ...input, ExclusiveStartKey }));
    items.push(...(page.Items || []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

const itemsOf = (ownerId) => collect(QueryCommand, {
  IndexName: 'byOwner',
  KeyConditionExpression: 'ownerId = :o',
  ExpressionAttributeValues: { ':o': ownerId },
  ScanIndexForward: false,
});

// The CDN's edge rules live in a CloudFront KeyValueStore, written with SigV4A (sigv4a.mjs registers it).
const KVS_ARN = env.SITES_KVS_ARN || '';
const kvsClient = KVS_ARN
  ? await (async () => {
    await import('./sigv4a.mjs');
    const { CloudFrontKeyValueStoreClient } = await import('@aws-sdk/client-cloudfront-keyvaluestore');
    return new CloudFrontKeyValueStoreClient({ region: 'us-east-1' });
  })()
  : null;
export const sesRules = new SESClient({ region: 'us-east-1' }); // receipt rules exist only in the classic SES API
export const s3 = new S3Client({ region: 'us-east-1' });
export const logs = new CloudWatchLogsClient({ region: 'us-east-1' });
export const acm = new ACMClient({ region: 'us-east-1' }); // certificates for CloudFront live in us-east-1

// Records this AWS account relies on live under random names nobody can guess from outside: SES DKIM CNAMEs and
// the validation CNAMEs that let ACM renew certificates. Copy them when moving a domain's DNS.
async function accountLabels(domain) {
  const labels = new Set();
  const relative = (name) => {
    const host = String(name).toLowerCase().replace(/\.$/, '');
    return host.endsWith(`.${domain}`) ? host.slice(0, -(domain.length + 1)) : null;
  };
  try {
    const identity = await ses.send(new GetEmailIdentityCommand({ EmailIdentity: domain }));
    for (const token of identity.DkimAttributes?.Tokens || []) labels.add(`${token}._domainkey`);
  } catch {
    // not an SES identity here
  }
  try {
    const covers = (name) => name === domain || name.endsWith(`.${domain}`);
    let next;
    do {
      const page = await acm.send(new ListCertificatesCommand({ NextToken: next, MaxItems: 1000, Includes: { keyTypes: ['RSA_2048', 'EC_prime256v1', 'EC_secp384r1'] } }));
      for (const cert of (page.CertificateSummaryList || []).filter((c) => covers(String(c.DomainName).replace(/^\*\./, '')))) {
        const { Certificate } = await acm.send(new DescribeCertificateCommand({ CertificateArn: cert.CertificateArn }));
        for (const option of Certificate?.DomainValidationOptions || []) {
          const label = option.ResourceRecord?.Name && relative(option.ResourceRecord.Name);
          if (label) labels.add(label);
        }
      }
      next = page.NextToken;
    } while (next);
  } catch (err) {
    console.error('certificate lookup failed', domain, err.name);
  }
  return [...labels];
}

// DNS, CDN and HTTPS for any domain (sites.mjs), with its security rules, DNSSEC, email forwarding and stats.
let dnssecService = null;
let mailService = null;
let dmarcService = null;
const sites = createSites({
  ddb, TABLE, FUNCTIONS_TABLE: env.FUNCTIONS_TABLE_NAME || '', PROXY_DISTRIBUTION_ID: env.PROXY_DISTRIBUTION_ID || '',
  FUNCTION_DISTRIBUTION_ID: env.FUNCTION_DISTRIBUTION_ID || '', itemsOf, isStaff, json: (...a) => json(...a), error: (...a) => error(...a), parseJson: (e) => parseJson(e),
  APP_DISTRIBUTION_ID: env.APP_DISTRIBUTION_ID || '',
  BRAND_NAMESERVERS: (env.BRAND_NAMESERVERS || '').split(',').map((ns) => ns.trim()).filter(Boolean),
  kvs: kvsClient, KVS_ARN, FIREWALL_ARN: env.SITES_FIREWALL_ARN || '', logs, CDN_LOG_GROUP: env.CDN_LOG_GROUP || '', SHIELD_LOG_GROUP: env.SHIELD_LOG_GROUP || '',
  extraLabels: accountLabels,
  dnssec: () => dnssecService,
  mail: () => mailService,
  get dmarc() { return dmarcService; },
  siteBackups: () => siteBackups,
});
// Restore points for sites, from Lyr Backup's nightly files (site-backups.mjs; off until BACKUP_BUCKET is set).
const siteBackups = env.BACKUP_BUCKET ? createSiteBackups({ s3, commands: { GetObject: GetS3Object, ListObjectsV2: ListObjectsV2Command }, bucket: env.BACKUP_BUCKET }) : null;

// The registrar side of DNSSEC for domains registered here (DNA publishes DS records; OpenSRS isn't wired yet).
async function dnssecRegistrar(domain) {
  const item = await getItem(domainKey(domain));
  if (!item || item.registrarEnv !== 'live' || item.status !== 'active') throw new DnssecError(409, 'The domain isn’t active at a registrar Lyrcloud manages.');
  if (item.registrar !== 'dna') throw new DnssecError(409, 'DNSSEC for domains at OpenSRS is coming soon.');
  return item;
}
dnssecService = createDnssec({
  route53: dns,
  kmsKeyArn: env.DNSSEC_KMS_KEY_ARN || '',
  save: (site, set, remove) => sites.save(site, set, remove),
  registrar: (site) => (site.source === 'registered' ? {
    publish: async (ds) => {
      await dnssecRegistrar(site.domain);
      try {
        await dna('POST', 'domains/dns/dnssec', { body: { domainName: site.domain, records: [ds] } });
      } catch (err) {
        if (err.code !== 'Dna.DomainService:Dnssec:10006') throw err; // already published
      }
    },
    remove: async () => {
      await dnssecRegistrar(site.domain);
      await dna('POST', 'domains/dns/dnssec/disable', { body: { domainName: site.domain } });
    },
    signed: async () => (await dna('GET', 'domains/dns/dnssec', { query: { domainName: site.domain } }))?.delegationSigned === true,
  } : null),
});
mailService = createMail({
  ddb, TABLE, ses, sesRules, s3,
  MAIL_BUCKET: env.MAIL_BUCKET || '', FUNCTION_ARN: env.MAIL_FUNCTION_ARN || '', MAIL_FROM: env.MAIL_FROM || 'Lyrcloud <no-reply@lyrcloud.com>',
  getSite: (domain) => sites.getSite(domain), save: (site, set, remove) => sites.save(site, set, remove),
  zoneRecords: (zoneId) => sites.zoneRecords(zoneId), change: (zoneId, changes, comment) => sites.change(zoneId, changes, comment), itemsOf,
});

// DMARC aggregate reports (dmarc.mjs), received at dmarc@lyrcloud.com through the mail bucket.
dmarcService = env.MAIL_BUCKET ? createDmarc({
  ddb, TABLE, commands: { GetCommand, PutCommand, UpdateCommand, QueryCommand },
  s3Get: async (key) => Buffer.from(await (await s3.send(new GetS3Object({ Bucket: env.MAIL_BUCKET, Key: key }))).Body.transformToByteArray()),
}) : null;

// The audit log (audit.mjs): every change through this API, in words.
const audit = createAudit({ ddb, TABLE, commands: { PutCommand, QueryCommand } });

// The weekly site report (report.mjs): one email per owner on Monday mornings, from data that already exists.
const reports = createReports({
  ddb, TABLE, commands: { GetCommand, PutCommand },
  apiBase: env.DOMAINS_API_URL || 'https://uqp5mc2gq0.execute-api.us-east-1.amazonaws.com',
  listSites: () => collect(ScanCommand, { FilterExpression: '#k = :s', ExpressionAttributeNames: { '#k': 'kind' }, ExpressionAttributeValues: { ':s': 'site' } }),
  async facts(site) {
    const hosts = [site.domain, `www.${site.domain}`];
    const quiet = (p) => p.catch((err) => { console.error('report part failed', site.domain, err.name, err.message); return null; });
    const [stats, security, dmarc, check] = await Promise.all([
      logs && env.CDN_LOG_GROUP && site.cdn?.status === 'live' ? quiet(siteStats(logs, env.CDN_LOG_GROUP, hosts, '7d')) : null,
      logs && env.SHIELD_LOG_GROUP && site.cdn?.status === 'live' ? quiet(siteSecurity(logs, env.SHIELD_LOG_GROUP, hosts, '7d')) : null,
      dmarcService ? quiet(dmarcService.summary(site.domain, '7d')) : null,
      quiet(checkEmail(site.domain)),
    ]);
    return { stats, security, dmarc, check };
  },
  async send({ to, subject, text, html, unsubscribeUrl }) {
    await ses.send(new SendEmailCommand({
      FromEmailAddress: MAIL_FROM || 'Lyrcloud <no-reply@lyrcloud.com>',
      Destination: { ToAddresses: [to] },
      Content: { Simple: {
        Subject: { Data: subject }, Body: { Text: { Data: text }, Html: { Data: html } },
        Headers: [{ Name: 'List-Unsubscribe', Value: `<${unsubscribeUrl}>` }, { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' }],
      } },
    }));
  },
});

// Runs `work` over `items`, `limit` at a time.
async function pool(items, limit, work) {
  const queue = [...items];
  const results = new Map();
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      results.set(item, await work(item));
    }
  }));
  return items.map((item) => results.get(item));
}

function siteOrigin(event) {
  const origin = event.headers?.origin || event.headers?.Origin;
  return ALLOWED_ORIGINS.includes(origin) ? origin : SITE_URL;
}

// ---------------------------------------------------------------- settings, prices and Stripe

// The commission settings. Until the super admin saves them under PRICING_KEY, they're the defaults with
// the old Route 53-era settings' TLD list and subdomain prices kept (their commission is not carried over).
const DNA_PRICING_DEFAULTS = { percent: 1, flatCents: 0, dnsCentsPerYear: 0, round99: false, overrides: {} };
let pricingCache = { value: null, at: 0 };
async function getPricing() {
  if (!pricingCache.value || Date.now() - pricingCache.at > 30_000) {
    const stored = (await getItem(PRICING_KEY))?.config;
    const legacy = stored ? null : (await getItem(LEGACY_PRICING_KEY))?.config;
    pricingCache = { value: pricingConfig(stored || (legacy ? { ...legacy, ...DNA_PRICING_DEFAULTS } : undefined)), at: Date.now() };
  }
  return pricingCache.value;
}

// DNA credentials. `test` picks the test environment (its own key, same reseller ID).
let dnaCache = { value: null, at: 0 };
async function getDnaConfig() {
  if (env.DNA_JSON) return JSON.parse(env.DNA_JSON);
  if (!DNA_SECRET_NAME) return {};
  if (!dnaCache.value || Date.now() - dnaCache.at > 300_000) {
    const raw = (await secrets.send(new GetSecretValueCommand({ SecretId: DNA_SECRET_NAME }))).SecretString;
    dnaCache = { value: JSON.parse(raw || '{}'), at: Date.now() };
  }
  return dnaCache.value;
}

// The Lyr Root CA ({ keyPem, certPem }), or {} until scripts/lyr-root-ca.mjs has made it.
let lyrCaCache = { value: null, at: 0 };
async function getLyrCa() {
  if (env.LYR_CA_JSON) return JSON.parse(env.LYR_CA_JSON);
  if (!LYR_CA_SECRET_NAME) return {};
  if (!lyrCaCache.value || Date.now() - lyrCaCache.at > 300_000) {
    const raw = (await secrets.send(new GetSecretValueCommand({ SecretId: LYR_CA_SECRET_NAME }))).SecretString;
    lyrCaCache = { value: JSON.parse(raw || '{}'), at: Date.now() };
  }
  return lyrCaCache.value;
}

// OpenSRS's spendable balance in cents: the balance less what pending orders have set aside.
async function opensrsBalanceCents() {
  const reply = await osrs('GET_BALANCE', {});
  return Math.round((Number(reply.attributes.balance || 0) - Number(reply.attributes.hold_balance || 0)) * 100);
}

// Whether the live balance at `registrar` covers `costCents` (USD). If the balance can't be read, checkout
// goes ahead: a failed order is still refunded, so a registrar hiccup shouldn't stop every sale.
async function registrarCanPay(costCents, registrar = 'dna') {
  if (registrar === 'opensrs') {
    try {
      const balance = await opensrsBalanceCents();
      if (balance >= costCents) return true;
      console.error('REGISTRAR ACCOUNT PROBLEM: top up OpenSRS. Spendable', usd(balance), '; this order needs', usd(costCents));
      await checkOpenSrsBalance({ balanceCents: balance, blockedCents: costCents }).catch((err) => console.error('balance alert failed', err));
      return false;
    } catch (err) {
      console.error('Couldn’t read the OpenSRS balance before checkout', err.code || err.name, err.message);
      return true;
    }
  }
  try {
    const account = await dna('GET', 'deposit/accounts/me');
    const enough = Math.round(Number(account?.usdBalance ?? 0) * 100) >= costCents;
    if (!enough) {
      console.error('REGISTRAR ACCOUNT PROBLEM: top up DNA. Balance', account?.usdBalance, 'USD; this order needs', (costCents / 100).toFixed(2));
      await checkRegistrarBalance({ account, blockedCents: costCents }).catch((err) => console.error('balance alert failed', err));
    }
    return enough;
  } catch (err) {
    console.error('Couldn’t read the DNA balance before checkout', err);
    return true;
  }
}

// ---------------------------------------------------------------- registrar balance alerts
//
// DNA has no API to add funds, so the super admin tops up in DNA's panel. The scheduled run checks the
// balance at most hourly and emails the super admin when it drops below the threshold (default $50), at
// most once a day while it stays low; checkout refusing a sale checks straight away.
const REGISTRAR_KEY = { pk: '#registrar', sk: 'balance' };
export const DEFAULT_BALANCE_ALERT_CENTS = 5000;
const ALERT_EVERY_MS = 24 * 3600_000;
const CHECK_EVERY_MS = 3600_000;
const TX_TYPES = { 1: 'Register', 2: 'Renew', 3: 'Transfer', 4: 'Restore', 5: 'Deposit', 6: 'Backorder', 7: 'Refund', 8: 'Deduction', 9: 'Pre-register', 10: 'Shopping', 11: 'Reseller payment', 12: 'Internal transfer' };
const TX_STATUS = { 0: 'failed', 1: 'done', 2: 'cancelled', 3: 'processing', 4: 'refunded' };

const usd = (cents) => `$${(cents / 100).toFixed(2)}`;

async function sendAdminEmail(subject, text) {
  if (!MAIL_FROM || !SUPER_ADMIN_EMAIL) {
    console.error('Can’t email the super admin: MAIL_FROM or SUPER_ADMIN_EMAIL is not set.', subject);
    return false;
  }
  const html = `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1d1f23;line-height:1.6;max-width:560px;margin:24px auto;padding:0 16px">${text.split('\n\n').map((p) => `<p>${p.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]).replace(/\n/g, '<br>')}</p>`).join('')}</body></html>`;
  await ses.send(new SendEmailCommand({
    FromEmailAddress: MAIL_FROM,
    Destination: { ToAddresses: [SUPER_ADMIN_EMAIL] },
    Content: { Simple: { Subject: { Data: subject, Charset: 'UTF-8' }, Body: { Text: { Data: text, Charset: 'UTF-8' }, Html: { Data: html, Charset: 'UTF-8' } } } },
  }));
  return true;
}

// Reads (or uses `account`) and records the balance; emails when it's under the threshold.
// `force` skips the hourly limit; `blockedCents` says a sale was just refused.
export async function checkRegistrarBalance({ account, force = false, blockedCents } = {}) {
  const state = (await getItem(REGISTRAR_KEY)) || {};
  if (!account && !force && state.checkedAt && Date.now() - Date.parse(state.checkedAt) < CHECK_EVERY_MS) return state;
  const config = await getDnaConfig();
  if (!config.apiKey || !config.resellerId) return state;
  const live = account || await dna('GET', 'deposit/accounts/me');
  const balanceCents = Math.round(Number(live?.usdBalance ?? 0) * 100);
  const thresholdCents = state.thresholdCents ?? DEFAULT_BALANCE_ALERT_CENTS;
  const low = balanceCents < thresholdCents || blockedCents !== undefined;
  const next = { ...REGISTRAR_KEY, ...state, balanceCents, tryBalance: Number(live?.tryBalance ?? 0), checkedAt: now() };
  if (!low) {
    delete next.alertedAt; // remind again the next time it runs low
  } else if (!state.alertedAt || Date.now() - Date.parse(state.alertedAt) > ALERT_EVERY_MS) {
    const why = blockedCents !== undefined
      ? `A customer just tried to buy a domain that costs Lyrcloud ${usd(blockedCents)}, but the DNA balance is ${usd(balanceCents)}. Checkout refused the sale without charging them, and will keep refusing until you top up.`
      : `The DNA balance is ${usd(balanceCents)}, under your alert level of ${usd(thresholdCents)}. When it can't cover an order, checkout stops selling domains.`;
    const sent = await sendAdminEmail(
      blockedCents !== undefined ? 'Lyrcloud domain sales are paused: top up DNA' : `Lyrcloud: DNA balance is low (${usd(balanceCents)})`,
      `${why}\n\nDNA's API can't add funds, so top up in the DNA reseller panel (domainnameapi.com).\n\nYou can see the balance and change the alert level in the admin console: ${SITE_URL}/dash/#/admin\n\nYou'll get at most one of these a day while the balance stays low.`,
    );
    if (sent) next.alertedAt = now();
  }
  await ddb.send(new PutCommand({ TableName: TABLE, Item: next }));
  return next;
}

// The OpenSRS balance, checked at most hourly from the scheduled run (or now, with `balanceCents` known),
// emailing the super admin when it's under the same alert level as DNA's, at most once a day.
export async function checkOpenSrsBalance({ balanceCents, blockedCents, force = false } = {}) {
  const state = (await getItem(OPENSRS_BALANCE_KEY)) || {};
  if (balanceCents === undefined && !force && state.checkedAt && Date.now() - Date.parse(state.checkedAt) < CHECK_EVERY_MS) return state;
  if (!(await opensrsOn())) return state;
  const cents = balanceCents ?? await opensrsBalanceCents();
  const thresholdCents = (await getItem(REGISTRAR_KEY))?.thresholdCents ?? DEFAULT_BALANCE_ALERT_CENTS;
  const low = cents < thresholdCents || blockedCents !== undefined;
  const next = { ...OPENSRS_BALANCE_KEY, ...state, balanceCents: cents, checkedAt: now(), problem: null };
  if (!low) {
    delete next.alertedAt;
  } else if (!state.alertedAt || Date.now() - Date.parse(state.alertedAt) > ALERT_EVERY_MS) {
    const why = blockedCents !== undefined
      ? `A customer just tried to buy a domain that costs Lyrcloud ${usd(blockedCents)} at OpenSRS, but the spendable OpenSRS balance is ${usd(cents)}. Checkout sent it to DNA if DNA could take it, otherwise refused it without charging them.`
      : `The spendable OpenSRS balance is ${usd(cents)}, under your alert level of ${usd(thresholdCents)}. When it can't cover an order, sales go to DNA where they can, or pause.`;
    const sent = await sendAdminEmail(
      blockedCents !== undefined ? 'Lyrcloud: top up OpenSRS' : `Lyrcloud: OpenSRS balance is low (${usd(cents)})`,
      `${why}\n\nAdd funds in the OpenSRS reseller panel (manage.opensrs.com).\n\nAdmin console: ${SITE_URL}/dash/#/admin`,
    );
    if (sent) next.alertedAt = now();
  }
  await ddb.send(new PutCommand({ TableName: TABLE, Item: next }));
  return next;
}

// How OpenSRS stands, for the admin console: connected or not, the balance, and any error from it.
async function opensrsStatus() {
  const config = await getOpenSrsConfig();
  const status = { live: Boolean(config.username && config.apiKey), test: Boolean(config.testApiKey), username: config.username || config.testUsername || null, balanceCents: null, checkedAt: null, problem: null, prices: 0, pricesAt: null, pricesProblem: null };
  if (status.live) {
    try {
      const state = await checkOpenSrsBalance({ force: true });
      Object.assign(status, { balanceCents: state.balanceCents ?? null, checkedAt: state.checkedAt || null });
    } catch (err) {
      status.problem = err.code === 'Lyrcloud:IpNotAllowed'
        ? 'OpenSRS refused this server’s IP address. Add the domains API’s fixed outbound IP under Account Settings → IP Access Rules in the OpenSRS panel.'
        : err.message;
    }
    const stored = await getItem(OPENSRS_PRICES_KEY);
    Object.assign(status, { prices: Object.keys(stored?.table || {}).length, pricesAt: stored?.fetchedAt || null, pricesProblem: stored?.problem || null });
  } else if (status.test) {
    try {
      const reply = await osrs('GET_BALANCE', {}, {}, 'test');
      status.testBalanceCents = Math.round(Number(reply.attributes.balance || 0) * 100);
    } catch (err) {
      status.problem = `Test system (Horizon): ${err.message}`;
    }
  }
  return status;
}

async function registrarAdmin(event, method, isSuper) {
  if (method === 'PUT') {
    if (!isSuper) return error(403, 'Only the super admin can change registrar settings.');
    const body = parseJson(event);
    if (body?.routing) {
      const { primary, dnaOnly } = body.routing;
      if (!REGISTRARS.includes(primary)) return error(400, 'The main registrar must be "opensrs" or "dna".');
      if (!Array.isArray(dnaOnly) || dnaOnly.length > 200 || !dnaOnly.every((tld) => typeof tld === 'string' && /^[a-z]{2,63}$/.test(tld))) {
        return error(400, 'List the TLDs to keep on DNA in lowercase, without the dot.');
      }
      await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...ROUTING_KEY, primary, dnaOnly: [...new Set(dnaOnly)], updatedAt: now() } }));
      routingCache = { value: null, at: 0 };
    }
    if (body && 'thresholdCents' in body) {
      const cents = Math.round(Number(body.thresholdCents));
      if (!Number.isInteger(cents) || cents < 0 || cents > 10_000_000) return error(400, 'Send { "thresholdCents": 0 to 10000000 }.');
      const state = (await getItem(REGISTRAR_KEY)) || REGISTRAR_KEY;
      await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...state, ...REGISTRAR_KEY, thresholdCents: cents, alertedAt: undefined } }));
    } else if (!body?.routing) {
      return error(400, 'Send { "thresholdCents" } or { "routing": { "primary", "dnaOnly" } }.');
    }
  } else if (method !== 'GET') {
    return error(404, 'not_found');
  }
  let state;
  let problem = null;
  try {
    state = await checkRegistrarBalance({ force: true });
  } catch (err) {
    problem = err instanceof DnaError ? err.message : 'Couldn’t reach DNA.';
    state = (await getItem(REGISTRAR_KEY)) || {};
  }
  let transactions = [];
  try {
    const page = await dna('GET', 'deposit/transactions', { query: { maxResultCount: 10, sorting: 'creationTime desc' } });
    transactions = (page?.items || []).map((tx) => ({
      at: tx.creationTime, type: TX_TYPES[tx.type] || String(tx.type), credit: tx.chargeType === 0, status: TX_STATUS[tx.status] || String(tx.status),
      amount: Number(tx.amount), currency: tx.amountCurrency || 'USD', description: tx.description || '', balance: tx.balance ?? null,
    }));
  } catch (err) {
    console.error('Couldn’t read DNA transactions', err);
  }
  return json(200, {
    balanceCents: state.balanceCents ?? null,
    tryBalance: state.tryBalance ?? null,
    thresholdCents: state.thresholdCents ?? DEFAULT_BALANCE_ALERT_CENTS,
    checkedAt: state.checkedAt || null,
    alertedAt: state.alertedAt || null,
    alertsTo: SUPER_ADMIN_EMAIL ? SUPER_ADMIN_EMAIL.replace(/^(.).*(@.*)$/, '$1…$2') : null,
    transactions,
    problem,
    opensrs: await opensrsStatus(),
    routing: await getRouting(),
  });
}

// One DNA call, live unless `registrarEnv` is 'test'.
async function dna(method, path, options, registrarEnv = 'live') {
  const config = await getDnaConfig();
  const test = registrarEnv === 'test';
  const apiKey = test ? config.testApiKey : config.apiKey;
  if (!apiKey || !config.resellerId) throw new DnaError('The registrar isn’t connected yet.', { status: 503, code: 'Lyrcloud:RegistrarNotConnected' });
  return dnaCall({ base: test ? DNA_TEST : DNA_LIVE, apiKey, resellerId: config.resellerId }, method, path, options);
}

// ---------------------------------------------------------------- OpenSRS, the second registrar

let opensrsCache = { value: null, at: 0 };
async function getOpenSrsConfig() {
  if (env.OPENSRS_JSON) return JSON.parse(env.OPENSRS_JSON);
  if (!OPENSRS_SECRET_NAME) return {};
  if (!opensrsCache.value || Date.now() - opensrsCache.at > 300_000) {
    let value = {};
    try {
      value = JSON.parse((await secrets.send(new GetSecretValueCommand({ SecretId: OPENSRS_SECRET_NAME }))).SecretString || '{}');
    } catch (err) {
      if (err.name !== 'ResourceNotFoundException') console.error('OpenSRS credentials unreadable', err.name);
    }
    opensrsCache = { value, at: Date.now() };
  }
  return opensrsCache.value;
}

// The credentials for one environment, or null when that environment isn't connected.
async function opensrsAccount(registrarEnv = 'live') {
  const config = await getOpenSrsConfig();
  const test = registrarEnv === 'test';
  const username = test ? config.testUsername || config.username : config.username;
  const apiKey = test ? config.testApiKey : config.apiKey;
  return username && apiKey ? { base: test ? OPENSRS_TEST : OPENSRS_LIVE, username, apiKey } : null;
}
const opensrsOn = async (registrarEnv = 'live') => Boolean(await opensrsAccount(registrarEnv));
const dnaOn = async (registrarEnv = 'live') => {
  const config = await getDnaConfig();
  return Boolean(config.resellerId && (registrarEnv === 'test' ? config.testApiKey : config.apiKey));
};

// One OpenSRS command, live unless `registrarEnv` is 'test'. `domain` goes beside the attributes, as the
// reseller-level get and modify commands want it.
async function osrs(action, attributes, { domain, ...options } = {}, registrarEnv = 'live') {
  const account = await opensrsAccount(registrarEnv);
  if (!account) throw new OpenSrsError('The registrar isn’t connected yet.', { status: 503, code: 'Lyrcloud:RegistrarNotConnected', sent: false });
  return opensrsCall(account, action, attributes, { domain, ...options });
}

let routingCache = { value: null, at: 0 };
async function getRouting() {
  if (!routingCache.value || Date.now() - routingCache.at > 30_000) {
    const stored = (await getItem(ROUTING_KEY)) || {};
    routingCache = { value: { primary: stored.primary === 'dna' ? 'dna' : 'opensrs', dnaOnly: Array.isArray(stored.dnaOnly) ? stored.dnaOnly : [] }, at: Date.now() };
  }
  return routingCache.value;
}

// What OpenSRS charges for each TLD Lyrcloud sells (three GET_PRICE calls a TLD, too slow for a web
// request), so the scheduled run refreshes it twice a day and requests read the stored table. A table more
// than two days old isn't used: OpenSRS may have raised prices, and DNA sells meanwhile.
const OPENSRS_PRICES_USABLE_MS = 2 * 86_400_000;
let opensrsPricesCache = { value: null, at: 0 };
async function opensrsWholesale() {
  if (!(await opensrsOn())) return {};
  if (opensrsPricesCache.value && Date.now() - opensrsPricesCache.at < 300_000) return opensrsPricesCache.value;
  const stored = await getItem(OPENSRS_PRICES_KEY);
  const table = stored?.table && Date.now() - Date.parse(stored.fetchedAt) < OPENSRS_PRICES_USABLE_MS ? stored.table : {};
  opensrsPricesCache = { value: table, at: Date.now() };
  return table;
}

// Re-reads OpenSRS's prices when the stored table is over 12 hours old (or `force`), at most every 15 minutes.
export async function refreshOpenSrsPrices({ force = false } = {}) {
  if (!(await opensrsOn())) return null;
  const stored = await getItem(OPENSRS_PRICES_KEY);
  const fresh = stored?.fetchedAt && Date.now() - Date.parse(stored.fetchedAt) < PRICES_MAX_AGE_MS;
  const tried = stored?.attemptedAt && Date.now() - Date.parse(stored.attemptedAt) < 15 * 60_000;
  if (!force && (fresh || tried)) return stored?.table || null;
  await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...OPENSRS_PRICES_KEY, ...(stored || {}), attemptedAt: now() } }));
  const config = await getPricing();
  const table = {};
  let failures = 0;
  let problem = null;
  await pool(config.tlds, 4, async (tld) => {
    const domain = `lyrcloud-price-check.${tld}`;
    const ask = (regType) => osrs('GET_PRICE', { domain, period: 1, reg_type: regType, all_periods: 1 }).catch((err) => {
      if (err instanceof OpenSrsError && err.status === 409) return null; // not sold there
      failures += 1;
      problem = err.message;
      throw err;
    });
    try {
      const [register, renew, transfer] = await Promise.all([ask('new'), ask('renewal'), ask('transfer')]);
      const entry = opensrsPriceEntry(tld, { register, renew, transfer });
      if (entry) table[tld] = entry;
    } catch (err) {
      console.error('OpenSRS price failed', tld, err.code || err.name, err.message);
    }
  });
  // Keep the last good table while OpenSRS is unreachable (an IP that isn't allowed fails every call).
  if (failures && !Object.keys(table).length) {
    await update(OPENSRS_PRICES_KEY, { problem });
    return stored?.table || null;
  }
  await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...OPENSRS_PRICES_KEY, table, fetchedAt: now(), attemptedAt: now(), problem: null } }));
  opensrsPricesCache = { value: null, at: 0 };
  return table;
}

async function wholesale() {
  const [dnaTable, opensrsTable, routing] = await Promise.all([
    dnaWholesale(),
    opensrsWholesale().catch((err) => { console.error('OpenSRS prices unavailable', err.code || err.name, err.message); return {}; }),
    getRouting(),
  ]);
  return routePrices(dnaTable, opensrsTable, routing);
}

// What DNA charges, per TLD, refreshed twice a day: the live catalogue, read for the account's price group.
let pricesCache = { value: null, at: 0 };
async function dnaWholesale() {
  if (pricesCache.value && Date.now() - pricesCache.at < PRICES_MAX_AGE_MS) return pricesCache.value;
  const stored = await getItem(PRICES_KEY);
  if (stored && Date.now() - Date.parse(stored.fetchedAt) < PRICES_MAX_AGE_MS) {
    pricesCache = { value: stored.table, at: Date.parse(stored.fetchedAt) };
    return stored.table;
  }
  let table;
  try {
    const account = await dna('GET', 'deposit/accounts/me');
    const items = [];
    for (let skip = 0; ; skip += 1000) {
      const page = await dna('GET', 'products/tlds', { query: { maxResultCount: 1000, skipCount: skip, currency: 'USD' } });
      items.push(...(page?.items || []));
      if (!page?.items?.length || items.length >= (page.totalCount ?? 0)) break;
    }
    table = dnaPriceTable(items, account?.resellerGroupName);
  } catch (err) {
    // Keep selling at the last known prices if DNA is briefly unreachable; nothing is sold without any.
    console.error('DNA price list failed', err.code || err.name, err.message);
    if (stored?.table) return stored.table;
    if (err instanceof DnaError && err.status === 503) return {};
    throw err;
  }
  await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...PRICES_KEY, table, fetchedAt: now() } }));
  pricesCache = { value: table, at: Date.now() };
  return table;
}

const sellable = (prices, config, tld) => config.tlds.includes(tld) && prices[tld]?.plain !== false
  && Number.isFinite(prices[tld]?.register) && Number.isFinite(prices[tld]?.renew);
// Whether the domain's DNS is hosted by Lyrcloud: DNA's zones for domains registered here, a Route 53
// hosted zone for ones bought before the switch.
const lyrcloudDns = (item) => item.dnsProvider === 'dna' || Boolean(item.hostedZoneId);

// Stripe credentials ({} until the super admin connects Stripe). Re-read every minute.
let stripeCache = { value: null, at: 0 };
async function getStripe() {
  if (env.STRIPE_JSON) return JSON.parse(env.STRIPE_JSON);
  if (!stripeCache.value || Date.now() - stripeCache.at > 60_000) {
    const raw = (await secrets.send(new GetSecretValueCommand({ SecretId: STRIPE_SECRET_NAME }))).SecretString;
    stripeCache = { value: JSON.parse(raw || '{}'), at: Date.now() };
  }
  return stripeCache.value;
}
async function saveStripe(value) {
  await secrets.send(new PutSecretValueCommand({ SecretId: STRIPE_SECRET_NAME, SecretString: JSON.stringify(value) }));
  stripeCache = { value, at: Date.now() };
}

// Pay with Lyrpay keys ({} until the lyrcloud/lyrpay secret exists). Re-read every minute.
let lyrpayCache = { value: null, at: 0 };
async function getLyrpay() {
  if (env.LYRPAY_JSON) return JSON.parse(env.LYRPAY_JSON);
  if (!env.LYRPAY_SECRET_NAME) return {};
  if (!lyrpayCache.value || Date.now() - lyrpayCache.at > 60_000) {
    let value = {};
    try {
      value = JSON.parse((await secrets.send(new GetSecretValueCommand({ SecretId: env.LYRPAY_SECRET_NAME }))).SecretString || '{}');
    } catch (err) {
      if (err.name !== 'ResourceNotFoundException') console.error('Lyrpay keys unreadable', err.name);
    }
    lyrpayCache = { value, at: Date.now() };
  }
  return lyrpayCache.value;
}

export class StripeError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function stripe(method, path, params, { idempotencyKey, secretKey } = {}) {
  const key = secretKey || (await getStripe()).secretKey;
  if (!key) throw new StripeError('Payments aren’t set up yet.', 503);
  const form = stripeForm(params).toString();
  const res = await fetch(`https://api.stripe.com/v1${path}${method === 'GET' && form ? `?${form}` : ''}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(method !== 'GET' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    },
    body: method === 'GET' ? undefined : form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new StripeError(data.error?.message || `Stripe returned ${res.status}`, res.status, data.error?.code);
  return data;
}

// ---------------------------------------------------------------- callers

async function caller(event) {
  const userId = event.requestContext?.authorizer?.jwt?.claims?.sub;
  if (!userId) return null;
  const profile = (await ddb.send(new GetCommand({ TableName: USERS_TABLE, Key: { userId } }))).Item || { userId };
  return { userId, profile, role: roleFor(profile, SUPER_ADMIN_EMAIL), plan: planFor(profile), email: profile.email || null };
}

// ---------------------------------------------------------------- availability

// Our words for DNA's answers: AVAILABLE, UNAVAILABLE, PREMIUM, DOCUMENTS, NOT_SOLD, INVALID or DONT_KNOW
// (dnaAvailability). Cached briefly so searches stay cheap; DNA allows 2 searches a second.
const availKey = (domain) => ({ pk: `avail#${domain}`, sk: 'avail' });
async function cacheAvailability(domain, status) {
  await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...availKey(domain), availability: status, expiresAt: Math.floor(Date.now() / 1000) + AVAILABILITY_CACHE_SECONDS } }));
}

// OpenSRS's answer for one name, straight from the registry (no_cache).
async function opensrsLookup(domain) {
  try {
    return opensrsAvailability(await osrs('LOOKUP', { domain, no_cache: 1 }));
  } catch (err) {
    if (err instanceof OpenSrsError && err.code === 701) return 'NOT_SOLD';
    if (err instanceof OpenSrsError && err.status === 409) return 'INVALID';
    throw err;
  }
}

// One name, from the registrar that would sell it (`registrar`), asking the other if that one can't answer.
async function availability(domain, { fresh = false, registrar = 'dna' } = {}) {
  if (!fresh) {
    const cached = await getItem(availKey(domain));
    if (cached && cached.expiresAt > Date.now() / 1000) return cached.availability;
  }
  const askDna = async () => dnaAvailability((await dna('POST', 'domains/search', { body: { domainName: domain } }))?.info);
  const order = registrar === 'opensrs' ? [opensrsLookup, askDna] : [askDna, opensrsLookup];
  let status;
  try {
    status = await order[0](domain);
  } catch (err) {
    const otherOn = registrar === 'opensrs' ? await dnaOn() : await opensrsOn();
    if (!otherOn) throw err;
    console.error('availability: first registrar failed, asking the other', domain, err.code || err.name, err.message);
    status = await order[1](domain);
  }
  await cacheAvailability(domain, status);
  return status;
}

// Several names at once with bulk-search (30 a call). DNA silently drops names it can't answer, so
// results are matched by name, and a missing one is "don't know", never "available".
async function availabilityMany(domains) {
  const statuses = new Map();
  const unknown = [];
  await pool(domains, 4, async (domain) => {
    const cached = await getItem(availKey(domain));
    if (cached && cached.expiresAt > Date.now() / 1000) statuses.set(domain, cached.availability);
    else unknown.push(domain);
  });
  for (let i = 0; i < unknown.length; i += 30) {
    const batch = unknown.slice(i, i + 30);
    try {
      const answer = await dna('POST', 'domains/bulk-search', { body: batch.map((domainName) => ({ domainName })) });
      const byName = new Map((answer?.infos || []).map((info) => [String(info.domainName).toLowerCase(), info]));
      await pool(batch, 4, async (domain) => {
        const status = dnaAvailability(byName.get(domain));
        statuses.set(domain, status);
        if (status !== 'DONT_KNOW') await cacheAvailability(domain, status);
      });
    } catch (err) {
      console.error('bulk search failed', err.code || err.name, err.message);
      // DNA down or not connected: OpenSRS answers the names one at a time instead.
      const backup = await opensrsOn();
      await pool(batch, 4, async (domain) => {
        let status = 'DONT_KNOW';
        if (backup) {
          status = await opensrsLookup(domain).catch(() => 'DONT_KNOW');
          if (status !== 'DONT_KNOW') await cacheAvailability(domain, status);
        }
        statuses.set(domain, status);
      });
    }
  }
  return statuses;
}

const offer = (domain, status, q) => ({ domain, tld: tldOf(domain), available: status === 'AVAILABLE', status, price: q.register, renew: q.renew });

// The free email security check (emailcheck.mjs). API Gateway throttles the route; each container also keeps a
// short per-IP count so one visitor can't use it as a DNS cannon.
const emailChecks = new Map();
async function emailCheck(event) {
  const domain = cleanCheckDomain(event.queryStringParameters?.domain);
  if (!domain) return error(400, 'Enter a domain, like example.com.');
  const ip = event.requestContext?.http?.sourceIp || '-';
  const minute = Math.floor(Date.now() / 60_000);
  const seen = emailChecks.get(ip);
  const count = seen?.minute === minute ? seen.count + 1 : 1;
  emailChecks.set(ip, { minute, count });
  if (emailChecks.size > 5000) emailChecks.clear();
  if (count > 10) return error(429, 'That’s a lot of checks. Try again in a minute.');
  try {
    return json(200, await checkEmail(domain));
  } catch (err) {
    console.error('email check failed', domain, err.code || err.name);
    return error(502, 'DNS didn’t answer in time. Try again.');
  }
}

async function search(event) {
  const q = String(event.queryStringParameters?.q || '').slice(0, 253);
  const name = searchName(q);
  if (!name) return error(400, 'Type a name to search for, like mybrand or mybrand.com.');
  const [config, prices] = await Promise.all([getPricing(), wholesale()]);
  const typed = q.includes('.') ? cleanDomain(q) : null;
  // The typed domain and the first two other TLDs are the results; the rest of the sold TLDs, when
  // available, are the suggestions. One bulk-search answers all of them.
  const candidates = [];
  if (typed && sellable(prices, config, tldOf(typed))) candidates.push(typed);
  for (const tld of config.tlds) {
    const domain = cleanDomain(`${name}.${tld}`);
    if (domain && !candidates.includes(domain) && sellable(prices, config, tld) && candidates.length < 30) candidates.push(domain);
  }
  const statuses = await availabilityMany(candidates);
  const offers = candidates.map((domain) => offer(domain, statuses.get(domain) || 'DONT_KNOW', quote(prices, tldOf(domain), config)));
  const results = offers.slice(0, 3);
  if (typed && !sellable(prices, config, tldOf(typed))) {
    results.unshift({ domain: typed, tld: tldOf(typed), available: false, status: 'NOT_SOLD', price: null, renew: null });
  }
  const suggestions = offers.slice(3).filter((item) => item.available).slice(0, 10);
  return json(200, { query: name, currency: 'usd', results, suggestions });
}

async function priceList() {
  const [config, prices] = await Promise.all([getPricing(), wholesale()]);
  const tlds = config.tlds.filter((tld) => sellable(prices, config, tld)).map((tld) => {
    const q = quote(prices, tld, config);
    return { tld, register: q.register, renew: q.renew, transfer: q.transfer };
  });
  return json(200, { currency: 'usd', tlds });
}

// ---------------------------------------------------------------- domains

// The domain as the browser sees it.
function publicDomain(item, config, prices) {
  // Renewals are priced by the registrar the domain is at.
  const q = prices && config ? quote(REGISTRARS.includes(item.registrar) ? pricesAt(prices, item.registrar) : prices, item.tld, config) : null;
  return {
    domain: item.domain,
    tld: item.tld,
    status: item.status,
    action: item.action,
    autoRenew: item.autoRenew === true,
    expiresAt: item.expiresAt || null,
    nameservers: item.nameservers || [],
    lyrcloudDns: lyrcloudDns(item),
    testRegistry: item.registrarEnv === 'test',
    createdAt: item.createdAt,
    activatedAt: item.activatedAt || null,
    holdUntil: item.status === 'awaiting_payment' ? item.holdUntil : null,
    checkoutUrl: item.status === 'awaiting_payment' ? item.checkoutUrl || null : null,
    operationStatus: item.operationStatus || null,
    operationMessage: item.operationMessage || null,
    failureReason: item.failureReason || null,
    renewing: item.renewing === true,
    lastRenewalError: item.lastRenewalError || null,
    renewPrice: q ? (lyrcloudDns(item) ? q.renew : q.renewNoDns) : null,
    hasCard: Boolean(item.paymentMethodId),
    dnsProvider: item.dnsProvider || null,
    canMoveDns: canMoveDns(item),
    dnsMove: item.dnsMove || null,
  };
}

// ---------------------------------------------------------------- moving a domain's DNS onto Lyrcloud DNS
//
// For a domain registered here whose DNS is elsewhere (Cloudflare, the old registrar, DNA's DNS), in two steps
// so the owner can check the copy before anything changes:
//   prepare  make its Route 53 zone (a site) with every record we can read: DNA's zone in full, or for DNS
//            elsewhere the common names, wildcards, the account's SES DKIM records and a flattened apex as an alias;
//   switch   change the name servers at the registrar (DNA drops any DS record first, so DNSSEC can't break it).
// "cancel" before switching deletes the copied zone. The site turns active once the registry publishes the change.
const canMoveDns = (item) => item.status === 'active' && REGISTRARS.includes(item.registrar) && item.registrarEnv === 'live' && item.dnsProvider !== 'route53';

async function setRegistrarNameservers(item, nameServers) {
  if (item.registrar === 'opensrs') {
    await osrs('ADVANCED_UPDATE_NAMESERVERS', { domain: item.domain, op_type: 'assign', assign_ns: nameServers }, { domain: item.domain }, item.registrarEnv);
  } else {
    await dna('PUT', 'domains/dns/name-server', { body: { domainName: item.domain, nameServers, dnssecMode: 2 } }, item.registrarEnv);
  }
}

async function dnsMove(event, item, who) {
  if (item.ownerId !== who.userId && !isStaff(who.role)) return error(403, 'Only the owner can move the domain’s DNS.');
  const step = parseJson(event)?.step;
  let site = await sites.getSite(item.domain);
  if (site && site.ownerId !== item.ownerId) return error(409, `${item.domain} is set up as a site in another account. Contact support.`);
  if (step === 'prepare') {
    if (!canMoveDns(item)) return error(409, 'This domain’s DNS can’t be moved right now.');
    if (!site) {
      // DNA's own zone can be read in full; anything else is copied from what public DNS answers.
      const records = item.dnsProvider === 'dna'
        ? fromDnaZone(await dna('GET', 'domains/zones', { query: { domainName: item.domain } }), item.domain).map((r) => ({ type: r.type, name: r.label, values: r.values, ttl: r.ttl ?? 300 }))
        : undefined;
      try {
        site = await sites.addSite({ domain: item.domain, ownerId: item.ownerId, ownerEmail: item.ownerEmail, source: 'registered', records, isStaffCaller: true, adopt: true });
      } catch (err) {
        if (err instanceof SiteError) return error(err.status, err.message);
        throw err;
      }
      site = await sites.save(site, { fromMove: true });
    }
    await update(domainKey(item.domain), { dnsMove: { status: 'prepared', at: now() } });
    return json(200, { site: sites.publicSite(site, await sites.recordsOf(site)) });
  }
  if (step === 'cancel') {
    if (item.dnsMove?.status !== 'prepared') return error(409, 'There’s no DNS move to call off.');
    if (site?.fromMove) await sites.discardSite(site);
    await update(domainKey(item.domain), {}, ['dnsMove']);
    return json(200, { cancelled: true });
  }
  if (step === 'switch') {
    if (item.dnsMove?.status !== 'prepared' || !site) return error(409, 'Copy the records first, then switch.');
    if (!canMoveDns(item)) return error(409, 'This domain’s DNS can’t be moved right now.');
    try {
      await setRegistrarNameservers(item, site.nameservers);
    } catch (err) {
      if ((err instanceof DnaError && err.status < 500) || (err instanceof OpenSrsError && err.status === 409)) return error(409, `The registrar refused the change: ${err.message}`);
      throw err;
    }
    await sites.save(site, { source: 'registered' }, ['fromMove']);
    const saved = await update(domainKey(item.domain), {
      dnsProvider: 'route53', hostedZoneId: site.zoneId, nameservers: site.nameservers, previousNameservers: item.nameservers || [],
      dnsMove: { status: 'switched', at: now() },
    });
    return json(200, { domain: publicDomain(saved, await getPricing(), await wholesale()) });
  }
  return error(400, 'Send { "step": "prepare" | "switch" | "cancel" }.');
}

// The link in a forwarding confirmation e-mail.
async function confirmMailDestination(event) {
  const address = await mailService.confirm(event.queryStringParameters?.token);
  const page = (title, text) => ({
    statusCode: address ? 200 : 400,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 20px;line-height:1.6;color:#0b1220"><h1 style="font-size:1.6rem">${title}</h1><p>${text}</p><p><a href="${SITE_URL}/dash/" style="color:#0369a1">Open the Lyrcloud dashboard</a></p></body>`,
  });
  if (!address) return page('That link has expired', 'Ask for a new confirmation e-mail from the site’s Email page in Lyrcloud.');
  return page('Address confirmed', `Lyrcloud can now forward e-mail to <b>${address.replace(/[<>&"]/g, '')}</b>. Pick it as a destination on the site’s Email page.`);
}

const publicOrder = (order) => ({
  orderId: order.orderId,
  domain: order.domain,
  action: order.action,
  years: order.years,
  amount: order.amountCents,
  status: order.status,
  auto: order.auto === true,
  createdAt: order.createdAt,
  failureReason: order.failureReason || null,
});

// A hold that nobody paid for: it can be taken over.
const staleHold = (item) => item.status === 'awaiting_payment' && Date.parse(item.holdUntil) < Date.now();

async function myDomains(who) {
  const [items, billing, config, prices, stripeConfig] = await Promise.all([itemsOf(who.userId), getItem(billingKey(who.userId)), getPricing(), wholesale(), getStripe()]);
  const domains = items.filter((item) => item.kind === 'domain' && !staleHold(item)).map((item) => publicDomain(item, config, prices));
  const orders = items.filter((item) => item.kind === 'order' && item.status !== 'open' && item.status !== 'expired').slice(0, 20).map(publicOrder);
  const subdomains = {
    enabled: subdomainsOn(),
    zone: SUB_ZONE || null,
    price: config.subdomainCents,
    freeWithPlan: config.subdomainFreePlans.includes(who.plan),
    freePlans: config.subdomainFreePlans,
    items: items.filter((item) => item.kind === 'subdomain' && !staleHold(item) && item.status !== 'expired').map((item) => publicSubdomain(item, config)),
  };
  const live = new Set(items.filter((item) => item.kind === 'lyr').map((item) => item.name));
  const lyrReservations = items.filter((item) => item.kind === 'lyrwait').map((item) => ({ name: item.name, createdAt: item.createdAt, live: live.has(item.name) }));
  return json(200, { domains, orders, subdomains, lyrReservations, contact: billing?.contact || null, paymentsReady: Boolean(stripeConfig.secretKey), lyrpayReady: Boolean(stripeConfig.secretKey) && lyrpay.usable(await getLyrpay()), currency: 'usd' });
}

const UNTRANSFERABLE = 'This domain can’t be transferred right now. Unlock it at your current registrar, and note that domains can’t move within 60 days of being registered or transferred.';

// Asks DNA whether `domain` can move to Lyrcloud with `authCode`. Returns a refusal message, or null.
// DNA answers a refusal with an error code rather than a false field (docs: "Transfer a domain in").
async function transferRefusal(domain, authCode, prices, registrar = 'dna') {
  const facts = prices[tldOf(domain)];
  if (facts?.transferable === false) return `.${tldOf(domain)} domains can’t be transferred to Lyrcloud.`;
  if (facts?.transferCheck === false) return null; // the registry has no pre-transfer check; /transfer decides
  if (registrar === 'opensrs') {
    // OpenSRS can't check the code beforehand; a wrong one fails the transfer itself, which is refunded.
    try {
      return opensrsTransferRefusal((await osrs('CHECK_TRANSFER', { domain, check_status: 0 })).attributes);
    } catch (err) {
      if (opensrsAccountProblem(err)) return null; // DNA may take it as the backup
      if (err instanceof OpenSrsError && err.status === 409) return err.message || UNTRANSFERABLE;
      throw err;
    }
  }
  try {
    const check = await dna('POST', 'domains/transfers/check', { body: { domainName: domain, authCode } });
    if (check?.isPremium) return 'Premium domains can’t be transferred to Lyrcloud yet.';
    if (check?.transferLock) return TRANSFER_REFUSALS['Dna.DomainService:Domain:10006'];
    if (check && check.authCodeIsValid === false) return TRANSFER_REFUSALS['Dna.DomainService:Domain:10008'];
    if (check && check.transferAvailabilityStatus === false) return check.message || UNTRANSFERABLE;
    return null;
  } catch (err) {
    if (!(err instanceof DnaError) || err.status >= 500 || err.status === 429) throw err;
    if (err.code === 'Dna.DomainService:Domain:10025') return null;
    return TRANSFER_REFUSALS[err.code] || err.message || UNTRANSFERABLE;
  }
}

async function checkout(event, who) {
  const body = parseJson(event);
  const refused = checkoutError(body);
  if (refused) return error(...refused);
  const stripeConfig = await getStripe();
  if (!stripeConfig.secretKey) return error(503, 'Domain payments aren’t switched on yet. Please check back soon.');

  const domain = cleanDomain(body.domain);
  const tld = tldOf(domain);
  const { action } = body;
  const years = body.years ?? 1;
  const [config, routed] = await Promise.all([getPricing(), wholesale()]);
  if (!sellable(routed, config, tld)) return error(400, `Lyrcloud doesn’t sell .${tld} domains yet.`);
  const existing = await getItem(domainKey(domain));
  // A renewal stays at the domain's registrar; a new order goes where the price table sends its TLD.
  let registrar = action === 'renew' && REGISTRARS.includes(existing?.registrar) ? existing.registrar : routed[tld].registrar || 'dna';
  const prices = pricesAt(routed, registrar);
  const q = quote(prices, tld, config);

  let amount;
  let costCents;
  const terms = action === 'renew' ? prices[tld]?.renewYears : action === 'register' ? prices[tld]?.registerYears : null;
  if (terms?.length && !terms.includes(years)) return error(400, `.${tld} domains can be ${action === 'renew' ? 'renewed' : 'registered'} for ${[...terms].sort((a, b) => a - b).join(', ')} years.`);
  if (action === 'renew') {
    if (!existing || existing.ownerId !== who.userId) return error(404, 'That domain isn’t in your account.');
    if (!REGISTRARS.includes(existing.registrar)) return error(409, 'This domain was bought through Lyrcloud’s previous registrar. Contact support to renew it.');
    if (existing.status !== 'active') return error(409, 'Only active domains can be renewed.');
    if (existing.renewing) return error(409, 'A renewal for this domain is already in progress.');
    const withDns = lyrcloudDns(existing);
    amount = (withDns ? q.renew : q.renewNoDns) * years;
    costCents = (withDns ? q.cost.renew : q.cost.renewNoDns) * years;
  } else {
    if (existing && existing.ownerId === who.userId && LIVE_STATUSES.includes(existing.status)) return error(409, `${domain} is already in your account.`);
    const free = !existing || ['failed', 'cancelled'].includes(existing.status) || staleHold(existing) || (existing.status === 'awaiting_payment' && existing.ownerId === who.userId);
    if (!free) return error(409, `${domain} is being bought by someone else. Try again in half an hour, or pick another name.`);
    if (action === 'register') {
      const status = await availability(domain, { fresh: true, registrar });
      if (status === 'PREMIUM') return error(409, `${domain} is a premium name with its own registry price. Lyrcloud doesn’t sell premium names yet.`);
      if (status === 'DOCUMENTS') return error(409, `The registry wants documents before ${domain} can be registered. Lyrcloud can’t take those yet.`);
      if (status !== 'AVAILABLE') return error(409, `${domain} isn’t available to register. If it’s yours, transfer it in instead.`);
    } else {
      const refusal = await transferRefusal(domain, body.authCode.trim(), prices, registrar);
      if (refusal) return error(409, refusal);
    }
    amount = orderAmount(q, action, years);
    costCents = action === 'register' ? q.cost.register + q.cost.renew * (years - 1) : q.cost.transfer;
  }
  if (!Number.isFinite(amount) || amount < 50) return error(400, 'There’s no price for this domain right now.');
  // Don't take a customer's money when Lyrcloud's registrar account can't pay for the domain. A new order
  // moves to the backup registrar when that one can pay and costs no more than the customer is paying.
  if (stripeMode(stripeConfig.secretKey) === 'live' && !(await registrarCanPay(costCents, registrar))) {
    const backup = action === 'renew' ? null : routed[tld].backup;
    const backupPrices = backup ? pricesAt(routed, backup) : null;
    const backupQ = backupPrices ? quote(backupPrices, tld, config) : null;
    const backupCost = backupQ ? (action === 'register' ? backupQ.cost.register + backupQ.cost.renew * (years - 1) : backupQ.cost.transfer) : NaN;
    if (!(Number.isFinite(backupCost) && backupCost <= amount && (await registrarCanPay(backupCost, backup)))) {
      return error(503, 'Domain purchases are paused for a short while. Nothing was charged — please try again later.');
    }
    registrar = backup;
    costCents = backupCost;
  }

  const orderId = randomUUID();
  const createdAt = now();
  const holdUntil = new Date(Date.now() + HOLD_MINUTES * 60_000).toISOString();
  const contact = action === 'renew' ? undefined : cleanContact(body.contact);

  // Hold the name for this buyer while they pay, unless someone else holds it or owns it.
  if (action !== 'renew') {
    try {
      await ddb.send(new PutCommand({
        TableName: TABLE,
        Item: {
          ...domainKey(domain), kind: 'domain', domain, tld, action, ownerId: who.userId, ownerEmail: who.email,
          status: 'awaiting_payment', orderId, holdUntil, createdAt, autoRenew: body.autoRenew !== false, years,
        },
        ConditionExpression: 'attribute_not_exists(pk) OR #s IN (:failed, :cancelled) OR (#s = :awaiting AND (holdUntil < :now OR ownerId = :me))',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':failed': 'failed', ':cancelled': 'cancelled', ':awaiting': 'awaiting_payment', ':now': createdAt, ':me': who.userId },
      }));
    } catch (err) {
      if (isConditionFailure(err)) return error(409, `${domain} was just taken by someone else.`);
      throw err;
    }
  }

  await ddb.send(new PutCommand({
    TableName: TABLE,
    Item: {
      ...orderKey(orderId), kind: 'order', orderId, domain, tld, ownerId: who.userId, action, years, amountCents: amount, costCents, registrar,
      status: 'open', createdAt, ...(contact ? { contact } : {}), ...(action === 'transfer' ? { authCode: body.authCode.trim() } : {}),
    },
  }));

  const label = { register: 'Domain registration', transfer: 'Domain transfer (adds 1 year)', renew: 'Domain renewal' }[action];
  let session;
  const successPath = `/dash/#/domains/${domain}?paid=1`;
  const cancelPath = action === 'renew' ? `/dash/#/domains/${domain}` : `/dash/#/domains/buy?domain=${domain}&action=${action}&cancelled=1`;
  try {
    session = body.payWith === 'lyrpay'
      ? await lyrpay.openPayment(await getLyrpay(), {
        orderId, amountCents: amount, title: `${label}: ${domain}, ${years} year${years === 1 ? '' : 's'}`,
        returnUrl: `${siteOrigin(event)}${successPath}`, cancelUrl: `${siteOrigin(event)}${cancelPath}`,
        metadata: { orderId, domain, action }, email: contact?.email || who.email,
      })
      : await openCheckout(event, who, {
        orderId, amount, domain, action, email: contact?.email,
        title: `${label}: ${domain}`, description: `${years} year${years === 1 ? '' : 's'}`, successPath, cancelPath,
      });
  } catch (err) {
    await update(orderKey(orderId), { status: 'expired', failureReason: err.message });
    if (action !== 'renew') await releaseHold(domain, orderId);
    if (err instanceof StripeError || err instanceof lyrpay.LyrpayError) return error(err.status === 503 ? 503 : 502, `Payment page couldn’t be created: ${err.message}`);
    throw err;
  }
  await update(orderKey(orderId), { sessionId: session.id });
  if (action !== 'renew') await update(domainKey(domain), { checkoutUrl: session.url });
  if (contact) await update(billingKey(who.userId), { kind: 'billing', contact, updatedAt: now() });
  return json(200, { url: session.url, orderId });
}

// A Stripe Checkout page for one order. The card is saved for renewals (setup_future_usage).
async function openCheckout(event, who, { orderId, amount, domain, action, email, title, description, successPath, cancelPath }) {
  const stripeConfig = await getStripe();
  const billing = await getItem(billingKey(who.userId));
  const customer = billing?.stripeCustomers?.[stripeMode(stripeConfig.secretKey)];
  const origin = siteOrigin(event);
  return stripe('POST', '/checkout/sessions', {
    mode: 'payment',
    payment_method_types: ['card'],
    ...(customer ? { customer } : { customer_creation: 'always', customer_email: email || who.email || undefined }),
    client_reference_id: orderId,
    line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: amount, product_data: { name: title, description } } }],
    payment_intent_data: { setup_future_usage: 'off_session', description: title, metadata: { orderId, domain, action } },
    metadata: { orderId, domain, action },
    expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
    success_url: `${origin}${successPath}`,
    cancel_url: `${origin}${cancelPath}`,
  }, { idempotencyKey: `checkout-${orderId}` });
}

async function releaseHold(domain, orderId, key = domainKey(domain)) {
  try {
    await ddb.send(new DeleteCommand({
      TableName: TABLE,
      Key: key,
      ConditionExpression: '#s = :awaiting AND orderId = :o',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':awaiting': 'awaiting_payment', ':o': orderId },
    }));
  } catch (err) {
    if (!isConditionFailure(err)) throw err;
  }
}

// Fetches the domain's record and checks it belongs to the caller (staff may look at any).
async function ownedDomain(name, who) {
  const domain = cleanDomain(name);
  const item = domain && (await getItem(domainKey(domain)));
  if (!item || (item.ownerId !== who.userId && !isStaff(who.role)) || staleHold(item)) return null;
  return item;
}

async function zoneRecords(zoneId) {
  const records = [];
  let start = {};
  for (;;) {
    const page = await dns.send(new ListResourceRecordSetsCommand({ HostedZoneId: zoneId, MaxItems: 300, ...start }));
    records.push(...(page.ResourceRecordSets || []));
    if (!page.IsTruncated) break;
    start = { StartRecordName: page.NextRecordName, StartRecordType: page.NextRecordType, ...(page.NextRecordIdentifier ? { StartRecordIdentifier: page.NextRecordIdentifier } : {}) };
  }
  return records;
}

// DNA zones answer only for live domains; the test environment returns 500 for every zone call.
const dnaZones = (item) => item.dnsProvider === 'dna' && item.registrarEnv !== 'test';

// The registrant's e-mail verification. For most TLDs the registry suspends a domain whose registrant
// hasn't clicked DNA's verification link within 15 days, so the dashboard shows it until it's done.
async function verificationFor(item) {
  if (item.registrar === 'opensrs' && item.status === 'active') {
    try {
      const reply = await osrs('GET_REGISTRANT_VERIFICATION_STATUS', { domain: item.domain }, {}, item.registrarEnv);
      return opensrsVerification(reply.attributes, item.contact?.email);
    } catch (err) {
      console.error('verification check failed', item.domain, err.code || err.name);
      return null;
    }
  }
  if (item.registrar !== 'dna' || item.status !== 'active' || !item.registrantHandle) return null;
  try {
    const answer = await dna('GET', 'contacts/verification/check', { query: { handleCode: item.registrantHandle } }, item.registrarEnv);
    const open = (answer?.results || []).find((result) => result.fieldType === 'Email' && !result.isUserVerified
      && ['None', 'VerificationPending', 'TokenExpired', 'MailChanged', 0, 1, 3, 6].includes(result.operationStatus));
    return open ? { pending: true, email: open.fieldValue || null, deadline: dnaDate(open.tokenExpireDate), expired: [3, 'TokenExpired'].includes(open.operationStatus) } : { pending: false };
  } catch (err) {
    if (err.code === 'Dna.DomainService:Contact:Verification:10005') return { pending: false }; // nothing to verify
    console.error('verification check failed', item.domain, err.code || err.name);
    return null;
  }
}

async function domainDetail(item, who) {
  const [config, prices] = await Promise.all([getPricing(), wholesale()]);
  const orders = (await itemsOf(item.ownerId)).filter((row) => row.kind === 'order' && row.domain === item.domain && row.status !== 'open' && row.status !== 'expired').map(publicOrder);
  let records = null;
  if (item.status === 'active' && dnaZones(item)) {
    records = fromDnaZone(await dna('GET', 'domains/zones', { query: { domainName: item.domain } }), item.domain);
  } else if (item.hostedZoneId && item.status === 'active') {
    records = (await zoneRecords(item.hostedZoneId)).map((set) => fromRecordSet(set, item.domain)).filter(Boolean);
  }
  const verification = await verificationFor(item);
  return json(200, { domain: publicDomain(item, config, prices), records, orders, verification, owner: isStaff(who.role) ? item.ownerEmail : undefined });
}

// Sends DNA's verification e-mail to the registrant again (a fresh 15-day link if the old one lapsed).
async function resendVerification(item, who) {
  if (item.ownerId !== who.userId && !isStaff(who.role)) return error(403, 'Only the owner can do that.');
  if (item.registrar === 'opensrs') {
    try {
      await osrs('SEND_REGISTRANT_VERIFICATION_EMAIL', { domain: item.domain }, {}, item.registrarEnv);
    } catch (err) {
      if (err instanceof OpenSrsError && err.status === 409) return error(409, err.message);
      throw err;
    }
    return json(200, { sent: true });
  }
  if (item.registrar !== 'dna' || !item.registrantHandle) return error(409, 'This domain has no e-mail verification to send.');
  try {
    await dna('POST', 'contacts/verification/request', { body: { handleCode: item.registrantHandle } }, item.registrarEnv);
  } catch (err) {
    if (err.code === 'Dna.DomainService:Contact:Verification:10003') return json(200, { sent: false, verified: true });
    if (err.code === 'Dna.DomainService:Contact:Verification:10002') return error(429, 'The e-mail was sent less than a minute ago. Wait a moment and try again.');
    if (err instanceof DnaError && err.status < 500) return error(409, err.message);
    throw err;
  }
  return json(200, { sent: true });
}

// Our record set -> DNA: replace the set if it exists, else add it. DNA locates a set by name and type.
async function changeDnaRecord(event, item, method) {
  const domainName = item.domain;
  const current = fromDnaZone(await dna('GET', 'domains/zones', { query: { domainName } }), domainName);
  if (method === 'PUT') {
    const record = parseJson(event);
    const refused = recordError(record, domainName);
    if (refused) return error(...refused);
    const name = recordName(record.name, domainName);
    const exists = current.some((set) => set.type === record.type && set.name === name);
    const conflict = current.find((set) => set.name === name && (set.type === 'CNAME') !== (record.type === 'CNAME'));
    if (conflict) return error(400, `${name} already has a ${conflict.type} record. A CNAME can’t share its name with other records.`);
    try {
      await dna(exists ? 'PUT' : 'POST', 'domains/zones', {
        query: exists ? { domainName, recordName: dnaLabel(record.name, domainName) } : { domainName },
        body: { zoneStruct: zoneStruct(record, domainName) },
      });
    } catch (err) {
      if (err instanceof DnaError && err.status < 500) return error(400, err.message);
      throw err;
    }
    return json(200, { saved: true });
  }
  const type = event.queryStringParameters?.type;
  const name = recordName(event.queryStringParameters?.name, domainName);
  const existing = current.find((set) => set.type === type && set.name === name);
  if (!existing) return error(404, 'No such record.');
  // DNA deletes one value at a time; the set goes when its last value does.
  for (const value of existing.values) {
    await dna('DELETE', 'domains/zones', { query: { domainName }, body: { name, recordType: type, record: value } });
  }
  return json(200, { deleted: true });
}

async function changeRecord(event, item, method) {
  if (item.status === 'active' && dnaZones(item)) return changeDnaRecord(event, item, method);
  // On Lyrcloud DNS (a site): the site's rules apply, so records the CDN serves stay protected.
  const site = item.hostedZoneId && (await sites.getSite(item.domain));
  if (site && site.zoneId === item.hostedZoneId) {
    try {
      if (method === 'PUT') await sites.putRecord(site, parseJson(event));
      else await sites.deleteRecord(site, event.queryStringParameters?.type, event.queryStringParameters?.name);
    } catch (err) {
      if (err instanceof SiteError) return error(err.status, err.message);
      throw err;
    }
    return json(200, method === 'PUT' ? { saved: true } : { deleted: true });
  }
  if (item.status !== 'active' || !item.hostedZoneId) return error(409, 'DNS records can be edited once the domain is active on Lyrcloud DNS.');
  if (method === 'PUT') {
    const record = parseJson(event);
    const refused = recordError(record, item.domain);
    if (refused) return error(...refused);
    try {
      await dns.send(new ChangeResourceRecordSetsCommand({
        HostedZoneId: item.hostedZoneId,
        ChangeBatch: { Comment: 'Lyrcloud dashboard', Changes: [{ Action: 'UPSERT', ResourceRecordSet: route53RecordSet(record, item.domain) }] },
      }));
    } catch (err) {
      if (err.name === 'InvalidChangeBatch' || err.name === 'InvalidInput') return error(400, err.message);
      throw err;
    }
    return json(200, { saved: true });
  }
  const type = event.queryStringParameters?.type;
  const name = recordName(event.queryStringParameters?.name, item.domain);
  const existing = (await zoneRecords(item.hostedZoneId))
    .find((set) => set.Type === type && String(set.Name).replace(/\.$/, '').replace(/\\052/g, '*') === name && !set.AliasTarget);
  if (!existing || !['A', 'AAAA', 'CNAME', 'MX', 'TXT'].includes(type)) return error(404, 'No such record.');
  await dns.send(new ChangeResourceRecordSetsCommand({ HostedZoneId: item.hostedZoneId, ChangeBatch: { Changes: [{ Action: 'DELETE', ResourceRecordSet: existing }] } }));
  return json(200, { deleted: true });
}

async function domainRoutes(event, method, path, who) {
  if (path === '/domains' && method === 'GET') return myDomains(who);
  if (path === '/domains/checkout' && method === 'POST') return checkout(event, who);
  if (path === '/domains/subdomains' || path.startsWith('/domains/subdomains/')) return subdomainRoutes(event, method, path, who);
  if (path === '/domains/sites' || path.startsWith('/domains/sites/')) return sites.routes(event, method, path, who);
  if (path === '/domains/lyr-waitlist' || path.startsWith('/domains/lyr-waitlist/')) return waitlistRoutes(event, method, path, who);
  if (path.startsWith('/domains/lyr/')) return lyrOwnerRoutes(event, method, path, who);
  const match = path.match(/^\/domains\/([^/]+)(\/records|\/verify-email|\/dns-move)?$/);
  if (!match) return error(404, 'not_found');
  const item = await ownedDomain(decodeURIComponent(match[1]), who);
  if (!item) return error(404, 'That domain isn’t in your account.');
  if (match[2] === '/verify-email') return method === 'POST' ? resendVerification(item, who) : error(404, 'not_found');
  if (match[2] === '/dns-move') return method === 'POST' ? dnsMove(event, item, who) : error(404, 'not_found');
  if (match[2]) {
    if (method === 'PUT' || method === 'DELETE') return changeRecord(event, item, method);
    return error(404, 'not_found');
  }
  if (method === 'GET') return domainDetail(item, who);
  if (method === 'PUT') {
    const body = parseJson(event);
    if (!body || typeof body.autoRenew !== 'boolean') return error(400, 'Send { "autoRenew": true | false }.');
    if (item.ownerId !== who.userId) return error(403, 'Only the owner can change auto-renew.');
    const saved = await update(domainKey(item.domain), { autoRenew: body.autoRenew, ...(body.autoRenew ? {} : { lastRenewalError: null }) });
    return json(200, { domain: publicDomain(saved, await getPricing(), await wholesale()) });
  }
  return error(404, 'not_found');
}

// ---------------------------------------------------------------- payments -> registrar

// A refusal the customer may read; DNA's wording for most, but never Lyrcloud's own account problems.
const DNA_ACCOUNT_CODES = ['Dna.DomainService:Deposit:10001', 'Dna.DomainService:Reseller:10001', 'Lyrcloud:RegistrarAuth', 'Lyrcloud:RegistrarNotConnected'];

// The registrar couldn't act for Lyrcloud's own reasons (funds, key, IP) or wasn't reachable: nothing
// happened at the registry, so the other registrar may take the order.
export function accountProblem(err) {
  if (err instanceof DnaError) return DNA_ACCOUNT_CODES.includes(err.code);
  if (err instanceof OpenSrsError) return opensrsAccountProblem(err);
  return err instanceof TypeError; // fetch failed before any answer (DNS, refused connection)
}

function refusalReason(err) {
  if (accountProblem(err)) {
    console.error('REGISTRAR ACCOUNT PROBLEM: top up or reconnect the registrar', err.name, err.code, err.message, JSON.stringify(err.data || {}));
    return 'Lyrcloud couldn’t complete this purchase right now';
  }
  return err.message || err.name;
}

// Starts the paid operation at OpenSRS, as startOperation does at DNA. Registrations go onto Lyrcloud DNS
// (live) or the reseller's default name servers (test); renewals need the current expiry year.
async function startOpenSrs(order, registrarEnv) {
  const domain = order.domain;
  if (order.action === 'renew') {
    const info = await osrs('GET', { type: 'all_info' }, { domain }, registrarEnv);
    const year = String(info.attributes.registry_expiredate || info.attributes.expiredate || '').slice(0, 4);
    try {
      const renewed = await osrs('RENEW', { domain, period: order.years, currentexpirationyear: year, auto_renew: 0, handle: 'process' }, {}, registrarEnv);
      return `opensrs-renew:${renewed.attributes.order_id || ''}`;
    } catch (err) {
      // Already renewed to that year (a retry after a lost answer): read the new expiry from GET.
      if (err instanceof OpenSrsError && [465, 555].includes(err.code)) return 'opensrs-renew:already';
      throw err;
    }
  }
  const nameServers = registrarEnv === 'live' ? await lyrcloudNameservers(order, null) : null;
  if (registrarEnv === 'live' && !nameServers) {
    // No Lyrcloud DNS zone: DNA (which has free DNS of its own) takes the order instead.
    throw new OpenSrsError('Lyrcloud DNS couldn’t be prepared for this domain.', { status: 503, code: 'Lyrcloud:NoDns', sent: false });
  }
  const common = {
    domain,
    contact_set: opensrsContactSet(order.contact),
    custom_tech_contact: 1,
    auto_renew: 0,
    f_lock_domain: 1,
    handle: 'process',
    ...profileCredentials(),
  };
  if (order.action === 'transfer') {
    const started = await osrs('SW_REGISTER', {
      ...common, reg_type: 'transfer', auth_info: order.authCode, period: 1, change_contact: 1,
    }, {}, registrarEnv);
    return `opensrs-transfer:${started.attributes.transfer_id || started.attributes.id || ''}`;
  }
  const registered = await osrs('SW_REGISTER', {
    ...common,
    reg_type: 'new',
    period: order.years,
    f_whois_privacy: 1,
    custom_nameservers: nameServers ? 1 : 0,
    ...(nameServers ? { nameserver_list: nameserverList(nameServers) } : {}),
  }, {}, registrarEnv);
  return `opensrs-register:${registered.attributes.id || ''}${registered.code === 250 ? ':async' : ''}`;
}

// Whether `registrar` can act in `registrarEnv` (test orders need that registrar's test key).
const registrarUsable = (registrar, registrarEnv) => (registrar === 'opensrs' ? opensrsOn(registrarEnv) : dnaOn(registrarEnv));

// Starts the paid operation at DNA. Registrations and renewals usually finish in the call; transfers wait
// days for approval. followOperation (now, and from the scheduled run) reads the outcome.
async function startOperation(order, registrarEnv, registrar = 'dna') {
  if (registrar === 'opensrs') return startOpenSrs(order, registrarEnv);
  const domainName = order.domain;
  if (order.action === 'renew') {
    const check = await dna('POST', 'domains/renew/check', { body: { domainName, period: order.years } }, registrarEnv);
    if (check && check.renewabilityStatus === false) {
      throw new DnaError(RENEW_REFUSALS[check.errorMessageKey] || 'The registry won’t renew this domain right now.', { status: 409, code: check.errorMessageKey });
    }
    if (check?.isPremium) throw new DnaError('This is a premium domain with its own renewal price. Contact support to renew it.', { status: 409, code: 'Lyrcloud:Premium' });
    try {
      await dna('POST', 'domains/renew', { body: { domainName, period: order.years } }, registrarEnv);
    } catch (err) {
      // The registry already auto-renewed it after expiry; the new expiry is read from /domains/info.
      if (err.code !== 'Dna.DomainService:Domain:10020') throw err;
    }
    return 'dna-renew';
  }
  if (order.action === 'transfer') {
    const started = await dna('POST', 'domains/transfer', { body: { domainName, authCode: order.authCode, period: 1 } }, registrarEnv);
    return `dna-transfer:${started?.domainId || ''}`;
  }
  const nameServers = registrarEnv === 'live' ? await lyrcloudNameservers(order) : DNA_NAMESERVERS;
  const registered = await dna('POST', 'domains/register-with-contacts', {
    body: {
      domainName,
      period: order.years,
      nameServers,
      // One contact fills all four roles (DNA copies it to Admin, Tech and Billing).
      contacts: [{ contactType: 'Registrant', ...dnaContact(order.contact) }],
    },
  }, registrarEnv);
  return `dna-register:${registered?.domainId || ''}`;
}

// A live registration goes straight onto Lyrcloud DNS: the buyer's site (a Route 53 zone with the shared
// name servers), made now. If that can't be done, the domain falls back to DNA's DNS rather than failing
// (`fallback`; OpenSRS passes null and hands the order to DNA instead).
async function lyrcloudNameservers(order, fallback = DNA_NAMESERVERS) {
  try {
    let site = await sites.getSite(order.domain);
    if (site && site.ownerId !== order.ownerId) {
      console.error('site for a newly bought domain belongs to someone else; not using Lyrcloud DNS', order.domain);
      return fallback;
    }
    if (site) site = await sites.save(site, { source: 'registered' });
    else site = await sites.addSite({ domain: order.domain, ownerId: order.ownerId, ownerEmail: order.contact?.email, source: 'registered', importRecords: false });
    return site.nameservers;
  } catch (err) {
    console.error('could not make the Lyrcloud DNS zone', order.domain, err.name, err.message);
    return fallback;
  }
}

// After a registration goes live: WHOIS privacy where the registry offers it, and DNA's DNS. Neither may
// undo the registration, so failures are only logged.
async function afterRegistration(item) {
  const prices = await wholesale().catch(() => ({}));
  if (prices[item.tld]?.privacy !== false) {
    await dna('POST', 'domains/privacy', { body: { domainName: item.domain, privacyStatus: true } }, item.registrarEnv)
      .catch((err) => console.error('privacy failed', item.domain, err.code || err.name, err.message));
  }
  if (item.registrarEnv !== 'test' && item.dnsProvider === 'dna') {
    // Delegates to DNA's name servers if the registry didn't take them at registration; safe to repeat.
    await dna('POST', 'domains/zones/apply', { query: { domainName: item.domain } })
      .catch((err) => console.error('zones/apply failed', item.domain, err.code || err.name, err.message));
  }
}

// Gives the money back when the registrar won't do what was paid for.
async function refund(order, reason) {
  console.error('refunding order', order.orderId, reason);
  if (lyrpay.isLyrpay(order.paymentIntentId)) {
    await lyrpay.refundPayment(await getLyrpay(), order.paymentIntentId);
  } else if (order.paymentIntentId) {
    await stripe('POST', '/refunds', { payment_intent: order.paymentIntentId, metadata: { orderId: order.orderId } }, { idempotencyKey: `refund-${order.orderId}` });
  }
  await update(orderKey(order.orderId), { status: 'refunded', failureReason: reason, refundedAt: now() }, ['authCode']);
  await reverseSale(ddb, AFFILIATES_TABLE, { ...affiliateSale(order), reason });
  if (order.action === 'subdomain' || order.action === 'subdomain-renew') {
    const item = await getItem(subKey(order.domain));
    if (item?.ownerId !== order.ownerId) return;
    if (order.action === 'subdomain-renew') await update(subKey(order.domain), { lastRenewalError: `Renewal failed and was refunded: ${reason}` });
    else if (item.status === 'awaiting_payment') await update(subKey(order.domain), { status: 'failed', failureReason: reason }, ['holdUntil', 'checkoutUrl']);
    return;
  }
  if (order.action === 'renew') {
    await update(domainKey(order.domain), { renewing: false, lastRenewalError: `Renewal failed and was refunded: ${reason}` }, ['renewOrderId', 'renewOperationId']);
  } else {
    await update(domainKey(order.domain), { status: 'failed', failureReason: reason, failedAt: now() }, ['operationId', 'holdUntil', 'checkoutUrl']);
  }
}

export const TEST_MODE_REASON = 'Stripe is in test mode, so no real domain was bought. Connect a live Stripe key to sell domains.';

// After the money is in: start the registrar operation, or refund if it can't start.
// Test-mode payments are fake, so they go to DNA's test environment, which simulates the registry and
// charges nothing; without a DNA test key they're refunded. A renewal goes wherever the domain lives.
// Subdomain test orders are refunded unless ALLOW_TEST_REGISTRATIONS is set, as the tests do.
async function fulfil(order) {
  const testMode = stripeMode((await getStripe()).secretKey) === 'test';
  // A referred customer's order earns their affiliate a share of the margin; a refund below takes it back.
  await recordSale(ddb, AFFILIATES_TABLE, {
    ...affiliateSale(order), saleCents: order.amountCents, costCents: order.costCents || 0, paidAt: order.paidAt,
    description: `${AFFILIATE_LABELS[order.action] || 'Domain order'}: ${order.domain}`,
  });
  if (order.action === 'subdomain' || order.action === 'subdomain-renew') {
    if (testMode && env.ALLOW_TEST_REGISTRATIONS !== '1') await refund(order, TEST_MODE_REASON);
    else await activateSubdomain(order);
    return;
  }
  const domainItem = order.action === 'renew' ? await getItem(domainKey(order.domain)) : null;
  const registrarEnv = domainItem?.registrarEnv || (testMode ? 'test' : 'live');
  // A renewal stays where the domain is; a new order tries the registrar it was priced for, then the backup.
  const first = order.action === 'renew' ? domainItem?.registrar || 'dna' : order.registrar || 'dna';
  const candidates = [first];
  if (order.action !== 'renew') {
    const other = REGISTRARS.find((name) => name !== first);
    const [config, prices] = await Promise.all([getPricing(), wholesale().catch(() => ({}))]);
    const backupQ = prices[order.tld]?.byRegistrar?.[other] ? quote(pricesAt(prices, other), order.tld, config) : null;
    const backupCost = backupQ ? (order.action === 'register' ? backupQ.cost.register + backupQ.cost.renew * ((order.years || 1) - 1) : backupQ.cost.transfer) : NaN;
    // Only when it costs Lyrcloud no more than the customer paid.
    if (Number.isFinite(backupCost) && backupCost <= order.amountCents) candidates.push(other);
  }
  const usable = [];
  for (const name of candidates) if (await registrarUsable(name, registrarEnv)) usable.push(name);
  if (!usable.length) {
    await refund(order, registrarEnv === 'test' ? TEST_MODE_REASON : 'Lyrcloud couldn’t complete this purchase right now');
    return;
  }
  let operationId;
  let reconcile = false;
  let registrar;
  for (const [index, name] of usable.entries()) {
    registrar = name;
    try {
      operationId = await startOperation(order, registrarEnv, name);
      break;
    } catch (err) {
      if (name === 'dna' && alreadyDone(err)) {
        // The registry did it but DNA couldn't record it: never retry, never refund. DNA reconciles it, and
        // the scheduled run picks the domain up once /domains/info knows it.
        console.error('REGISTRAR RECONCILING (do not retry)', order.orderId, order.domain, err.code, err.message);
        operationId = `dna-reconcile:${err.code}`;
        reconcile = true;
        break;
      }
      if (name === 'opensrs' && opensrsMaybeDone(err)) {
        // No answer: it may have gone through. The scheduled run asks OpenSRS until it knows, and refunds
        // only if the domain still isn't there two days later.
        console.error('REGISTRAR RECONCILING (do not retry)', order.orderId, order.domain, err.code, err.message);
        operationId = `opensrs-reconcile:${Date.now()}`;
        reconcile = true;
        break;
      }
      const next = usable[index + 1];
      if (next && accountProblem(err)) {
        console.error(`REGISTRAR FALLBACK: ${name} couldn’t act (${err.code || err.name}: ${err.message}); trying ${next}`, order.orderId, order.domain);
        continue;
      }
      await refund(order, refusalReason(err));
      return;
    }
  }
  await update(orderKey(order.orderId), { status: 'processing', operationId, registrarEnv, registrar }, ['authCode']);
  if (order.action === 'renew') {
    await update(domainKey(order.domain), { renewing: true, renewOrderId: order.orderId, renewOperationId: operationId, lastRenewalError: null });
  } else {
    await update(domainKey(order.domain), {
      status: order.action === 'register' ? 'registering' : 'transferring',
      registrar, registrarEnv, ...(order.action === 'register' ? await dnsFor(order, registrarEnv, registrar) : {}),
      operationId, orderId: order.orderId, paidAt: now(), contact: order.contact,
      stripeCustomerId: order.stripeCustomerId, paymentMethodId: order.paymentMethodId,
      ...(reconcile ? { operationMessage: 'The registry is confirming this order.' } : {}),
    }, ['holdUntil', 'checkoutUrl']);
  }
  // Most registrations and every renewal are already done: show them as such without waiting for the run.
  if (!reconcile && order.action !== 'transfer') {
    try {
      await followOperation(await getItem(domainKey(order.domain)));
    } catch (err) {
      console.error('immediate follow-up failed', order.domain, err.code || err.name, err.message);
    }
  }
}

// Which DNS a new registration ended up on: its Lyrcloud site's zone, or the registrar's own.
async function dnsFor(order, registrarEnv, registrar = 'dna') {
  const site = registrarEnv === 'live' ? await sites.getSite(order.domain) : null;
  return site && site.ownerId === order.ownerId && site.source === 'registered'
    ? { dnsProvider: 'route53', hostedZoneId: site.zoneId, nameservers: site.nameservers }
    : { dnsProvider: registrar };
}

async function onCheckoutCompleted(session) {
  const orderId = session.metadata?.orderId || session.client_reference_id;
  const order = orderId && (await getItem(orderKey(orderId)));
  if (!order || order.sessionId !== session.id || session.payment_status !== 'paid') return;
  if (session.amount_total !== order.amountCents || session.currency !== 'usd') {
    console.error('amount mismatch', orderId, session.amount_total, order.amountCents);
    return;
  }
  const intent = await stripe('GET', `/payment_intents/${session.payment_intent}`);
  let claimed;
  try {
    claimed = await update(orderKey(orderId), {
      status: 'paid', paidAt: now(), paymentIntentId: intent.id, stripeCustomerId: session.customer, paymentMethodId: intent.payment_method,
    }, [], ['#st = :open', { '#st': 'status' }, { ':open': 'open' }]);
  } catch (err) {
    if (isConditionFailure(err)) return; // Stripe retried an event we already handled
    throw err;
  }
  // Test and live mode have separate customers; remember this buyer's for their next checkout.
  const mode = stripeMode((await getStripe()).secretKey);
  const billing = await getItem(billingKey(order.ownerId));
  await update(billingKey(order.ownerId), { kind: 'billing', stripeCustomers: { ...(billing?.stripeCustomers || {}), [mode]: session.customer }, updatedAt: now() });
  if (order.action === 'renew') {
    await update(domainKey(order.domain), { stripeCustomerId: session.customer, paymentMethodId: intent.payment_method });
  }
  await fulfil(claimed);
}

async function onCheckoutExpired(session) {
  const orderId = session.metadata?.orderId || session.client_reference_id;
  const order = orderId && (await getItem(orderKey(orderId)));
  if (!order || order.status !== 'open') return;
  await update(orderKey(orderId), { status: 'expired' }, ['authCode']);
  if (order.action === 'subdomain') await releaseHold(order.domain, orderId, subKey(order.domain));
  else if (order.action !== 'renew') await releaseHold(order.domain, orderId);
}

// A Lyrpay payment for an order was paid: claim the order once, then buy the domain (as onCheckoutCompleted does).
async function onLyrpayPaid(payment) {
  if (planOrderFrom(payment.reference)) return onPlanPaid(payment);
  const order = payment.reference && (await getItem(orderKey(payment.reference)));
  if (!order || order.sessionId !== payment.id || payment.status !== 'paid') return;
  if (lyrpay.paidCents(payment) !== order.amountCents || payment.currency !== 'USD') {
    console.error('amount mismatch', order.orderId, payment.amount, payment.currency, order.amountCents);
    return;
  }
  let claimed;
  try {
    claimed = await update(orderKey(order.orderId), { status: 'paid', paidAt: now(), paymentIntentId: payment.id, paidWith: 'lyrpay' },
      [], ['#st = :open', { '#st': 'status' }, { ':open': 'open' }]);
  } catch (err) {
    if (isConditionFailure(err)) return; // already handled (callback and scheduled run both saw it)
    throw err;
  }
  await fulfil(claimed);
}

async function lyrpayCallback(event) {
  const message = lyrpay.verify(await getLyrpay(), rawBody(event), event.headers?.['lyrpay-signature']);
  if (!message) return error(400, 'Bad signature.');
  if (message.type === 'payment.paid') await onLyrpayPaid(message.payment || {});
  return json(200, { received: true });
}

// Lyrpay orders still open after their payment's 30 minutes: paid ones go ahead (a callback was missed),
// expired or cancelled ones give the name back.
async function sweepLyrpayOrders() {
  const keys = await getLyrpay();
  if (!lyrpay.usable(keys)) return 0;
  const cutoff = new Date(Date.now() - 35 * 60_000).toISOString();
  const open = (await collect(ScanCommand, {
    FilterExpression: '#k = :order AND #s = :open',
    ExpressionAttributeNames: { '#k': 'kind', '#s': 'status' },
    ExpressionAttributeValues: { ':order': 'order', ':open': 'open' },
  })).filter((order) => lyrpay.isLyrpay(order.sessionId) && order.createdAt < cutoff);
  for (const order of open) {
    try {
      const payment = await lyrpay.getPayment(keys, order.sessionId);
      if (payment.status === 'paid') await onLyrpayPaid(payment);
      else if (['expired', 'cancelled'].includes(payment.status)) await onCheckoutExpired({ metadata: { orderId: order.orderId } });
    } catch (err) {
      console.error('Lyrpay order check failed', order.orderId, err.message);
    }
  }
  return open.length;
}

// ---------------------------------------------------------------- plans paid with Lyrpay (plans.mjs)

const planOrderKey = (id) => ({ pk: `planorder#${id}`, sk: 'planorder' });
const planOrderOut = ({ pk, sk, ...o }) => o;

async function onPlanPaid(payment) {
  const order = await getItem(planOrderKey(planOrderFrom(payment.reference)));
  if (!order || order.sessionId !== payment.id || payment.status !== 'paid') return;
  if (lyrpay.paidCents(payment) !== order.amountCents || payment.currency !== 'USD') {
    console.error('plan amount mismatch', order.orderId, payment.amount, payment.currency);
    return;
  }
  try {
    await update(planOrderKey(order.orderId), { status: 'paid', paidAt: now() }, [], ['#st = :open', { '#st': 'status' }, { ':open': 'open' }]);
  } catch (err) {
    if (isConditionFailure(err)) return;
    throw err;
  }
  const profile = (await ddb.send(new GetCommand({ TableName: USERS_TABLE, Key: { userId: order.userId } }))).Item || {};
  await ddb.send(new UpdateCommand({
    TableName: USERS_TABLE,
    Key: { userId: order.userId },
    UpdateExpression: 'SET #p = :p, planPaidThrough = :t, planSource = :s, planUpdatedAt = :now',
    ExpressionAttributeNames: { '#p': 'plan' },
    ExpressionAttributeValues: { ':p': order.plan, ':t': extendPlan(profile, order.plan, order.period), ':s': 'lyrpay', ':now': now() },
  }));
  await recordSale(ddb, AFFILIATES_TABLE, {
    source: 'lyrcloud-plan', orderId: order.orderId, customerId: order.userId, saleCents: order.amountCents, paidAt: now(),
    description: `Lyrcloud ${PAID_PLANS[order.plan]?.name || order.plan} plan, ${order.period === 'year' ? '1 year' : '1 month'}`,
  });
}

async function planRoutes(event, method, path, who) {
  if (path === '/domains/plan' && method === 'GET') {
    const orders = (await itemsOf(who.userId)).filter((item) => item.kind === 'planorder');
    return json(200, {
      plan: who.plan,
      planPaidThrough: who.profile.planPaidThrough || null,
      planSource: who.profile.planSource || null,
      prices: Object.fromEntries(Object.keys(PAID_PLANS).map((id) => [id, { month: planPriceCents(id, 'month'), year: planPriceCents(id, 'year') }])),
      lyrpayReady: lyrpay.usable(await getLyrpay()),
      orders: orders.map(planOrderOut).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 20),
    });
  }
  if (path === '/domains/plan/checkout' && method === 'POST') {
    const body = parseJson(event);
    const plan = body?.plan;
    const period = PLAN_PERIODS[body?.period] ? body.period : null;
    const amountCents = period && planPriceCents(plan, period);
    if (!amountCents) return error(400, 'Choose Scale, monthly or yearly.');
    if (who.plan === 'enterprise') return error(409, 'You’re on Enterprise already.');
    const keys = await getLyrpay();
    if (!lyrpay.usable(keys)) return error(503, 'Pay with Lyrpay isn’t switched on yet.');
    const orderId = randomUUID();
    const back = `${SITE_URL}/dash/#/plans`;
    let payment;
    try {
      payment = await lyrpay.openPayment(keys, {
        orderId: planReference(orderId), amountCents,
        title: `Lyrcloud ${PAID_PLANS[plan].name} plan, ${period === 'year' ? '1 year' : '1 month'}`,
        returnUrl: `${back}?order=${orderId}`, cancelUrl: back,
        metadata: { kind: 'plan', plan, period }, email: who.email,
      });
    } catch (err) {
      if (err instanceof lyrpay.LyrpayError) return error(502, `Lyrpay: ${err.message}`);
      throw err;
    }
    await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...planOrderKey(orderId), kind: 'planorder', orderId, ownerId: who.userId, userId: who.userId, plan, period, amountCents, status: 'open', sessionId: payment.id, createdAt: now() } }));
    return json(201, { url: payment.url, orderId });
  }
  const check = path.match(/^\/domains\/plan\/orders\/([a-f0-9-]{8,40})\/check$/);
  if (check && method === 'POST') {
    const order = await getItem(planOrderKey(check[1]));
    if (!order || order.userId !== who.userId) return error(404, 'Order not found.');
    if (order.status === 'open') {
      const payment = await lyrpay.getPayment(await getLyrpay(), order.sessionId).catch(() => null);
      if (payment?.status === 'paid') await onLyrpayPaid(payment);
      else if (payment && ['expired', 'cancelled'].includes(payment.status)) await update(planOrderKey(order.orderId), { status: 'failed' }, [], ['#st = :open', { '#st': 'status' }, { ':open': 'open' }]).catch(() => {});
    }
    const fresh = await getItem(planOrderKey(check[1]));
    const profile = (await ddb.send(new GetCommand({ TableName: USERS_TABLE, Key: { userId: who.userId } }))).Item || {};
    return json(200, { order: planOrderOut(fresh), plan: profile.plan || 'launch', planPaidThrough: profile.planPaidThrough || null });
  }
  return error(404, 'not_found');
}

// Scheduled: open plan orders whose callback was missed, and Lyrpay plans that ran out.
async function sweepPlans() {
  const keys = await getLyrpay();
  if (lyrpay.usable(keys)) {
    const cutoff = new Date(Date.now() - 35 * 60_000).toISOString();
    const open = (await collect(ScanCommand, {
      FilterExpression: '#k = :k AND #s = :open',
      ExpressionAttributeNames: { '#k': 'kind', '#s': 'status' },
      ExpressionAttributeValues: { ':k': 'planorder', ':open': 'open' },
    })).filter((order) => order.createdAt < cutoff);
    for (const order of open) {
      const payment = await lyrpay.getPayment(keys, order.sessionId).catch(() => null);
      if (payment?.status === 'paid') await onLyrpayPaid(payment);
      else if (payment && ['expired', 'cancelled'].includes(payment.status)) await update(planOrderKey(order.orderId), { status: 'failed' }, [], ['#st = :open', { '#st': 'status' }, { ':open': 'open' }]).catch(() => {});
    }
  }
  let lapsed = 0;
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(new ScanCommand({ TableName: USERS_TABLE, FilterExpression: 'planSource IN (:l, :g)', ExpressionAttributeValues: { ':l': 'lyrpay', ':g': 'grant' }, ExclusiveStartKey }));
    for (const profile of page.Items || []) {
      if (!planLapsed(profile)) continue;
      await ddb.send(new UpdateCommand({ TableName: USERS_TABLE, Key: { userId: profile.userId }, UpdateExpression: 'SET #p = :launch, planUpdatedAt = :now', ExpressionAttributeNames: { '#p': 'plan' }, ExpressionAttributeValues: { ':launch': 'launch', ':now': now() } }));
      lapsed += 1;
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return lapsed;
}

async function stripeWebhook(event) {
  const body = rawBody(event);
  const stripeConfig = await getStripe();
  if (!validStripeSignature(body, event.headers?.['stripe-signature'], stripeConfig.webhookSecret)) return error(400, 'Bad signature.');
  const payload = JSON.parse(body);
  if (payload.type === 'checkout.session.completed') await onCheckoutCompleted(payload.data.object);
  if (payload.type === 'checkout.session.expired') await onCheckoutExpired(payload.data.object);
  return json(200, { received: true });
}

// ---------------------------------------------------------------- scheduled work

// DNA domain statuses that mean the registration or transfer is over and didn't work.
const DEAD_STATUSES = ['TransferredOut', 'TransferRejected', 'Deleted', 'PendingDelete'];
const TRANSFER_FAILED = { clientRejected: 'The current owner rejected the transfer.', clientCancelled: 'The transfer was cancelled at the current registrar.', serverCancelled: 'The registry cancelled the transfer.' };
const WAITING_WORDS = {
  WaitingForRegistration: 'The registry is still processing the registration.',
  WaitingForDocument: 'The registry is waiting for documents. Contact support.',
  WaitingForIncomingTransfer: 'Waiting for the current registrar to release the domain.',
  ConfirmationEmailSend: 'Waiting for the domain owner to approve the transfer by e-mail.',
};

// As followOperation, for a domain at OpenSRS. A domain OpenSRS can't GET isn't in the account yet.
const RECONCILE_GIVE_UP_MS = 2 * 86_400_000;
async function followOpenSrs(item) {
  const renewal = item.renewing && item.renewOperationId;
  const orderId = renewal ? item.renewOrderId : item.orderId;
  const env = item.registrarEnv;
  const operationId = renewal ? item.renewOperationId : item.operationId;
  const finish = async () => { if (orderId) await update(orderKey(orderId), { status: 'fulfilled', fulfilledAt: now() }); };
  const failed = async (reason) => {
    const order = orderId && (await getItem(orderKey(orderId)));
    if (order && order.status !== 'refunded') await refund(order, reason);
  };

  if (!renewal && item.status === 'transferring') {
    const reply = await osrs('CHECK_TRANSFER', { domain: item.domain, check_status: 1 }, {}, env);
    const transfer = opensrsTransferState(reply.attributes);
    if (transfer.state === 'failed') return failed(transfer.reason);
    if (transfer.state === 'waiting') {
      await update(domainKey(item.domain), { operationStatus: 'pending', operationMessage: transfer.message, checkedAt: now() });
      return;
    }
  }

  let info;
  try {
    info = (await osrs('GET', { type: 'all_info' }, { domain: item.domain }, env)).attributes;
  } catch (err) {
    if (!(err instanceof OpenSrsError) || err.status !== 409) throw err;
    // Not there yet: an asynchronous registry, or an order whose answer was lost. Give a lost one two days.
    const started = Number(String(operationId).split(':')[1]);
    if (String(operationId).startsWith('opensrs-reconcile:') && Number.isFinite(started) && Date.now() - started > RECONCILE_GIVE_UP_MS) {
      return failed('The registrar never confirmed this order.');
    }
    await update(domainKey(item.domain), { checkedAt: now() });
    return;
  }
  const expiresAt = opensrsDate(info.registry_expiredate || info.expiredate) || undefined;
  const nameservers = Array.isArray(info.nameserver_list) ? info.nameserver_list.map((ns) => ns?.name).filter(Boolean) : [];
  const facts = { expiresAt, nameservers: nameservers.length ? nameservers : undefined, checkedAt: now() };
  if (renewal) {
    await update(domainKey(item.domain), { ...facts, renewing: false, lastRenewedAt: now(), lastRenewalError: null }, ['renewOperationId', 'renewOrderId']);
    return finish();
  }
  await update(domainKey(item.domain), { ...facts, status: 'active', activatedAt: now(), operationStatus: 'Active' }, ['operationMessage']);
  if (item.action === 'transfer') {
    // Registrations asked for WHOIS privacy when they were made; a transfer gets it now, where offered.
    await osrs('MODIFY', { affect_domains: 0, data: 'whois_privacy_state', state: 'enable' }, { domain: item.domain }, env)
      .catch((err) => console.error('privacy failed', item.domain, err.code || err.name, err.message));
  }
  return finish();
}

// Reads where a paid operation stands at DNA and moves the domain on: live, still waiting, or refunded.
async function followOperation(item) {
  if (item.registrar === 'opensrs') return followOpenSrs(item);
  if (item.registrar !== 'dna') return; // bought from Route 53 before the switch; nothing to follow here
  const renewal = item.renewing && item.renewOperationId;
  const orderId = renewal ? item.renewOrderId : item.orderId;
  const env = item.registrarEnv;
  const finish = async () => { if (orderId) await update(orderKey(orderId), { status: 'fulfilled', fulfilledAt: now() }); };
  const failed = async (reason) => {
    const order = orderId && (await getItem(orderKey(orderId)));
    if (order && order.status !== 'refunded') await refund(order, reason);
  };

  if (!renewal && item.status === 'transferring') {
    let transfer = null;
    try {
      transfer = await dna('POST', 'domains/transfers/query', { body: { domainName: item.domain } }, env);
    } catch (err) {
      // "Not in a transfer state" once it has finished; anything else is asked again next run.
      if (err.code !== 'Dna.DomainService:Domain:10025' && err.code !== 'Dna.DomainService:Domain:10027') throw err;
    }
    if (TRANSFER_FAILED[transfer?.status]) return failed(TRANSFER_FAILED[transfer.status]);
    if (transfer?.status === 'pending') {
      const by = dnaDate(transfer.finalDate);
      await update(domainKey(item.domain), { operationStatus: 'pending', operationMessage: by ? `Completes by ${by.slice(0, 10)} unless the current owner approves it sooner.` : null, checkedAt: now() });
      return;
    }
  }

  let info;
  try {
    info = await dna('GET', 'domains/info', { query: { domainName: item.domain } }, env);
  } catch (err) {
    // Not in the account yet: a transfer not finished, or a never-retry order DNA is still reconciling.
    if (err.code === 'Dna.DomainService:Domain:10007') {
      await update(domainKey(item.domain), { checkedAt: now() });
      return;
    }
    throw err;
  }
  const facts = { expiresAt: dnaDate(info.expirationDate) || undefined, nameservers: info.nameservers?.length ? info.nameservers : undefined, checkedAt: now() };
  if (renewal) {
    await update(domainKey(item.domain), { ...facts, renewing: false, lastRenewedAt: now(), lastRenewalError: null }, ['renewOperationId', 'renewOrderId']);
    return finish();
  }
  if (info.status === 'Active') {
    const registrant = (info.contacts || []).find((contact) => contact.contactType === 'Registrant');
    const live = await update(domainKey(item.domain), {
      ...facts, status: 'active', activatedAt: now(), operationStatus: 'Active', registrantHandle: registrant?.handle || undefined,
    }, ['operationMessage']);
    if (item.action === 'register') await afterRegistration(live);
    return finish();
  }
  if (DEAD_STATUSES.includes(info.status)) return failed(`The registry reported ${info.status}.`);
  await update(domainKey(item.domain), { ...facts, operationStatus: info.status, operationMessage: WAITING_WORDS[info.status] || info.statusReason || null });
}

// Charges the saved card for an auto-renewing domain, then renews it at the registrar.
async function chargeRenewal(item) {
  const attemptAt = now();
  if (!item.stripeCustomerId || !item.paymentMethodId) {
    await update(domainKey(item.domain), { lastRenewAttemptAt: attemptAt, lastRenewalError: 'No saved card. Renew it from the dashboard.' });
    return;
  }
  const [config, prices] = await Promise.all([getPricing(), wholesale()]);
  const q = quote(pricesAt(prices, item.registrar), item.tld, config);
  const withDns = lyrcloudDns(item);
  const amount = withDns ? q.renew : q.renewNoDns;
  if (!Number.isFinite(amount)) return;
  const orderId = randomUUID();
  const order = {
    ...orderKey(orderId), kind: 'order', orderId, domain: item.domain, tld: item.tld, ownerId: item.ownerId, action: 'renew', years: 1, auto: true,
    amountCents: amount, costCents: withDns ? q.cost.renew : q.cost.renewNoDns, status: 'open', createdAt: attemptAt,
  };
  await ddb.send(new PutCommand({ TableName: TABLE, Item: order }));
  await update(domainKey(item.domain), { lastRenewAttemptAt: attemptAt });
  let intent;
  try {
    intent = await stripe('POST', '/payment_intents', {
      amount, currency: 'usd', customer: item.stripeCustomerId, payment_method: item.paymentMethodId, off_session: true, confirm: true,
      description: `Domain renewal: ${item.domain}`, metadata: { orderId, domain: item.domain, action: 'renew' },
    }, { idempotencyKey: `renew-${orderId}` });
  } catch (err) {
    await update(orderKey(orderId), { status: 'failed', failureReason: err.message });
    await update(domainKey(item.domain), { lastRenewalError: `Auto-renew charge failed: ${err.message}` });
    return;
  }
  if (intent.status !== 'succeeded') {
    await update(orderKey(orderId), { status: 'failed', failureReason: `Payment ${intent.status}` });
    await update(domainKey(item.domain), { lastRenewalError: 'Your bank asked for confirmation. Renew it from the dashboard.' });
    return;
  }
  const paid = await update(orderKey(orderId), { status: 'paid', paidAt: now(), paymentIntentId: intent.id });
  await fulfil(paid);
}

export async function tick() {
  const items = await collect(ScanCommand, { FilterExpression: '#k IN (:d, :s, :w)', ExpressionAttributeNames: { '#k': 'kind' }, ExpressionAttributeValues: { ':d': 'domain', ':s': 'subdomain', ':w': 'site' } });
  const day = 86_400_000;
  await pool(items, 2, async (item) => {
    try {
      if (item.kind === 'subdomain') {
        await subdomainTick(item);
      } else if (item.kind === 'site') {
        await sites.tickSite(item);
      } else if (!REGISTRARS.includes(item.registrar) && item.status !== 'awaiting_payment') {
        // Bought from Route 53 before the switch to DNA: no automatic follow-up or renewal charges.
      } else if ((['registering', 'transferring'].includes(item.status) && item.operationId) || (item.renewing && item.renewOperationId)) {
        await followOperation(item);
      } else if (item.status === 'active' && item.autoRenew && !item.renewing && renewalDue(item.expiresAt)
        && Date.parse(item.expiresAt) > Date.now() && (!item.lastRenewAttemptAt || Date.now() - Date.parse(item.lastRenewAttemptAt) > day)) {
        await chargeRenewal(item);
      } else if (item.status === 'active' && item.expiresAt && Date.parse(item.expiresAt) < Date.now()) {
        await update(domainKey(item.domain), { status: 'expired' });
      } else if (item.status === 'awaiting_payment' && Date.parse(item.holdUntil) < Date.now() - 3600_000) {
        await releaseHold(item.domain, item.orderId);
      }
    } catch (err) {
      console.error('scheduled work failed for', item.domain, err);
    }
  });
  await checkRegistrarBalance().catch((err) => console.error('registrar balance check failed', err));
  await checkOpenSrsBalance().catch((err) => console.error('OpenSRS balance check failed', err.code || err.name, err.message));
  await refreshOpenSrsPrices().catch((err) => console.error('OpenSRS price refresh failed', err.code || err.name, err.message));
  const lyrpayOrders = await sweepLyrpayOrders().catch((err) => { console.error('Lyrpay sweep failed', err); return 0; });
  const lapsedPlans = await sweepPlans().catch((err) => { console.error('plan sweep failed', err); return 0; });
  return { checked: items.length, lyrpayOrders, lapsedPlans };
}


// ---------------------------------------------------------------- name.lyr.cloud subdomains

const subKey = (fqdn) => ({ pk: `sub#${fqdn}`, sk: 'sub' });
const subdomainsOn = () => Boolean(SUB_ZONE && SUB_ZONE_ID);
const SUB_GRACE_MS = 7 * 86_400_000;
const YEAR_MS = 365 * 86_400_000;

function publicSubdomain(item, config) {
  const awaiting = item.status === 'awaiting_payment';
  return {
    name: item.fqdn, label: item.label, status: item.status, free: item.free === true, autoRenew: item.autoRenew === true,
    expiresAt: item.free ? null : item.expiresAt || null, createdAt: item.createdAt,
    holdUntil: awaiting ? item.holdUntil : null, checkoutUrl: awaiting ? item.checkoutUrl || null : null,
    lastRenewalError: item.lastRenewalError || null, failureReason: item.failureReason || null,
    renewPrice: item.free ? 0 : config.subdomainCents,
  };
}

// The item can be (re)claimed by `who` unless someone else holds or owns it.
const CLAIMABLE = {
  ConditionExpression: 'attribute_not_exists(pk) OR #s IN (:expired, :failed) OR (#s = :awaiting AND (holdUntil < :now OR ownerId = :me))',
  names: { '#s': 'status' },
  values: (who) => ({ ':expired': 'expired', ':failed': 'failed', ':awaiting': 'awaiting_payment', ':now': now(), ':me': who.userId }),
};

async function claimSubdomain(event, who) {
  if (!subdomainsOn()) return error(503, `name.${SUB_ZONE || 'lyr.cloud'} addresses are coming soon.`);
  const body = parseJson(event);
  const label = cleanLabel(body?.label);
  if (!label) return error(400, 'Use letters, digits and hyphens, like my-shop.');
  const fqdn = `${label}.${SUB_ZONE}`;
  if (RESERVED_SUBDOMAINS.includes(label)) return error(409, `${fqdn} is reserved.`);
  const config = await getPricing();
  const held = (await itemsOf(who.userId)).filter((item) => item.kind === 'subdomain' && item.status === 'active');
  if (held.some((item) => item.fqdn === fqdn)) return error(409, `${fqdn} is already yours.`);
  if (held.length >= MAX_SUBDOMAINS) return error(409, `You can hold up to ${MAX_SUBDOMAINS} ${SUB_ZONE} names.`);
  const existing = await getItem(subKey(fqdn));
  const claimable = !existing || ['expired', 'failed'].includes(existing.status) || staleHold(existing) || (existing.status === 'awaiting_payment' && existing.ownerId === who.userId);
  if (!claimable) return error(409, `${fqdn} is taken.`);
  const free = config.subdomainFreePlans.includes(who.plan);
  const createdAt = now();
  const base = { ...subKey(fqdn), kind: 'subdomain', fqdn, label, ownerId: who.userId, ownerEmail: who.email, createdAt, autoRenew: body.autoRenew !== false };
  const put = async (item) => {
    try {
      await ddb.send(new PutCommand({ TableName: TABLE, Item: item, ConditionExpression: CLAIMABLE.ConditionExpression, ExpressionAttributeNames: CLAIMABLE.names, ExpressionAttributeValues: CLAIMABLE.values(who) }));
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  };
  if (free) {
    const item = { ...base, status: 'active', free: true, plan: who.plan, activatedAt: createdAt };
    if (!(await put(item))) return error(409, `${fqdn} is taken.`);
    return json(200, { subdomain: publicSubdomain(item, config) });
  }
  if (!(await getStripe()).secretKey) return error(503, 'Payments aren’t switched on yet. Please check back soon.');
  const orderId = randomUUID();
  const holdUntil = new Date(Date.now() + HOLD_MINUTES * 60_000).toISOString();
  if (!(await put({ ...base, status: 'awaiting_payment', free: false, orderId, holdUntil }))) return error(409, `${fqdn} is taken.`);
  await ddb.send(new PutCommand({
    TableName: TABLE,
    Item: { ...orderKey(orderId), kind: 'order', orderId, domain: fqdn, ownerId: who.userId, action: 'subdomain', years: 1, amountCents: config.subdomainCents, costCents: 0, status: 'open', createdAt },
  }));
  let session;
  try {
    session = await openCheckout(event, who, {
      orderId, amount: config.subdomainCents, domain: fqdn, action: 'subdomain', title: `${fqdn} for one year`, description: 'Renews yearly; cancel any time',
      successPath: `/dash/#/domains/sub/${label}?paid=1`, cancelPath: `/dash/#/domains?cancelled=${label}`,
    });
  } catch (err) {
    await update(orderKey(orderId), { status: 'expired', failureReason: err.message });
    await releaseHold(fqdn, orderId, subKey(fqdn));
    if (err instanceof StripeError) return error(502, `Payment page couldn’t be created: ${err.message}`);
    throw err;
  }
  await update(orderKey(orderId), { sessionId: session.id });
  await update(subKey(fqdn), { checkoutUrl: session.url });
  return json(200, { url: session.url, orderId });
}

// Paid: start (or extend) a year. The hold may have run out and gone to someone else: then refund.
async function activateSubdomain(order) {
  const item = await getItem(subKey(order.domain));
  if (!item || item.ownerId !== order.ownerId || (order.action === 'subdomain' && item.status !== 'active' && item.orderId !== order.orderId)) {
    await refund(order, 'The hold on this name ran out before the payment arrived.');
    return;
  }
  const from = item.status === 'active' && item.expiresAt && Date.parse(item.expiresAt) > Date.now() ? Date.parse(item.expiresAt) : Date.now();
  await update(subKey(order.domain), {
    status: 'active', free: false, expiresAt: new Date(from + YEAR_MS).toISOString(), paidAt: now(), activatedAt: item.activatedAt || now(),
    stripeCustomerId: order.stripeCustomerId || item.stripeCustomerId, paymentMethodId: order.paymentMethodId || item.paymentMethodId, lastRenewalError: null,
  }, ['holdUntil', 'checkoutUrl', 'failureReason']);
  await update(orderKey(order.orderId), { status: 'fulfilled', fulfilledAt: now() });
}

// Record sets at or below `fqdn` in the subdomain zone. Route 53 lists names in DNS order, so they sit
// together from `fqdn` on.
async function subRecordSets(fqdn) {
  const sets = [];
  let start = { StartRecordName: fqdn };
  for (;;) {
    const page = await dns.send(new ListResourceRecordSetsCommand({ HostedZoneId: SUB_ZONE_ID, MaxItems: 300, ...start }));
    for (const set of page.ResourceRecordSets || []) {
      const name = String(set.Name).replace(/\.$/, '').replace(/\\052/g, '*');
      if (name !== fqdn && !name.endsWith(`.${fqdn}`)) return sets;
      sets.push(set);
    }
    if (!page.IsTruncated) return sets;
    start = { StartRecordName: page.NextRecordName, StartRecordType: page.NextRecordType };
  }
}

const recordSetName = (set) => String(set.Name).replace(/\.$/, '').replace(/\\052/g, '*');

async function subdomainRoutes(event, method, path, who) {
  if (path === '/domains/subdomains') return method === 'POST' ? claimSubdomain(event, who) : error(404, 'not_found');
  const match = path.match(/^\/domains\/subdomains\/([^/]+)(\/records)?$/);
  const label = match && cleanLabel(decodeURIComponent(match[1]));
  if (!label || !subdomainsOn()) return error(404, 'not_found');
  const fqdn = `${label}.${SUB_ZONE}`;
  const item = await getItem(subKey(fqdn));
  if (!item || (item.ownerId !== who.userId && !isStaff(who.role)) || staleHold(item) || item.status === 'expired') return error(404, 'That name isn’t in your account.');
  const config = await getPricing();
  if (match[2]) {
    if (item.status !== 'active') return error(409, 'Records can be added once the name is active.');
    if (method === 'PUT') {
      const record = parseJson(event);
      const refused = recordError(record, fqdn, { apexCname: true });
      if (refused) return error(...refused);
      try {
        await dns.send(new ChangeResourceRecordSetsCommand({ HostedZoneId: SUB_ZONE_ID, ChangeBatch: { Comment: `Lyrcloud: ${fqdn}`, Changes: [{ Action: 'UPSERT', ResourceRecordSet: route53RecordSet(record, fqdn) }] } }));
      } catch (err) {
        if (err.name === 'InvalidChangeBatch' || err.name === 'InvalidInput') return error(400, err.message);
        throw err;
      }
      return json(200, { saved: true });
    }
    if (method === 'DELETE') {
      const type = event.queryStringParameters?.type;
      const name = recordName(event.queryStringParameters?.name, fqdn);
      const existing = (await subRecordSets(fqdn)).find((set) => set.Type === type && recordSetName(set) === name && !set.AliasTarget);
      if (!existing || !['A', 'AAAA', 'CNAME', 'MX', 'TXT'].includes(type)) return error(404, 'No such record.');
      await dns.send(new ChangeResourceRecordSetsCommand({ HostedZoneId: SUB_ZONE_ID, ChangeBatch: { Changes: [{ Action: 'DELETE', ResourceRecordSet: existing }] } }));
      return json(200, { deleted: true });
    }
    return error(404, 'not_found');
  }
  if (method === 'GET') {
    const records = item.status === 'active' ? (await subRecordSets(fqdn)).map((set) => fromRecordSet(set, fqdn)).filter(Boolean) : [];
    return json(200, { subdomain: publicSubdomain(item, config), records, owner: isStaff(who.role) ? item.ownerEmail : undefined });
  }
  if (item.ownerId !== who.userId) return error(403, 'Only the owner can change this name.');
  if (method === 'PUT') {
    const body = parseJson(event);
    if (!body || typeof body.autoRenew !== 'boolean') return error(400, 'Send { "autoRenew": true | false }.');
    return json(200, { subdomain: publicSubdomain(await update(subKey(fqdn), { autoRenew: body.autoRenew }), config) });
  }
  if (method === 'DELETE') {
    await releaseSubdomain(item);
    return json(200, { released: fqdn });
  }
  return error(404, 'not_found');
}

// Deletes the name's records and frees it.
async function releaseSubdomain(item) {
  // Only the record types customers can create; never anything structural.
  const sets = (await subRecordSets(item.fqdn)).filter((set) => ['A', 'AAAA', 'CNAME', 'MX', 'TXT'].includes(set.Type));
  for (let i = 0; i < sets.length; i += 100) {
    await dns.send(new ChangeResourceRecordSetsCommand({ HostedZoneId: SUB_ZONE_ID, ChangeBatch: { Changes: sets.slice(i, i + 100).map((set) => ({ Action: 'DELETE', ResourceRecordSet: set })) } }));
  }
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: subKey(item.fqdn) }));
}

// Charges the saved card for a paid subdomain's next year.
async function chargeSubRenewal(item) {
  const attemptAt = now();
  await update(subKey(item.fqdn), { lastRenewAttemptAt: attemptAt });
  if (!item.stripeCustomerId || !item.paymentMethodId) {
    await update(subKey(item.fqdn), { lastRenewalError: 'No saved card. Turn auto-renew off and on again after paying, or contact support.' });
    return;
  }
  const amount = (await getPricing()).subdomainCents;
  const orderId = randomUUID();
  await ddb.send(new PutCommand({
    TableName: TABLE,
    Item: { ...orderKey(orderId), kind: 'order', orderId, domain: item.fqdn, ownerId: item.ownerId, action: 'subdomain-renew', years: 1, auto: true, amountCents: amount, costCents: 0, status: 'open', createdAt: attemptAt },
  }));
  let intent;
  try {
    intent = await stripe('POST', '/payment_intents', {
      amount, currency: 'usd', customer: item.stripeCustomerId, payment_method: item.paymentMethodId, off_session: true, confirm: true,
      description: `Renewal: ${item.fqdn}`, metadata: { orderId, domain: item.fqdn, action: 'subdomain-renew' },
    }, { idempotencyKey: `renew-${orderId}` });
  } catch (err) {
    await update(orderKey(orderId), { status: 'failed', failureReason: err.message });
    await update(subKey(item.fqdn), { lastRenewalError: `Auto-renew charge failed: ${err.message}` });
    return;
  }
  if (intent.status !== 'succeeded') {
    await update(orderKey(orderId), { status: 'failed', failureReason: `Payment ${intent.status}` });
    await update(subKey(item.fqdn), { lastRenewalError: 'Your bank asked for confirmation. Contact support to renew.' });
    return;
  }
  await fulfil(await update(orderKey(orderId), { status: 'paid', paidAt: now(), paymentIntentId: intent.id, stripeCustomerId: item.stripeCustomerId, paymentMethodId: item.paymentMethodId }));
}

async function subdomainTick(item) {
  const day = 86_400_000;
  if (item.status === 'awaiting_payment' && Date.parse(item.holdUntil) < Date.now() - 3600_000) {
    await releaseHold(item.fqdn, item.orderId, subKey(item.fqdn));
  } else if (item.status === 'active' && !item.free && item.expiresAt) {
    const expires = Date.parse(item.expiresAt);
    if (expires + SUB_GRACE_MS < Date.now()) {
      if (subdomainsOn()) await releaseSubdomain(item);
    } else if (item.autoRenew && renewalDue(item.expiresAt) && (!item.lastRenewAttemptAt || Date.now() - Date.parse(item.lastRenewAttemptAt) > day)) {
      await chargeSubRenewal(item);
    }
  }
}

// ---------------------------------------------------------------- .lyr waitlist

const waitKey = (name) => ({ pk: `lyrwait#${name}`, sk: 'lyrwait' });

// Whether `name` (already cleaned) can be reserved, and if not, why.
async function lyrNameState(name, who) {
  if (isReservedLyr(name)) return { available: false, reason: 'reserved' };
  const entry = await getItem(lyrKey(name));
  if (entry) return { available: false, reason: who && entry.ownerId === who.userId ? 'yours' : 'taken' };
  const waiting = await getItem(waitKey(name));
  if (waiting) return { available: false, reason: waiting.ownerId === who?.userId ? 'yours' : 'waitlisted' };
  return { available: true, reason: null };
}

async function lyrAvailable(event) {
  const name = cleanLyrName(event.queryStringParameters?.name);
  if (!name) return error(400, 'Use a name like shop.lyr: letters, digits and hyphens.');
  return json(200, { name, ...(await lyrNameState(name, null)) });
}

async function waitlistRoutes(event, method, path, who) {
  if (path === '/domains/lyr-waitlist' && method === 'POST') {
    const name = cleanLyrName(parseJson(event)?.name);
    if (!name) return error(400, 'Use a name like shop.lyr: letters, digits and hyphens.');
    const state = await lyrNameState(name, who);
    if (state.reason === 'yours') return json(200, { reservation: { name } });
    if (!state.available) return error(409, { reserved: `${name} is reserved.`, taken: `${name} is already in use.`, waitlisted: `Someone has already reserved ${name}.` }[state.reason]);
    const mine = (await itemsOf(who.userId)).filter((item) => item.kind === 'lyrwait');
    if (mine.length >= MAX_LYR_RESERVATIONS) return error(409, `You can reserve up to ${MAX_LYR_RESERVATIONS} .lyr names.`);
    const createdAt = now();
    try {
      await ddb.send(new PutCommand({
        TableName: TABLE,
        Item: { ...waitKey(name), kind: 'lyrwait', name, ownerId: who.userId, ownerEmail: who.email, createdAt },
        ConditionExpression: 'attribute_not_exists(pk)',
      }));
    } catch (err) {
      if (isConditionFailure(err)) return error(409, `Someone has just reserved ${name}.`);
      throw err;
    }
    return json(200, { reservation: { name, createdAt } });
  }
  const match = path.match(/^\/domains\/lyr-waitlist\/([^/]+)$/);
  const name = match && cleanLyrName(decodeURIComponent(match[1]));
  if (!name || method !== 'DELETE') return error(404, 'not_found');
  try {
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: waitKey(name), ConditionExpression: 'ownerId = :me', ExpressionAttributeValues: { ':me': who.userId } }));
  } catch (err) {
    if (isConditionFailure(err)) return error(404, 'That reservation isn’t yours.');
    throw err;
  }
  // A name its holder switched on goes off with the reservation; one the super admin made stays.
  try {
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: lyrKey(name), ConditionExpression: 'ownerId = :me', ExpressionAttributeValues: { ':me': who.userId } }));
  } catch (err) {
    if (!isConditionFailure(err)) throw err;
  }
  return json(200, { released: name });
}

// ---------------------------------------------------------------- .lyr names their holders run

const MAX_LYR_CERTS_PER_DAY = 5;

// A .lyr name `who` may run: one they reserved (live or not yet), or one already switched on for them.
async function heldLyr(name, who) {
  const [entry, reservation] = await Promise.all([getItem(lyrKey(name)), getItem(waitKey(name))]);
  if (entry?.ownerId === who.userId) return { entry, reservation };
  if (!entry && reservation?.ownerId === who.userId) return { entry: null, reservation };
  return null;
}

const ownedLyr = (name, entry) => ({
  name,
  live: Boolean(entry),
  records: entry?.records || [],
  certificate: entry?.certificate || null,
  updatedAt: entry?.updatedAt || null,
});

async function lyrOwnerRoutes(event, method, path, who) {
  const match = path.match(/^\/domains\/lyr\/([^/]+)(\/certificate)?$/);
  const name = match && cleanLyrName(decodeURIComponent(match[1]));
  if (!name) return error(404, 'not_found');
  const held = await heldLyr(name, who);
  if (!held) return error(404, `${name} isn’t one of your .lyr names.`);

  if (!match[2] && method === 'GET') return json(200, { lyr: ownedLyr(name, held.entry) });

  if (!match[2] && method === 'PUT') {
    const body = parseJson(event);
    if (!body) return error(400, 'Invalid JSON body.');
    const records = body.records ?? [];
    const refused = lyrRecordsError(records, name, recordError);
    if (refused) return error(...refused);
    const [sets, problem] = normalizeLyrRecords(records, name);
    if (problem) return error(400, problem);
    const item = {
      ...(held.entry || {}), ...lyrKey(name), kind: 'lyr', name, records: sets,
      ownerId: who.userId, owner: who.email || null,
      createdAt: held.entry?.createdAt || now(), updatedAt: now(), updatedBy: who.userId,
    };
    try {
      // Only while the caller still holds it: the reservation (first switch-on) or the live name.
      await ddb.send(new PutCommand({
        TableName: TABLE, Item: item,
        ConditionExpression: held.entry ? 'ownerId = :me' : 'attribute_not_exists(pk)',
        ...(held.entry ? { ExpressionAttributeValues: { ':me': who.userId } } : {}),
      }));
    } catch (err) {
      if (isConditionFailure(err)) return error(409, `${name} changed in the meantime. Reload and try again.`);
      throw err;
    }
    return json(200, { lyr: ownedLyr(name, item) });
  }

  if (match[2] && method === 'POST') {
    if (!held.entry) return error(409, `Switch ${name} on (save its records) before asking for a certificate.`);
    const ca = await getLyrCa();
    if (!ca.keyPem || !ca.certPem) return error(503, 'HTTPS for .lyr is coming soon.');
    const body = parseJson(event);
    if (!body) return error(400, 'Invalid JSON body.');
    let publicKey;
    if (body.csr) {
      if (typeof body.csr !== 'string' || body.csr.length > 16_384) return error(400, 'Paste a PEM certificate signing request (CSR) or public key.');
      try {
        publicKey = publicKeyFrom(body.csr);
      } catch (err) {
        return error(400, err.message);
      }
    }
    const day = now().slice(0, 10);
    const count = held.entry.certDay === day ? held.entry.certCount || 0 : 0;
    if (count >= MAX_LYR_CERTS_PER_DAY) return error(429, `${name} has had ${MAX_LYR_CERTS_PER_DAY} certificates today. Try again tomorrow.`);
    const issued = issueCertificate({ caKeyPem: ca.keyPem, caCertPem: ca.certPem, name, publicKey });
    const certificate = { serial: issued.serial, notAfter: issued.notAfter, issuedAt: now(), ownKey: Boolean(publicKey) };
    await update(lyrKey(name), { certDay: day, certCount: count + 1, certificate }, [], ['ownerId = :me', {}, { ':me': who.userId }]);
    // The private key (when Lyrcloud made one) is only ever in this response; it isn't stored.
    return json(200, { certificate: { ...certificate, days: LEAF_DAYS, certPem: issued.certPem, chainPem: issued.chainPem, rootPem: ca.certPem, keyPem: issued.keyPem } });
  }
  return error(404, 'not_found');
}

// ---------------------------------------------------------------- .lyr resolver and registry

const lyrKey = (name) => ({ pk: `lyr#${name}`, sk: 'lyr' });
const UPSTREAM_DOH = env.UPSTREAM_DOH || 'https://cloudflare-dns.com/dns-query';
const lookupLyr = async (name) => (name ? getItem(lyrKey(name)) : null);

// Resolves a CNAME target outside .lyr through a public resolver's JSON API.
async function chase(target, type) {
  try {
    const res = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(target)}&type=${type}`, { headers: { accept: 'application/dns-json' } });
    return res.ok ? fromJsonAnswers((await res.json()).Answer) : [];
  } catch {
    return [];
  }
}

const dnsMessage = (wire, maxAge) => ({
  statusCode: 200,
  headers: { 'content-type': 'application/dns-message', 'cache-control': `max-age=${maxAge}` },
  body: wire.toString('base64'),
  isBase64Encoded: true,
});

// RFC 8484: GET ?dns=<base64url message> or POST with an application/dns-message body.
// Queries aren't logged: this resolver sees every name its users look up.
async function dnsQuery(event, method) {
  let wire;
  if (method === 'GET') {
    const encoded = event.queryStringParameters?.dns;
    if (!encoded || encoded.length > 1024) return error(400, 'Send the query as ?dns=<base64url>.');
    wire = Buffer.from(encoded, 'base64url');
  } else {
    const type = String(event.headers?.['content-type'] || '').split(';')[0].trim();
    if (type !== 'application/dns-message') return error(415, 'Use Content-Type: application/dns-message.');
    wire = Buffer.from(event.body || '', event.isBase64Encoded ? 'base64' : 'latin1');
    if (wire.length > 4096) return error(413, 'Query too large.');
  }
  let query;
  try {
    query = parseQuery(wire);
  } catch (err) {
    if (err instanceof DnsFormatError) return error(400, 'Not a DNS query.');
    throw err;
  }
  if (isLyrQuestion(query.qname)) {
    if (query.opcode !== 0) return dnsMessage(buildResponse(query, { rcode: RCODE.NOTIMP }), 0);
    const answer = await answerLyr(query, await lookupLyr(registeredLyrName(query.qname)), chase, lookupLyr);
    return dnsMessage(buildResponse(query, answer), 60);
  }
  try {
    const res = await fetch(UPSTREAM_DOH, { method: 'POST', headers: { 'content-type': 'application/dns-message', accept: 'application/dns-message' }, body: wire });
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    return dnsMessage(Buffer.from(await res.arrayBuffer()), 0);
  } catch {
    return dnsMessage(buildResponse(query, { rcode: RCODE.SERVFAIL }), 0);
  }
}

const RCODE_NAMES = Object.fromEntries(Object.entries(RCODE).map(([name, code]) => [code, name]));

async function lyrLookup(event) {
  const raw = String(event.queryStringParameters?.name || '').trim().toLowerCase().replace(/\.$/, '');
  const qname = raw.endsWith('.lyr') ? raw : `${raw}.lyr`;
  if (raw.includes('.') && !raw.endsWith('.lyr')) return error(400, 'This only looks up .lyr names.');
  const type = String(event.queryStringParameters?.type || 'A').toUpperCase();
  if (!TYPES[type] || !/^(?:[a-z0-9_*](?:[a-z0-9_-]{0,61}[a-z0-9])?\.)+lyr$/.test(qname)) return error(400, 'Ask about a name like shop.lyr.');
  const query = { qname, qtype: TYPES[type] };
  const answer = await answerLyr(query, await lookupLyr(registeredLyrName(qname)), chase, lookupLyr);
  return json(200, { name: qname, type, status: RCODE_NAMES[answer.rcode], answers: answer.answers || [] });
}

const publicLyr = (item) => ({ name: item.name, owner: item.owner || null, note: item.note || null, records: item.records || [], createdAt: item.createdAt, updatedAt: item.updatedAt || null });

// Stored records: full names, trimmed values; one set per name and type, and a CNAME stands alone.
function normalizeLyrRecords(records, name) {
  const sets = records.map((record) => ({
    type: record.type,
    name: recordName(record.name, name),
    values: record.values.map((value) => String(value).trim()).filter(Boolean),
    ttl: record.ttl ?? 300,
  }));
  const seen = new Set();
  for (const set of sets) {
    const key = `${set.name}|${set.type}`;
    if (seen.has(key)) return [null, `There are two ${set.type} sets for ${set.name}. Put all values in one.`];
    seen.add(key);
  }
  const clash = sets.find((set) => set.type === 'CNAME' && sets.some((other) => other !== set && other.name === set.name));
  if (clash) return [null, `${clash.name} has a CNAME, so it can’t have other records.`];
  return [sets, null];
}

async function lyrAdminRoutes(event, method, path, who) {
  if (path === '/admin/lyr' && method === 'GET') {
    const items = await collect(ScanCommand, { FilterExpression: '#k IN (:l, :w)', ExpressionAttributeNames: { '#k': 'kind' }, ExpressionAttributeValues: { ':l': 'lyr', ':w': 'lyrwait' } });
    const reservations = items.filter((item) => item.kind === 'lyrwait')
      .map((item) => ({ name: item.name, ownerEmail: item.ownerEmail || null, createdAt: item.createdAt }))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return json(200, { names: items.filter((item) => item.kind === 'lyr').map(publicLyr).sort((a, b) => a.name.localeCompare(b.name)), reservations });
  }
  const match = path.match(/^\/admin\/lyr\/([^/]+)$/);
  if (!match) return error(404, 'not_found');
  if (who.role !== 'superadmin') return error(403, 'Only the super admin can manage .lyr names.');
  const name = cleanLyrName(decodeURIComponent(match[1]));
  if (!name) return error(400, 'Use a name like shop.lyr: letters, digits and hyphens.');
  if (method === 'DELETE') {
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: lyrKey(name) }));
    return json(200, { deleted: name });
  }
  if (method !== 'PUT') return error(404, 'not_found');
  if (isReservedLyr(name)) return error(400, `${name} is reserved.`);
  const body = parseJson(event);
  if (!body) return error(400, 'Invalid JSON body.');
  const records = body.records ?? [];
  const refused = lyrRecordsError(records, name, recordError);
  if (refused) return error(...refused);
  const [sets, problem] = normalizeLyrRecords(records, name);
  if (problem) return error(400, problem);
  if ('owner' in body && body.owner !== null && (typeof body.owner !== 'string' || body.owner.length > 254)) return error(400, 'Owner must be an email address.');
  if ('note' in body && body.note !== null && (typeof body.note !== 'string' || body.note.length > 300)) return error(400, 'Notes are at most 300 characters.');
  const existing = await getItem(lyrKey(name));
  const item = {
    ...(existing || {}), // keeps the holder (ownerId) and certificate of a name its holder switched on
    ...lyrKey(name), kind: 'lyr', name, records: sets,
    owner: 'owner' in body ? body.owner?.trim() || null : existing?.owner || null,
    note: 'note' in body ? body.note?.trim() || null : existing?.note || null,
    createdAt: existing?.createdAt || now(), updatedAt: now(), updatedBy: who.userId,
  };
  await ddb.send(new PutCommand({ TableName: TABLE, Item: item }));
  return json(200, { name: publicLyr(item) });
}

// ---------------------------------------------------------------- admin

async function adminRoutes(event, method, path, who) {
  if (!isStaff(who.role)) return error(403, 'Admins only.');
  if (path === '/admin/lyr' || path.startsWith('/admin/lyr/')) return lyrAdminRoutes(event, method, path, who);
  const isSuper = who.role === 'superadmin';

  if (path === '/admin/domains' && method === 'GET') {
    const items = await collect(ScanCommand, { FilterExpression: '#k IN (:d, :o)', ExpressionAttributeNames: { '#k': 'kind' }, ExpressionAttributeValues: { ':d': 'domain', ':o': 'order' } });
    const [config, prices] = await Promise.all([getPricing(), wholesale()]);
    const domains = items.filter((item) => item.kind === 'domain' && !staleHold(item))
      .map((item) => ({ ...publicDomain(item, config, prices), ownerEmail: item.ownerEmail || null }))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const orders = items.filter((item) => item.kind === 'order' && item.status !== 'open' && item.status !== 'expired')
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const kept = orders.filter((order) => ['processing', 'fulfilled', 'paid'].includes(order.status));
    const revenue = kept.reduce((total, order) => total + order.amountCents, 0);
    const cost = kept.reduce((total, order) => total + (order.costCents || 0), 0);
    const fees = kept.reduce((total, order) => total + stripeFeeCents(order.amountCents), 0);
    return json(200, {
      domains,
      orders: orders.slice(0, 100).map((order) => ({ ...publicOrder(order), cost: order.costCents ?? null })),
      totals: { revenue, cost, fees, profit: revenue - cost - fees, orders: kept.length },
    });
  }

  if (path === '/admin/registrar') return registrarAdmin(event, method, isSuper);

  if (path === '/admin/domain-pricing') {
    if (method === 'PUT') {
      if (!isSuper) return error(403, 'Only the super admin can change domain prices.');
      const body = parseJson(event);
      const refused = pricingError(body);
      if (refused) return error(...refused);
      const current = await getPricing();
      const allowed = ['percent', 'flatCents', 'dnsCentsPerYear', 'round99', 'tlds', 'overrides', 'subdomainCents', 'subdomainFreePlans'];
      const config = pricingConfig({ ...current, ...Object.fromEntries(allowed.filter((key) => key in body).map((key) => [key, body[key]])) });
      await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...PRICING_KEY, config, updatedAt: now(), updatedBy: who.userId } }));
      pricingCache = { value: config, at: Date.now() };
    } else if (method !== 'GET') return error(404, 'not_found');
    const [config, prices, stripeConfig] = await Promise.all([getPricing(), wholesale(), getStripe()]);
    const tlds = config.tlds.map((tld) => {
      const q = quote(prices, tld, config);
      return { tld, sold: sellable(prices, config, tld), wholesale: prices[tld] ? { ...prices[tld], byRegistrar: undefined } : null, registrar: prices[tld]?.registrar || null, backup: prices[tld]?.backup || null, ...q, fee: Number.isFinite(q.register) ? stripeFeeCents(q.register) : null };
    });
    return json(200, {
      config,
      tlds,
      available: Object.keys(prices).sort(),
      subdomains: { enabled: subdomainsOn(), zone: SUB_ZONE || null },
      stripe: {
        connected: Boolean(stripeConfig.secretKey),
        mode: stripeConfig.secretKey ? stripeMode(stripeConfig.secretKey) : null,
        connectedAt: stripeConfig.connectedAt || null,
        account: stripeConfig.account || null,
      },
    });
  }

  if (path === '/admin/stripe') {
    if (!isSuper) return error(403, 'Only the super admin can connect payments.');
    const current = await getStripe();
    if (method === 'DELETE') {
      if (current.webhookId) await stripe('DELETE', `/webhook_endpoints/${current.webhookId}`).catch((err) => console.error('webhook delete failed', err.message));
      await saveStripe({});
      return json(200, { connected: false });
    }
    if (method !== 'PUT') return error(404, 'not_found');
    const body = parseJson(event);
    const secretKey = String(body?.secretKey || '').trim();
    if (!/^(sk|rk)_(test|live)_[A-Za-z0-9]{10,}$/.test(secretKey)) return error(400, 'Paste a Stripe secret key that starts with sk_live_ or sk_test_.');
    let account;
    try {
      account = await stripe('GET', '/account', null, { secretKey });
    } catch (err) {
      return error(400, `Stripe didn’t accept that key: ${err.message}`);
    }
    if (current.webhookId && current.secretKey) {
      await stripe('DELETE', `/webhook_endpoints/${current.webhookId}`, null, { secretKey: current.secretKey }).catch(() => {});
    }
    const endpoint = await stripe('POST', '/webhook_endpoints', {
      url: `https://${event.requestContext.domainName}/public/stripe/webhook`,
      enabled_events: STRIPE_EVENTS,
      description: 'Lyrcloud Domains',
    }, { secretKey });
    const value = {
      secretKey, webhookSecret: endpoint.secret, webhookId: endpoint.id, connectedAt: now(),
      account: account.settings?.dashboard?.display_name || account.business_profile?.name || account.email || account.id,
    };
    await saveStripe(value);
    return json(200, { connected: true, mode: stripeMode(secretKey), account: value.account, connectedAt: value.connectedAt });
  }

  return error(404, 'not_found');
}

// ---------------------------------------------------------------- entry

// For tests: forget cached settings, prices and Stripe credentials.
export function resetCaches() {
  pricingCache = { value: null, at: 0 };
  pricesCache = { value: null, at: 0 };
  stripeCache = { value: null, at: 0 };
  lyrpayCache = { value: null, at: 0 };
  dnaCache = { value: null, at: 0 };
  lyrCaCache = { value: null, at: 0 };
  opensrsCache = { value: null, at: 0 };
  opensrsPricesCache = { value: null, at: 0 };
  routingCache = { value: null, at: 0 };
}

export const handler = async (event) => {
  if (event.task === 'weekly-report') return reports.run({ only: event.only || null });
  if (event.source === 'aws.events' || event['detail-type'] === 'Scheduled Event') return tick();
  if (event.Records?.[0]?.eventSource === 'aws:ses') {
    const forDmarc = (event.Records[0].ses?.receipt?.recipients || []).some((r) => String(r).toLowerCase() === DMARC_ADDRESS);
    if (forDmarc) return dmarcService ? dmarcService.inbound(event) : { stored: 0 };
    return mailService.inbound(event);
  }

  const method = event.requestContext?.http?.method;
  const path = event.requestContext?.http?.path || '';
  try {
    if (path === '/public/stripe/webhook' && method === 'POST') return await stripeWebhook(event);
    if (path === '/public/lyrpay/callback' && method === 'POST') return await lyrpayCallback(event);
    if (path === '/public/domains/search' && method === 'GET') return await search(event);
    if (path === '/public/domains/prices' && method === 'GET') return await priceList();
    if (path === '/dns-query' && (method === 'GET' || method === 'POST')) return await dnsQuery(event, method);
    if (path === '/public/lyr/lookup' && method === 'GET') return await lyrLookup(event);
    if (path === '/public/lyr/available' && method === 'GET') return await lyrAvailable(event);
    if (path === '/public/mail/verify' && method === 'GET') return await confirmMailDestination(event);
    if (path === '/public/email-check' && method === 'GET') return await emailCheck(event);
    if (path === '/public/reports/unsubscribe' && (method === 'GET' || method === 'POST')) return await reports.unsubscribe(event.queryStringParameters || {});

    const who = await caller(event);
    if (!who) return error(401, 'unauthorized');
    if (who.profile.disabled === true && who.role !== 'superadmin') return error(403, 'This account has been disabled.');
    if (path === '/domains/audit' && method === 'GET') return json(200, await audit.list(who.userId, { before: event.queryStringParameters?.before, limit: event.queryStringParameters?.limit }));
    if (path.startsWith('/admin/')) return await audit.audited(who, event, () => adminRoutes(event, method, path, who));
    if (path === '/domains/plan' || path.startsWith('/domains/plan/')) return await audit.audited(who, event, () => planRoutes(event, method, path, who));
    if (path === '/domains' || path.startsWith('/domains/')) return await audit.audited(who, event, () => domainRoutes(event, method, path, who));
    return error(404, 'not_found');
  } catch (err) {
    console.error('Domains API failed', err);
    if (err instanceof StripeError) return error(502, `Stripe said: ${err.message}`);
    if (err instanceof DnaError) {
      if (err.status === 429) return error(429, 'The registrar is busy. Try again in a moment.');
      if (err.status === 503 || err.code === 'Lyrcloud:RegistrarAuth') return error(503, 'Domain sales are paused for a moment. Please try again soon.');
      if (err.status === 400 || err.status === 422) return error(400, err.message);
      return error(502, 'The registrar didn’t answer. Please try again.');
    }
    if (err.name === 'TimeoutError') return error(504, 'The registrar took too long to answer. Please try again.');
    return error(500, 'Something went wrong. Please try again.');
  }
};
