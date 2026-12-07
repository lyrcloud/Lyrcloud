// Security and redirect rules for a site on the Lyrcloud CDN, the way Cloudflare offers them per zone:
//   firewall   Lyr Shield at the edge (infra/cloudfront/shield.js): SQL injection, XSS, path traversal,
//              Log4Shell, sensitive-file probes, scanners, and bad IPs from public feeds (api/shield/feeds.mjs).
//              If the optional AWS WAF web ACL exists (FIREWALL=on in deploy-sites.sh), the tenant uses it too;
//   countries  block or allow listed countries (the tenant's geo restriction);
//   ips        block addresses, or allow only some (CIDR, IPv4 and IPv6);
//   bots       refuse automation tools (curl, scripts, headless browsers);
//   headers    HSTS, nosniff, frame and referrer policies;
//   canonical  one host: send www to the apex or the apex to www;
//   redirects  path redirects, exact or with a trailing * that keeps the rest of the path;
//   attack     Under Attack mode: every visitor's browser solves a short puzzle at the edge before the site loads
//              (a day-long signed cookie after that). The signing key is the store's "__uam" entry (ensureAttackKey).
// Routing (cleanRouting, the "<host>#o" entry): send chosen paths to another origin, such as an API, and serve a
// single-page app's index.html for page paths. A private S3 bucket can be the main origin of a cloud app site: the
// edge selects the distribution's signed "bucket" origin and adds the site's secret Referer, which the bucket
// policy requires.
// firewall, ips, bots, headers, canonical and redirects run in CloudFront Functions (infra/cloudfront/site-edge.js and
// site-headers.js) that read the rules from a KeyValueStore keyed by host name, written here.
import { randomBytes } from 'node:crypto';
import { DeleteKeyCommand, DescribeKeyValueStoreCommand, GetKeyCommand, PutKeyCommand } from '@aws-sdk/client-cloudfront-keyvaluestore';

export const DEFAULT_PROTECT = {
  firewall: 'off', countries: { mode: 'off', list: [] }, ips: { block: [], allow: [] }, bots: 'off', headers: false, canonical: 'off', redirects: [], attack: 'off',
};
const MAX_KVS_VALUE = 1000; // CloudFront allows 1 KB per value
const COUNTRY_RE = /^[A-Z]{2}$/;
const IPV4_CIDR = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}(\/(3[0-2]|[12]?\d))?$/;
const IPV6_CIDR = /^[0-9a-f:]{2,39}(\/(12[0-8]|1[01]\d|[1-9]?\d))?$/i;

export class EdgeError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

const isCidr = (value) => IPV4_CIDR.test(value) || (IPV6_CIDR.test(value) && value.includes(':') && (value.match(/::/g) || []).length <= 1);

// Validates a full settings object and returns it cleaned, or throws EdgeError.
export function cleanProtect(body, domain) {
  if (!body || typeof body !== 'object') throw new EdgeError('Send the security settings as JSON.');
  const out = { ...DEFAULT_PROTECT, countries: { ...DEFAULT_PROTECT.countries }, ips: { block: [], allow: [] }, redirects: [] };
  if (body.firewall !== undefined) {
    if (!['on', 'off'].includes(body.firewall)) throw new EdgeError('Firewall must be "on" or "off".');
    out.firewall = body.firewall;
  }
  if (body.countries !== undefined) {
    const { mode = 'off', list = [] } = body.countries || {};
    if (!['off', 'block', 'allow'].includes(mode)) throw new EdgeError('Country rules are "off", "block" or "allow".');
    const codes = [...new Set((Array.isArray(list) ? list : []).map((code) => String(code).trim().toUpperCase()).filter(Boolean))];
    if (!codes.every((code) => COUNTRY_RE.test(code))) throw new EdgeError('Use two-letter country codes, like US, GB or BD.');
    if (mode !== 'off' && !codes.length) throw new EdgeError('List at least one country.');
    if (codes.length > 100) throw new EdgeError('List up to 100 countries.');
    out.countries = { mode, list: mode === 'off' ? [] : codes };
  }
  if (body.ips !== undefined) {
    for (const kind of ['block', 'allow']) {
      const list = [...new Set((Array.isArray(body.ips?.[kind]) ? body.ips[kind] : []).map((v) => String(v).trim().toLowerCase()).filter(Boolean))];
      const bad = list.find((value) => !isCidr(value));
      if (bad) throw new EdgeError(`${bad} isn’t an IP address or range. Use forms like 203.0.113.7, 198.51.100.0/24 or 2001:db8::/32.`);
      out.ips[kind] = list;
    }
  }
  if (body.bots !== undefined) {
    if (!['off', 'block'].includes(body.bots)) throw new EdgeError('Bot checks are "off" or "block".');
    out.bots = body.bots;
  }
  if (body.headers !== undefined) out.headers = body.headers === true;
  if (body.attack !== undefined) {
    if (!['on', 'off'].includes(body.attack)) throw new EdgeError('Under Attack mode is "on" or "off".');
    out.attack = body.attack;
  }
  if (body.canonical !== undefined) {
    if (!['off', 'www', 'apex'].includes(body.canonical)) throw new EdgeError('The main host is "off", "www" or "apex".');
    out.canonical = body.canonical;
  }
  if (body.redirects !== undefined) {
    if (!Array.isArray(body.redirects) || body.redirects.length > 25) throw new EdgeError('Add up to 25 redirects.');
    out.redirects = body.redirects.map((rule, index) => {
      const from = String(rule?.from || '').trim();
      const to = String(rule?.to || '').trim();
      const status = Number(rule?.status ?? 301);
      const where = `Redirect ${index + 1}`;
      if (!/^\/[^\s?#]{0,300}$/.test(from)) throw new EdgeError(`${where}: the path must start with /, like /old-page or /blog/*.`);
      if (from.includes('*') && (!from.endsWith('*') || from.indexOf('*') !== from.length - 1)) throw new EdgeError(`${where}: * may only end the path, like /blog/*.`);
      let url;
      try {
        url = new URL(to.startsWith('/') ? `https://${domain}${to}` : to);
      } catch {
        throw new EdgeError(`${where}: the target must be a path or a full https:// address.`);
      }
      if (!['http:', 'https:'].includes(url.protocol) || to.length > 500) throw new EdgeError(`${where}: the target must be a path or a full https:// address.`);
      if (![301, 302, 307, 308].includes(status)) throw new EdgeError(`${where}: use status 301, 302, 307 or 308.`);
      const target = to.startsWith('/') ? `https://${domain}${to}` : to;
      if (target.replace(/\*$/, '') === `https://${domain}${from.replace(/\*$/, '')}`) throw new EdgeError(`${where} would send visitors back to the same page.`);
      return { from, to: target, status };
    });
  }
  // Keep the edge entries inside CloudFront's 1 KB per value.
  for (const [label, value] of [['IP lists', edgeEntry(out, domain, true)], ['Redirects', redirectEntry(out)]]) {
    if (value && value.length > MAX_KVS_VALUE) throw new EdgeError(`${label} are too long for one site. Use ranges (CIDR) or fewer rules.`);
  }
  return out;
}

// ---- routing

export const MAX_ROUTES = 40;
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
export const isS3Host = (host) => /\.s3[.-]([a-z0-9-]+\.)?amazonaws\.com$/.test(String(host || ''));
export const newEdgeSecret = () => `lyr-${randomBytes(18).toString('base64url')}`;
const hostOf = (value) => String(value || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:?#].*$/, '').replace(/\.$/, '');

// Validates { routes: [{ path, origin }], spa } and returns it cleaned, or throws EdgeError.
export function cleanRouting(body, domain) {
  if (!body || typeof body !== 'object') throw new EdgeError('Send the routing as JSON.');
  const routes = body.routes === undefined ? [] : body.routes;
  if (!Array.isArray(routes) || routes.length > MAX_ROUTES) throw new EdgeError(`Add up to ${MAX_ROUTES} path routes.`);
  const seen = new Set();
  const out = routes.map((rule, index) => {
    const where = `Route ${index + 1}`;
    const path = String(rule?.path || '').trim();
    if (!/^\/[^\s?#*]{0,200}\*?$/.test(path)) throw new EdgeError(`${where}: the path must start with /, like /api/* or /login. * may only end it.`);
    const origin = hostOf(rule?.origin);
    if (!HOST_RE.test(origin) || origin.length > 128) throw new EdgeError(`${where}: the origin must be a host name, like api.example.net or my-api.execute-api.us-east-1.amazonaws.com.`);
    if ([domain, `www.${domain}`].includes(origin)) throw new EdgeError(`${where}: the origin can’t be ${origin} itself, because that points back at the CDN.`);
    if (isS3Host(origin)) throw new EdgeError(`${where}: a private S3 bucket can only be the site’s main origin. Choose “Cloud app” with the bucket’s address.`);
    if (seen.has(path)) throw new EdgeError(`${where}: ${path} is listed twice.`);
    seen.add(path);
    return { path, origin };
  });
  const cleaned = { routes: out, spa: body.spa === true };
  const entry = routingEntry({ ...cleaned, secret: 'lyr-xxxxxxxxxxxxxxxxxxxxxxxx' }, null);
  if (entry && entry.length > MAX_KVS_VALUE) throw new EdgeError('Too many routes for one site. Use fewer, wider paths like /api/*.');
  return cleaned;
}

// The "<host>#o" value: the origins once each and the paths pointing at them, or null when there's nothing.
export function routingEntry(routing, mainOrigin) {
  const routes = routing?.routes || [];
  const s3 = isS3Host(mainOrigin);
  if (!routes.length && !s3) return null;
  const origins = [...new Set(routes.map((r) => r.origin))];
  const entry = { O: origins, o: routes.map((r) => [r.path, origins.indexOf(r.origin)]) };
  if (s3 && routing?.secret) entry.k = routing.secret;
  return JSON.stringify(entry);
}

// The KeyValueStore value for a host, or null when the edge has nothing to do there.
export function edgeEntry(protect, domain, ignoreEmpty = false, routing = null, mainOrigin = null) {
  const entry = { d: domain };
  if (routing?.routes?.length) entry.o = 1;
  if (routing?.spa) entry.s = 1;
  if (isS3Host(mainOrigin)) entry.m = mainOrigin;
  if (protect.ips.allow.length) entry.ia = protect.ips.allow;
  if (protect.ips.block.length) entry.ib = protect.ips.block;
  if (protect.bots === 'block') entry.b = 1;
  if (protect.firewall === 'on') entry.f = 1;
  if (protect.headers) entry.h = 1;
  if (protect.attack === 'on') entry.u = 1;
  if (protect.canonical !== 'off') entry.c = protect.canonical;
  if (protect.redirects.length) entry.r = 1;
  return Object.keys(entry).length > 1 || ignoreEmpty ? JSON.stringify(entry) : null;
}

export const redirectEntry = (protect) => (protect.redirects.length
  ? JSON.stringify(protect.redirects.map((rule) => [rule.from, rule.to, rule.status, rule.from.endsWith('*') ? 1 : 0]))
  : null);

// Under Attack mode's signing key, made the first time a site turns it on. Rotating it (deleting the entry and
// turning the mode on again) sends every visitor through the puzzle again.
export async function ensureAttackKey(kvs, kvsArn) {
  try {
    await kvs.send(new GetKeyCommand({ KvsARN: kvsArn, Key: '__uam' }));
    return false;
  } catch (err) {
    if (err.name !== 'ResourceNotFoundException') throw err;
  }
  const { ETag } = await kvs.send(new DescribeKeyValueStoreCommand({ KvsARN: kvsArn }));
  await kvs.send(new PutKeyCommand({ KvsARN: kvsArn, Key: '__uam', Value: randomBytes(32).toString('hex'), IfMatch: ETag }));
  return true;
}

// The tenant's customizations for these settings, around its certificate.
export function tenantCustomizations(protect, certificateArn, firewallArn) {
  const out = { Certificate: { Arn: certificateArn } };
  if (protect?.firewall === 'on' && firewallArn) out.WebAcl = { Action: 'override', Arn: firewallArn };
  if (protect?.countries?.mode && protect.countries.mode !== 'off') {
    out.GeoRestrictions = { RestrictionType: protect.countries.mode === 'block' ? 'blacklist' : 'whitelist', Locations: protect.countries.list };
  }
  return out;
}

// Writes (or removes) the edge entries for each host. The KeyValueStore takes one change per ETag, so
// each write reads the current ETag first.
export async function writeEdge(kvs, kvsArn, hosts, protect, domain, routing = null, mainOrigin = null) {
  if (!kvsArn) return;
  const main = edgeEntry(protect, domain, false, routing, mainOrigin);
  const redirects = redirectEntry(protect);
  const paths = routingEntry(routing, mainOrigin);
  const put = async (key, value) => {
    const { ETag } = await kvs.send(new DescribeKeyValueStoreCommand({ KvsARN: kvsArn }));
    if (value === null) {
      try {
        await kvs.send(new GetKeyCommand({ KvsARN: kvsArn, Key: key }));
      } catch (err) {
        if (err.name === 'ResourceNotFoundException') return; // nothing to remove
        throw err;
      }
      await kvs.send(new DeleteKeyCommand({ KvsARN: kvsArn, Key: key, IfMatch: ETag }));
    } else {
      await kvs.send(new PutKeyCommand({ KvsARN: kvsArn, Key: key, Value: value, IfMatch: ETag }));
    }
  };
  for (const host of hosts) {
    await put(host, main);
    await put(`${host}#r`, redirects);
    await put(`${host}#o`, paths);
  }
}
