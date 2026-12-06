// Lyrcloud Challenge puzzles, issued at the edge by a CloudFront Function (cloudfront-js-2.0) with the site
// settings in the associated KeyValueStore. GET /v1/new?sitekey=lc_…[&wd=1]. No Lambda runs.
// deploy-functions.sh passes this file to the stack (comments and indentation stripped; keep it under 4 KB).
// CloudFront's runtime doesn't allow `await` inside a call's arguments: await into a variable first.
import cf from 'cloudfront';
import crypto from 'crypto';

const kvs = cf.kvs();
const CORS = { 'access-control-allow-origin': { value: '*' }, 'access-control-allow-methods': { value: 'GET, POST, OPTIONS' }, 'access-control-allow-headers': { value: 'content-type' }, 'access-control-max-age': { value: '86400' } };

function reply(status, body) {
  const headers = Object.assign({ 'content-type': { value: 'application/json' }, 'cache-control': { value: 'no-store' } }, CORS);
  return { statusCode: status, statusDescription: status === 200 ? 'OK' : 'Error', headers, body: { encoding: 'text', data: JSON.stringify(body) } };
}

async function handler(event) {
  const req = event.request;
  if (req.method === 'OPTIONS') return { statusCode: 204, statusDescription: 'No Content', headers: CORS };
  if (req.uri === '/v1/verify') return req;
  if (req.uri !== '/v1/new' || req.method !== 'GET') return reply(404, { error: 'not-found' });
  const sitekey = req.querystring.sitekey ? req.querystring.sitekey.value : '';
  if (!/^lc_[A-Za-z0-9_-]{20}$/.test(sitekey)) return reply(400, { error: 'invalid-sitekey' });
  let site;
  try {
    const raw = await kvs.get('s:' + sitekey);
    site = JSON.parse(raw);
  } catch (e) {
    return reply(400, { error: 'invalid-sitekey' });
  }
  const from = req.headers.origin ? req.headers.origin.value : req.headers.referer ? req.headers.referer.value : '';
  const m = /^https?:\/\/([^/:?#]+)/i.exec(from);
  const host = m && /^[A-Za-z0-9.-]+$/.test(m[1]) ? m[1].toLowerCase() : '';
  if (site.h.length && !site.h.some((h) => host === h || host.endsWith('.' + h))) return reply(403, { error: 'hostname-not-allowed', host: host });
  let bits = site.b;
  if (req.querystring.wd && req.querystring.wd.value === '1') bits += 3;
  const exp = Math.floor(Date.now() / 1000) + 600;
  const salt = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  const payload = ['v1', sitekey, bits, exp, host, salt].join('|');
  const key = await kvs.get('__key');
  const sig = crypto.createHmac('sha256', key).update(payload).digest('hex').slice(0, 32);
  return reply(200, { challenge: payload + '|' + sig, bits: bits, expires: exp });
}
