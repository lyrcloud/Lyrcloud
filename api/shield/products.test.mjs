// The product sites' CloudFront Functions (infra/cloudfront/products/): Lyr Shield in front, their own routing after.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test from 'node:test';
import { buildEdge } from '../../scripts/lib/build-edge.mjs';

const dir = new URL('../../infra/cloudfront/products/', import.meta.url);

function load(name, listed = new Map()) {
  const code = buildEdge(new URL(name, dir).pathname).replace(/^import cf from 'cloudfront';$/m, '');
  const cf = { kvs: () => ({ get: async (key) => { if (!listed.has(key)) throw new Error('not found'); return listed.get(key); } }) };
  const logs = [];
  const handler = new Function('cf', 'console', `${code}\nreturn handler;`)(cf, { log: (line) => logs.push(line) });
  const run = (uri, host, querystring = {}, ip = '203.0.113.7') => handler({ viewer: { ip }, request: { method: 'GET', uri, querystring, headers: { host: { value: host }, 'user-agent': { value: 'Mozilla/5.0' } }, cookies: {} } });
  return { run, logs };
}

test('every product function blocks attacks and logs them for Lyr Watch', async () => {
  const names = readdirSync(dir).filter((f) => f.endsWith('.js'));
  assert.deepEqual(names.sort(), ['lyr-shield.js', 'lyrpay-spa-rewrite.js', 'lyrsoft-site-www-redirect.js', 'lyrtrip-url-rewrite.js']);
  for (const name of names) {
    const { run, logs } = load(name);
    const res = await run('/.env', 'lyrpay.com');
    assert.equal(res.statusCode, 403, name);
    assert.equal((await run('/search', 'lyrpay.com', { q: { value: "1' OR '1'='1" } })).statusCode, 403, name);
    assert.match(logs[0], /^shield sensitive file lyrpay.com 203.0.113.7$/);
  }
  const { run } = load('lyr-shield.js', new Map([['s#185.220', '*']]));
  assert.equal((await run('/', 'mrshihab.com', {}, '185.220.101.4')).body.data, 'Blocked by Lyr Shield (listed IP).\n');
});

test('each site keeps its own routing behind Shield', async () => {
  const pay = load('lyrpay-spa-rewrite.js').run;
  assert.equal((await pay('/login', 'lyrpay.com')).uri, '/index.html');
  assert.equal((await pay('/assets/app.js', 'lyrpay.com')).uri, '/assets/app.js');
  assert.equal((await pay('/x', 'www.lyrpay.com', { a: { value: '1' } })).headers.location.value, 'https://lyrpay.com/x?a=1');

  const soft = load('lyrsoft-site-www-redirect.js').run;
  assert.equal((await soft('/pricing', 'www.lyrsoft.com')).headers.location.value, 'https://lyrsoft.com/pricing');
  assert.equal((await soft('/app', 'lyrsoft.com')).headers.location.value, '/app/');
  assert.equal((await soft('/app/', 'lyrsoft.com')).uri, '/app/index.html');

  const trip = load('lyrtrip-url-rewrite.js').run;
  assert.equal((await trip('/about', 'www.lyrtrip.com')).uri, '/about.html');
  assert.equal((await trip('/blog/', 'www.lyrtrip.com')).uri, '/blog/index.html');
  assert.equal((await trip('/api/search', 'www.lyrtrip.com')).uri, '/api/search');

  const plain = load('lyr-shield.js').run;
  assert.equal((await plain('/api/payments', 'lyrpay.com')).uri, '/api/payments');
});
