// Lyrcloud Browser Rendering: screenshots, PDFs, page HTML and scraped text from a headless Chrome
// (browser-handler.mjs, its own Lambda). The rules: plans, what a request may ask for, billing.
// browser-service.mjs meters and calls it for the API (/browser routes) and env.BROWSER.
import { privateAddress } from './images.mjs';

// Browser time included each month, in seconds; past that, from credit.
export const BROWSER_LIMITS = {
  launch: { seconds: 3_600, concurrent: 1 },
  scale: { seconds: 72_000, concurrent: 2 },
  enterprise: { seconds: 720_000, concurrent: 2 },
};
export const browserLimitsFor = (plan) => BROWSER_LIMITS[plan] || BROWSER_LIMITS.launch;
export const CENTS_PER_HOUR = 30; // $0.30 per browser hour past the plan
export const overageCents = (billedMs, includedSeconds) => Math.max(0, Math.ceil(((billedMs / 1000 - includedSeconds) * CENTS_PER_HOUR) / 3600 - 1e-9));
// Each render is billed in whole seconds, at least one.
export const billedMsOf = (ms) => Math.max(1, Math.ceil(Math.max(0, ms) / 1000)) * 1000;

export const KINDS = ['screenshot', 'pdf', 'content', 'scrape'];
export const MAX_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024; // Lambda responses stop at 6 MB, base64 adds a third
export const MAX_TIMEOUT_MS = 20_000;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const GLOBAL_CAP = 3; // renders at once across Lyrcloud (the account's Lambda concurrency is small)

const WAIT_UNTIL = new Set(['load', 'domcontentloaded', 'networkidle0', 'networkidle2']);
const PAPER = new Set(['A3', 'A4', 'A5', 'Letter', 'Legal', 'Tabloid']);
const IMAGE_TYPES = new Set(['png', 'jpeg', 'webp']);
const MARGIN_RE = /^\d{1,3}(\.\d{1,2})?(px|in|cm|mm)?$/;

export class BrowserInputError extends Error {}
const bad = (message) => {
  throw new BrowserInputError(message);
};
const int = (value, name, min, max) => {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) bad(`${name} must be a whole number from ${min} to ${max}.`);
  return n;
};
const bool = (value, name) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') bad(`${name} must be true or false.`);
  return value;
};
const text = (value, name, max) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value || value.length > max) bad(`${name} must be text of at most ${max} characters.`);
  return value;
};

// A page address Lyrcloud will open: http(s) only, never an address inside a network.
export function urlError(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return 'url must be a full address, such as https://example.com.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'url must start with https:// or http://.';
  if (String(raw).length > 2048) return 'url must be at most 2,048 characters.';
  if (url.username || url.password) return 'Put sign-in details in headers, not in the url.';
  if (blockedHost(url.hostname)) return 'That address isn’t reachable from Lyrcloud.';
  return null;
}
// Hosts that are never fetched, by name or literal address (names are also checked after DNS, in the handler).
export function blockedHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) return true;
  if (/^[\d.]+$/.test(host) || host.includes(':')) return privateAddress(host) || /^0*\d+$/.test(host);
  return false;
}

// A request from the API or env.BROWSER -> the options the handler uses, or BrowserInputError.
export function cleanRequest(kind, input = {}) {
  if (!KINDS.includes(kind)) bad(`Unknown render ${kind}. Use ${KINDS.join(', ')}.`);
  if (!input || typeof input !== 'object' || Array.isArray(input)) bad('Send the options as an object, such as { url: "https://example.com" }.');
  const out = {};
  if (input.url !== undefined && input.html !== undefined) bad('Give url or html, not both.');
  if (input.url !== undefined) {
    const problem = urlError(input.url);
    if (problem) bad(problem);
    out.url = new URL(String(input.url)).href;
  } else if (typeof input.html === 'string' && input.html) {
    if (Buffer.byteLength(input.html) > MAX_HTML_BYTES) bad('html must be under 2 MB.');
    out.html = input.html;
  } else bad('Give a url to open, or html to render.');

  if (input.viewport !== undefined) {
    const v = input.viewport;
    if (!v || typeof v !== 'object') bad('viewport must be { width, height, deviceScaleFactor? }.');
    out.viewport = { width: int(v.width, 'viewport.width', 100, 3840) ?? 1280, height: int(v.height, 'viewport.height', 100, 3840) ?? 800, deviceScaleFactor: int(v.deviceScaleFactor, 'viewport.deviceScaleFactor', 1, 3) ?? 1 };
  }
  if (input.waitUntil !== undefined) {
    if (!WAIT_UNTIL.has(input.waitUntil)) bad(`waitUntil must be one of ${[...WAIT_UNTIL].join(', ')}.`);
    out.waitUntil = input.waitUntil;
  }
  out.waitForSelector = text(input.waitForSelector, 'waitForSelector', 300);
  out.timeout = int(input.timeout, 'timeout (ms)', 1000, MAX_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS;
  out.userAgent = text(input.userAgent, 'userAgent', 300);
  out.javaScriptEnabled = bool(input.javaScriptEnabled, 'javaScriptEnabled');
  out.emulateMedia = input.emulateMedia === undefined ? undefined : ['screen', 'print'].includes(input.emulateMedia) ? input.emulateMedia : bad('emulateMedia must be screen or print.');
  if (input.headers !== undefined) {
    if (!input.headers || typeof input.headers !== 'object' || Array.isArray(input.headers)) bad('headers must be an object of header names and values.');
    const entries = Object.entries(input.headers);
    if (entries.length > 20) bad('Send at most 20 headers.');
    for (const [k, v] of entries) if (!/^[A-Za-z0-9-]{1,100}$/.test(k) || typeof v !== 'string' || v.length > 2000 || /[\r\n]/.test(v)) bad(`The header ${k} isn’t allowed.`);
    out.headers = Object.fromEntries(entries);
  }

  if (kind === 'screenshot') {
    const type = input.type ?? 'png';
    if (!IMAGE_TYPES.has(type)) bad('type must be png, jpeg or webp.');
    out.type = type;
    if (input.quality !== undefined && type === 'png') bad('quality is for jpeg and webp.');
    out.quality = int(input.quality, 'quality', 1, 100);
    out.fullPage = bool(input.fullPage, 'fullPage');
    out.selector = text(input.selector, 'selector', 300);
    out.omitBackground = bool(input.omitBackground, 'omitBackground');
    if (out.fullPage && out.selector) bad('Use fullPage or selector, not both.');
  }
  if (kind === 'pdf') {
    const format = input.format ?? 'A4';
    if (!PAPER.has(format)) bad(`format must be one of ${[...PAPER].join(', ')}.`);
    out.format = format;
    out.landscape = bool(input.landscape, 'landscape');
    out.printBackground = bool(input.printBackground, 'printBackground') ?? true;
    if (input.scale !== undefined) {
      const s = Number(input.scale);
      if (!(s >= 0.1 && s <= 2)) bad('scale must be from 0.1 to 2.');
      out.scale = s;
    }
    if (input.margin !== undefined) {
      if (!input.margin || typeof input.margin !== 'object') bad('margin must be { top, right, bottom, left }, such as "1cm".');
      out.margin = {};
      for (const side of ['top', 'right', 'bottom', 'left']) {
        const m = input.margin[side];
        if (m === undefined) continue;
        if (!MARGIN_RE.test(String(m))) bad(`margin.${side} must be like 20px, 1cm or 0.5in.`);
        out.margin[side] = String(m);
      }
    }
    out.pageRanges = input.pageRanges === undefined ? undefined : /^[\d\s,-]{1,50}$/.test(String(input.pageRanges)) ? String(input.pageRanges) : bad('pageRanges must be like 1-3, 5.');
  }
  if (kind === 'scrape') {
    const sel = input.selectors;
    if (!sel || typeof sel !== 'object' || Array.isArray(sel) || !Object.keys(sel).length) bad('selectors must name what to read, such as { "title": "h1", "prices": ".price" }.');
    const entries = Object.entries(sel);
    if (entries.length > 20) bad('Ask for at most 20 selectors.');
    for (const [name, css] of entries) if (!/^[A-Za-z0-9_-]{1,50}$/.test(name) || typeof css !== 'string' || !css || css.length > 300) bad(`The selector ${name} isn’t allowed.`);
    out.selectors = Object.fromEntries(entries);
  }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

export const CONTENT_TYPES = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', pdf: 'application/pdf' };

// Data table keys.
export const usageKey = (owner, month) => ({ pk: `brusage#${owner}`, sk: month });
export const LEASE_PK = 'brlease';
