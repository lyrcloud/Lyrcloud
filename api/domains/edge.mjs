// Security and redirect rules for a site on the Lyrcloud CDN, the way Cloudflare offers them per zone:
//   firewall   Lyr Shield at the edge (infra/cloudfront/shield.js): SQL injection, XSS, path traversal,
//              Log4Shell, sensitive-file probes, scanners, and bad IPs from public feeds (api/shield/feeds.mjs).
//              If the optional AWS WAF web ACL exists (FIREWALL=on in deploy-sites.sh), the tenant uses it too;
//   countries  block or allow listed countries (the tenant's geo restriction);
//   ips        block addresses, or allow only some (CIDR, IPv4 and IPv6);
//   bots       refuse automation tools (curl, scripts, headless browsers);
//   headers    HSTS, nosniff, frame and referrer policies;
//   canonical  one host: send www to the apex or the apex to www;
//   redirects  path redirects, exact or with a trailing * that keeps the rest of the path.
// firewall, ips, bots, headers, canonical and redirects run in CloudFront Functions (infra/cloudfront/site-edge.js and
// site-headers.js) that read the rules from a KeyValueStore keyed by host name, written here.
import { DeleteKeyCommand, DescribeKeyValueStoreCommand, GetKeyCommand, PutKeyCommand } from '@aws-sdk/client-cloudfront-keyvaluestore';

export const DEFAULT_PROTECT = {
  firewall: 'off', countries: { mode: 'off', list: [] }, ips: { block: [], allow: [] }, bots: 'off', headers: false, canonical: 'off', redirects: [],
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

// The KeyValueStore value for a host, or null when the edge has nothing to do there.
export function edgeEntry(protect, domain, ignoreEmpty = false) {
  const entry = { d: domain };
  if (protect.ips.allow.length) entry.ia = protect.ips.allow;
  if (protect.ips.block.length) entry.ib = protect.ips.block;
  if (protect.bots === 'block') entry.b = 1;
  if (protect.firewall === 'on') entry.f = 1;
  if (protect.headers) entry.h = 1;
  if (protect.canonical !== 'off') entry.c = protect.canonical;
  if (protect.redirects.length) entry.r = 1;
  return Object.keys(entry).length > 1 || ignoreEmpty ? JSON.stringify(entry) : null;
}

export const redirectEntry = (protect) => (protect.redirects.length
  ? JSON.stringify(protect.redirects.map((rule) => [rule.from, rule.to, rule.status, rule.from.endsWith('*') ? 1 : 0]))
  : null);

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
export async function writeEdge(kvs, kvsArn, hosts, protect, domain) {
  if (!kvsArn) return;
  const main = edgeEntry(protect, domain);
  const redirects = redirectEntry(protect);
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
  }
}
