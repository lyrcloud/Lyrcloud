// Lyrcloud Links: short links and branded redirects. The rules: plans, slugs, targets, domains and click logs.
//
// Every link is an empty S3 object with a website redirect (x-amz-website-redirect-location) in the links bucket:
//   s/<slug>              on the shared short domain (go.lyrcloud.com, or the links CDN's own name)
//   d/<domain>/<slug>     on a customer's own domain (a CloudFront tenant with its own certificate)
// The links CDN reads the bucket's website endpoint. Its edge function (links-edge.js) maps the host to the folder
// on the way in, and on the way out turns S3's 301 into a 302 browsers don't cache and passes the visitor's query
// string on. No Lambda runs per click: clicks are counted from the CDN's access logs every 15 minutes.
import { randomBytes } from 'node:crypto';
import { blockedHost } from './browser.mjs';

export const LINK_LIMITS = {
  launch: { links: 1_000, domains: 1, clicks: 100_000 },
  scale: { links: 50_000, domains: 10, clicks: 5_000_000 },
  enterprise: { links: 1_000_000, domains: 100, clicks: 50_000_000 },
};
export const linkLimitsFor = (plan) => LINK_LIMITS[plan] || LINK_LIMITS.launch;
export const CENTS_PER_MILLION = 100; // $1 per million clicks past the plan
export const overageCents = (clicks, included) => Math.max(0, Math.ceil(((clicks - included) * CENTS_PER_MILLION) / 1_000_000 - 1e-9));

export const SHARED_ALIAS = 'go.lyrcloud.com';
export const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const RANDOM_SLUG_LENGTH = 6;
export const LINK_ID_RE = /^lk_[A-Za-z0-9_-]{10}$/;
export const STATS_DAYS = 90;
// Other shorteners: a link to one hides where it really goes, the usual trick in phishing.
export const BLOCKED_TARGET_HOSTS = ['bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'is.gd', 'ow.ly', 'buff.ly', 'cutt.ly', 'rebrand.ly', 'shorturl.at', 'rb.gy', 'tiny.cc', 'v.gd', 'bl.ink', 'short.io'];

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export function randomSlug(length = RANDOM_SLUG_LENGTH) {
  const bytes = randomBytes(length * 2);
  let out = '';
  for (let i = 0; out.length < length; i += 1) if (bytes[i] < 248) out += BASE62[bytes[i] % 62]; // 248 = 4 × 62: no bias
  return out;
}
export const newLinkId = () => `lk_${randomBytes(8).toString('base64url').slice(0, 10)}`;

// Which folder a host's links live in: the shared domain's, or a customer domain's own.
export const isSharedHost = (host) => host === SHARED_ALIAS || host.endsWith('.cloudfront.net');
export const nsOf = (host) => (isSharedHost(String(host || '').toLowerCase()) ? '@' : String(host).toLowerCase());
export const objectKey = (ns, slug) => (ns === '@' ? `s/${slug}` : `d/${ns}/${slug}`);
export const rootKey = (ns) => (ns === '@' ? 's/index.html' : `d/${ns}/index.html`);

// Rows (data table).
export const linksPk = (owner) => `lko#${owner}`; // sk <id>: { ns, slug, target, title, clicks, createdAt }
export const slugKey = (ns, slug) => ({ pk: `lk#${ns}`, sk: slug }); // { owner, id }
export const dailyKey = (id, day) => ({ pk: `lkd#${id}`, sk: day }); // { clicks, "c:US", "r:twitter.com", "d:mobile" }
export const domainsPk = (owner) => `lkdom#${owner}`; // sk <domain>
export const domainKey = (domain) => ({ pk: `lkdomain#${domain}`, sk: 'd' }); // { owner }
export const usageKey = (owner, month) => ({ pk: `lkusage#${owner}`, sk: month });

export class LinkInputError extends Error {}
const bad = (message) => {
  throw new LinkInputError(message);
};

export function targetError(raw, ownDomains = []) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return 'target must be a full address, such as https://example.com/page.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'target must start with https:// or http://.';
  if (String(raw).length > 2000) return 'target must be at most 2,000 characters.';
  if (url.username || url.password) return 'target can’t include a user name or password.';
  const host = url.hostname.toLowerCase();
  if (blockedHost(host)) return 'target must be a public address.';
  if (isSharedHost(host) || ownDomains.includes(host)) return 'A link can’t point at another short link.';
  if (BLOCKED_TARGET_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return 'Link to the final page, not to another link shortener.';
  return null;
}

export function cleanLink(body = {}, existing = null) {
  const out = existing ? { ...existing } : {};
  if (body.target !== undefined || !existing) {
    const problem = targetError(body.target, body.ownDomains);
    if (problem) bad(problem);
    out.target = new URL(String(body.target)).href;
  }
  if (!existing && body.slug !== undefined && body.slug !== null && body.slug !== '') {
    if (!SLUG_RE.test(String(body.slug))) bad('slug must be 1 to 64 letters, numbers, dashes or underscores, starting with a letter or number.');
    out.slug = String(body.slug);
  }
  if (body.title !== undefined) {
    const title = body.title === null ? '' : String(body.title).trim();
    if (title.length > 100) bad('title must be at most 100 characters.');
    out.title = title || null;
  }
  return out;
}

// A customer's own short domain, such as go.brand.com. Subdomains work with any DNS (one CNAME).
export function domainError(raw) {
  const domain = String(raw || '').toLowerCase().replace(/\.$/, '');
  if (domain.length > 200 || !/^(?=.{4,200}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) return 'Use a domain name such as go.example.com.';
  if (domain === 'lyrcloud.com' || domain.endsWith('.lyrcloud.com') || domain.endsWith('.cloudfront.net') || domain.endsWith('.amazonaws.com') || domain.endsWith('.lyr')) return 'Use a domain you own.';
  return null;
}

// ---- click logs (CloudFront standard logs v2, JSON lines) -> per-link counts

export function deviceOf(userAgent = '') {
  let ua = String(userAgent || '').replace(/\+/g, ' ');
  try {
    ua = decodeURIComponent(ua);
  } catch {
    // keep it as it came
  }
  ua = ua.toLowerCase();
  if (!ua || ua === '-' || /bot|crawl|spider|slurp|preview|facebookexternalhit|curl|wget|python|go-http|httpclient|headless/.test(ua)) return 'bot';
  if (/ipad|tablet/.test(ua)) return 'tablet';
  if (/mobi|iphone|android/.test(ua)) return 'mobile';
  return 'desktop';
}
export function referrerOf(referer = '') {
  if (!referer || referer === '-') return 'direct';
  try {
    return new URL(decodeURIComponent(referer)).hostname.replace(/^www\./, '').slice(0, 60) || 'direct';
  } catch {
    return 'direct';
  }
}

// One log record -> { ns, slug, day, country, device, referrer } for a redirect, or null.
export function clickOf(record) {
  const status = Number(record['sc-status']);
  if (status !== 301 && status !== 302) return null;
  if (record['cs-method'] && record['cs-method'] !== 'GET') return null; // HEAD comes from link checkers
  const host = String(record['x-host-header'] || record['cs(Host)'] || '').toLowerCase();
  let path = String(record['cs-uri-stem'] || '');
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  // The stem may be what the viewer asked for (/abc) or what the edge function made of it (/s/abc, /d/<host>/abc).
  const ns = nsOf(host);
  path = path.replace(/^\/(s|d\/[^/]+)\//, '/');
  const slug = path.slice(1);
  if (!SLUG_RE.test(slug)) return null;
  const country = /^[A-Z]{2}$/.test(record['c-country'] || '') ? record['c-country'] : 'ZZ';
  return { ns, slug, day: String(record.date || record.timestamp || '').slice(0, 10), country, device: deviceOf(record['cs(User-Agent)']), referrer: referrerOf(record['cs(Referer)']) };
}

// Many records -> Map "<ns>|<slug>" -> { ns, slug, clicks, days: Map(day -> { clicks, counts: { "c:US": n, ... } }) }
export function tally(records) {
  const out = new Map();
  for (const record of records) {
    const click = clickOf(record);
    if (!click || !click.day) continue;
    const key = `${click.ns}|${click.slug}`;
    const link = out.get(key) || { ns: click.ns, slug: click.slug, clicks: 0, days: new Map() };
    link.clicks += 1;
    const day = link.days.get(click.day) || { clicks: 0, counts: {} };
    day.clicks += 1;
    for (const name of [`c:${click.country}`, `d:${click.device}`, `r:${click.referrer}`]) day.counts[name] = (day.counts[name] || 0) + 1;
    link.days.set(click.day, day);
    out.set(key, link);
  }
  return out;
}

// Daily rows -> { clicks, byDay, countries, devices, referrers } (top lists sorted, largest first)
export function summarize(rows, days = 30) {
  const byDay = new Map();
  const totals = { c: {}, d: {}, r: {} };
  for (const row of rows) {
    byDay.set(row.sk, row.clicks || 0);
    for (const [name, n] of Object.entries(row)) {
      const m = /^([cdr]):(.+)$/.exec(name);
      if (m) totals[m[1]][m[2]] = (totals[m[1]][m[2]] || 0) + n;
    }
  }
  const series = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const day = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10);
    series.push({ day, clicks: byDay.get(day) || 0 });
  }
  const top = (o, n = 10) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, clicks]) => ({ name, clicks }));
  return { clicks: series.reduce((n, d) => n + d.clicks, 0), byDay: series, countries: top(totals.c), devices: top(totals.d, 4), referrers: top(totals.r) };
}
