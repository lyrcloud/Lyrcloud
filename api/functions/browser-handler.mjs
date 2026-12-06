// The Lyrcloud Browser Lambda (lyrcloud-browser): one headless Chrome kept warm between invocations, a fresh
// private browser context for every render. Invoked only by the API and platform functions
// (browser-service.mjs) with { kind, options } already checked; checked again here.
//
// Pages may load anything public but nothing inside a network: every request (redirects included) is checked
// by scheme, name and resolved address, service workers are bypassed, and each page is capped in requests.
import { lookup } from 'node:dns/promises';
import { blockedHost, cleanRequest, CONTENT_TYPES, MAX_OUTPUT_BYTES } from './browser.mjs';
import { privateAddress } from './images.mjs';

const MAX_REQUESTS = 400;
const MAX_MATCHES = 100;

// Address checks, cached for the life of the Lambda instance.
const hostCache = new Map();
export async function hostAllowed(hostname, resolve = lookup) {
  if (blockedHost(hostname)) return false;
  if (/^[\d.]+$/.test(hostname) || hostname.includes(':')) return true; // a public literal address
  if (!hostCache.has(hostname)) {
    hostCache.set(hostname, resolve(hostname, { all: true }).then((all) => all.length > 0 && !all.some((a) => privateAddress(a.address)), () => false));
    if (hostCache.size > 5000) hostCache.delete(hostCache.keys().next().value);
  }
  return hostCache.get(hostname);
}

export function guardPage(page, resolve) {
  let count = 0;
  page.on('request', async (request) => {
    if (request.isInterceptResolutionHandled()) return;
    let url;
    try {
      url = new URL(request.url());
    } catch {
      return request.abort('blockedbyclient');
    }
    if (['data:', 'blob:', 'about:'].includes(url.protocol)) return request.continue();
    count += 1;
    const ok = (url.protocol === 'http:' || url.protocol === 'https:') && count <= MAX_REQUESTS && (await hostAllowed(url.hostname, resolve));
    if (request.isInterceptResolutionHandled()) return;
    return ok ? request.continue() : request.abort('blockedbyclient');
  });
}

let browserPromise;
async function browser() {
  const current = await browserPromise?.catch(() => null);
  if (current?.connected) return current;
  const [{ default: chromium }, { default: puppeteer }] = await Promise.all([import('@sparticuz/chromium'), import('puppeteer-core')]);
  chromium.setGraphicsMode = false;
  browserPromise = puppeteer.launch({
    args: await puppeteer.defaultArgs({ args: chromium.args, headless: 'shell' }),
    executablePath: await chromium.executablePath(),
    headless: 'shell',
    defaultViewport: null,
  });
  return browserPromise;
}

// For tests and shutdown: close the warm browser.
export async function closeBrowser() {
  const current = await browserPromise?.catch(() => null);
  browserPromise = undefined;
  await current?.close().catch(() => {});
}

const readable = (err, timeout) => {
  const message = String(err?.message || err);
  if (err?.name === 'TimeoutError' || /timeout/i.test(message)) return `The page didn’t finish within ${Math.round(timeout / 1000)} seconds. Try waitUntil: "domcontentloaded" or a longer timeout.`;
  if (/ERR_NAME_NOT_RESOLVED/.test(message)) return 'That address couldn’t be found.';
  if (/ERR_BLOCKED_BY_CLIENT/.test(message)) return 'That address isn’t reachable from Lyrcloud.';
  if (/ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED/.test(message)) return 'The site refused the connection.';
  if (/ERR_CERT|SSL/.test(message)) return 'The site’s certificate isn’t valid.';
  if (/No element matches|failed to find element/i.test(message)) return message;
  return `The page couldn’t be rendered: ${message.split('\n')[0].slice(0, 200)}`;
};

export async function render(kind, options, { getBrowser = browser, resolve } = {}) {
  const started = Date.now();
  const opts = cleanRequest(kind, options);
  const b = await getBrowser();
  const context = await b.createBrowserContext();
  const deadline = setTimeout(() => context.close().catch(() => {}), opts.timeout + 8000);
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(opts.timeout);
    page.setDefaultNavigationTimeout(opts.timeout);
    await page.setViewport(opts.viewport || { width: 1280, height: 800, deviceScaleFactor: 1 });
    if (opts.userAgent) await page.setUserAgent(opts.userAgent);
    if (opts.javaScriptEnabled === false) await page.setJavaScriptEnabled(false);
    if (opts.headers) await page.setExtraHTTPHeaders(opts.headers);
    await page.setBypassServiceWorker(true);
    await page.setRequestInterception(true);
    guardPage(page, resolve);
    const waitUntil = opts.waitUntil || 'load';
    let status = null;
    if (opts.url) {
      const host = new URL(opts.url).hostname;
      if (!/^[\d.]+$/.test(host) && !host.includes(':') && !(await (resolve || lookup)(host, { all: true }).catch(() => [])).length) throw new Error('net::ERR_NAME_NOT_RESOLVED');
      status = (await page.goto(opts.url, { waitUntil }))?.status() ?? null;
    }
    else await page.setContent(opts.html, { waitUntil });
    if (opts.emulateMedia) await page.emulateMediaType(opts.emulateMedia);
    if (opts.waitForSelector) await page.waitForSelector(opts.waitForSelector);
    const meta = { status, url: opts.url ? page.url() : null, title: await page.title().catch(() => '') };

    let out;
    if (kind === 'screenshot') {
      const shot = { type: opts.type, quality: opts.quality, fullPage: opts.fullPage, omitBackground: opts.omitBackground, captureBeyondViewport: opts.fullPage === true };
      let target = page;
      if (opts.selector) {
        target = await page.$(opts.selector);
        if (!target) throw new Error(`No element matches ${opts.selector}.`);
      }
      out = { contentType: CONTENT_TYPES[opts.type], data: Buffer.from(await target.screenshot(shot)) };
    } else if (kind === 'pdf') {
      out = { contentType: CONTENT_TYPES.pdf, data: Buffer.from(await page.pdf({ format: opts.format, landscape: opts.landscape, printBackground: opts.printBackground, scale: opts.scale, margin: opts.margin, pageRanges: opts.pageRanges, timeout: opts.timeout })) };
    } else if (kind === 'content') {
      out = { contentType: 'text/html; charset=utf-8', text: await page.content() };
    } else {
      const result = await page.evaluate((selectors, max) => Object.fromEntries(Object.entries(selectors).map(([name, css]) => {
        let nodes = [];
        try {
          nodes = [...document.querySelectorAll(css)].slice(0, max);
        } catch {
          return [name, { error: `${css} isn’t a valid selector.` }];
        }
        return [name, nodes.map((n) => {
          const item = { text: (n.innerText ?? n.textContent ?? '').trim().slice(0, 5000) };
          for (const attr of ['href', 'src', 'alt', 'title', 'value', 'content']) if (n.getAttribute?.(attr) != null) item[attr] = attr === 'href' || attr === 'src' ? n[attr] || n.getAttribute(attr) : n.getAttribute(attr);
          return item;
        })];
      })), opts.selectors, MAX_MATCHES);
      out = { contentType: 'application/json', result };
    }
    const size = out.data ? out.data.length : Buffer.byteLength(JSON.stringify(out.text ?? out.result));
    if (size > MAX_OUTPUT_BYTES) throw new Error(`The result is ${Math.ceil(size / 1048576)} MB; the most is 4 MB. Use a smaller viewport, a lower quality, jpeg, or fewer pages.`);
    return { ok: true, kind, ...meta, contentType: out.contentType, data: out.data?.toString('base64'), text: out.text, result: out.result, durationMs: Date.now() - started };
  } catch (err) {
    return { error: err?.name === 'BrowserInputError' || err?.constructor?.name === 'BrowserInputError' ? err.message : readable(err, opts.timeout), durationMs: Date.now() - started };
  } finally {
    clearTimeout(deadline);
    await context.close().catch(() => {});
  }
}

export const handler = async (event) => {
  try {
    return await render(event.kind, event.options || {});
  } catch (err) {
    // Bad input (cleanRequest) or Chrome failing to start.
    return { error: err?.constructor?.name === 'BrowserInputError' ? err.message : `The browser couldn’t start: ${String(err?.message || err).slice(0, 200)}`, durationMs: 0 };
  }
};
