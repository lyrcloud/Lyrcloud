// CloudFront Function (cloudfront-js-2.0, viewer request) on the Lyrcloud CDN for customer sites. Each site's
// rules live in the KeyValueStore under its host name (written by api/domains/edge.mjs):
//   "<host>"   -> {"d":"example.com","ia":[cidr],"ib":[cidr],"b":1,"c":"www"|"apex","r":1}
//   "<host>#r" -> [["/old", "https://example.com/new", 301, 0], ["/blog/*", "https://blog.example.com/*", 302, 1]]
//   "<host>#o" -> {"O":["api.example.com"],"o":[["/api/*",0]],"k":"secret"}   path routing (api/domains/edge.mjs)
// o = has path routes, s = single-page app (paths without a file extension get /index.html), m = the site is served
// from a private S3 bucket (the tenant's "bucket" origin), k in #o = the site's secret Referer for that bucket.
// ia = only these IPs may visit, ib = these IPs are blocked, b = block automation tools, f = Lyr Shield (attack
// signatures and bad IPs, infra/cloudfront/shield.js), u = Under Attack mode (every visitor solves a short
// proof-of-work in the browser first; "__uam" holds the signing key), c = one canonical host, r = has redirects. A host with no key passes straight through. ROUTER is set at deploy time: true on
// the Edge Functions distribution, where the visitor's host and IP are copied for the router.
import cf from 'cloudfront';
import crypto from 'crypto';

const kvs = cf.kvs();
const ROUTER = __ROUTER__;
/*__SHIELD__*/

const BOTS = /curl|wget|python-requests|python-urllib|aiohttp|httpx|go-http-client|okhttp|java\/|libwww|scrapy|node-fetch|axios|headlesschrome|phantomjs|selenium|puppeteer|playwright|masscan|nmap|nikto|sqlmap|zgrab|nuclei/i;

function ip4(text) {
  var parts = text.split('.');
  if (parts.length !== 4) return null;
  var n = 0;
  for (var i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i]) || Number(parts[i]) > 255) return null;
    n = n * 256 + Number(parts[i]);
  }
  return n;
}

function ip6(text) {
  var halves = text.toLowerCase().split('::');
  if (halves.length > 2) return null;
  var head = halves[0] ? halves[0].split(':') : [];
  var tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  var missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  var groups = head.concat(new Array(halves.length === 2 ? missing : 0).fill('0'), tail);
  var out = [];
  for (var i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    out.push(parseInt(groups[i], 16));
  }
  return out;
}

function inCidr(ip, cidr) {
  var slash = cidr.indexOf('/');
  var base = slash === -1 ? cidr : cidr.slice(0, slash);
  if ((ip.indexOf(':') === -1) !== (base.indexOf(':') === -1)) return false;
  if (ip.indexOf(':') === -1) {
    var bits = slash === -1 ? 32 : Number(cidr.slice(slash + 1));
    var a = ip4(ip);
    var b = ip4(base);
    if (a === null || b === null) return false;
    var size = Math.pow(2, 32 - bits);
    return Math.floor(a / size) === Math.floor(b / size);
  }
  var bits6 = slash === -1 ? 128 : Number(cidr.slice(slash + 1));
  var x = ip6(ip);
  var y = ip6(base);
  if (!x || !y) return false;
  for (var i = 0; i < 8 && bits6 > 0; i++, bits6 -= 16) {
    var take = Math.min(16, bits6);
    var mask = take === 16 ? 0xffff : (0xffff << (16 - take)) & 0xffff;
    if ((x[i] & mask) !== (y[i] & mask)) return false;
  }
  return true;
}

function listed(ip, list) {
  for (var i = 0; i < list.length; i++) if (inCidr(ip, list[i])) return true;
  return false;
}

function query(qs) {
  var parts = [];
  for (var key in qs) {
    var entry = qs[key];
    var values = entry.multiValue ? entry.multiValue : [entry];
    for (var i = 0; i < values.length; i++) parts.push(values[i].value === '' ? key : key + '=' + values[i].value);
  }
  return parts.length ? '?' + parts.join('&') : '';
}

// Sends this request to another origin. A private S3 bucket is the distribution's "bucket" origin (the site's own,
// a tenant parameter), signed with origin access control; the site's secret Referer goes with it.
function toOrigin(request, domain, secret) {
  if (domain === 'bucket') {
    request.headers.referer = { value: secret || '-' };
    cf.selectRequestOriginById('bucket');
  } else {
    cf.updateRequestOrigin({ domainName: domain });
  }
}

function redirect(status, location) {
  return { statusCode: status, statusDescription: status === 301 || status === 308 ? 'Moved Permanently' : 'Found', headers: { location: { value: location }, 'cache-control': { value: 'max-age=300' } } };
}

// Under Attack mode: a visitor without a valid "__lyr_ok" cookie (expiry.hmac(host|expiry)) gets PAGE, which finds
// a such that SHA-256("<t>:<a>") starts with 16 zero bits and calls /__lyr/check; a fresh (5 min), signed t and a right
// a earn the cookie for 24 hours, and the page reloads. Without a key the site is left open.
var PAGE = '<!doctype html><meta name=viewport content="width=device-width"><title>Checking your browser</title><p style="font:18px system-ui;text-align:center;margin-top:20vh">Checking your browser…<script>(async()=>{const t="%T",e=new TextEncoder;for(let a=0;;a++){const d=await crypto.subtle.digest("SHA-256",e.encode(t+":"+a)),h=new Uint8Array(d);if(!h[0]&&!h[1]){await fetch("/__lyr/check?t="+t+"&a="+a);return location.reload()}}})()</script>';

function sign(key, text) {
  return crypto.createHmac('sha256', key).update(text).digest('hex').slice(0, 32);
}

async function underAttack(request, host, uri) {
  var key;
  try {
    key = await kvs.get('__uam');
  } catch (err) {
    return null;
  }
  var now = Math.floor(Date.now() / 1000);
  var q = request.querystring;
  var c = request.cookies.__lyr_ok ? request.cookies.__lyr_ok.value.split('.') : [];
  if (c[0] > now && sign(key, host + c[0]) === c[1]) return null;
  if (uri === '/__lyr/check' && q.t && q.a) {
    var p = q.t.value.split('.');
    if (p[0] > now - 300 && sign(key, host + 'c' + p[0]) === p[1] && crypto.createHash('sha256').update(q.t.value + ':' + q.a.value).digest('hex').slice(0, 4) === '0000') {
      var exp = now + 86400;
      return { statusCode: 204, statusDescription: 'No Content', cookies: { __lyr_ok: { value: exp + '.' + sign(key, host + exp), attributes: 'Path=/; Max-Age=86400; Secure; HttpOnly' } } };
    }
  }
  return { statusCode: 503, statusDescription: 'Service Unavailable', headers: { 'content-type': { value: 'text/html; charset=utf-8' }, 'cache-control': { value: 'no-store' } },
    body: { encoding: 'text', data: PAGE.replace('%T', now + '.' + sign(key, host + 'c' + now)) } };
}

// Every refusal is logged ("shield|rule <why> <host> <ip>") for the owner's Security events (api/domains/security.mjs).
function refuse(kind, why, host, ip) {
  console.log(kind + ' ' + why + ' ' + host + ' ' + ip);
  return blocked(why);
}

function blocked(why) {
  return {
    statusCode: 403,
    statusDescription: 'Forbidden',
    headers: { 'content-type': { value: 'text/plain; charset=utf-8' }, 'cache-control': { value: 'no-store' } },
    body: { encoding: 'text', data: 'Access denied by this site’s security rules (' + why + ').\n' },
  };
}

async function handler(event) {
  var request = event.request;
  var host = (request.headers.host ? request.headers.host.value : '').toLowerCase();
  var ip = event.viewer.ip;
  request.headers['x-lyr-host'] = { value: host };
  if (ROUTER) request.headers['x-lyr-viewer-ip'] = { value: ip };
  var conf;
  try {
    var raw = await kvs.get(host);
    conf = JSON.parse(raw);
  } catch (err) {
    return request;
  }
  if (conf.ia && conf.ia.length && !listed(ip, conf.ia)) return refuse('rule', 'IP not allowed', host, ip);
  if (conf.ib && conf.ib.length && listed(ip, conf.ib)) return refuse('rule', 'IP blocked', host, ip);
  if (conf.b) {
    var ua = request.headers['user-agent'] ? request.headers['user-agent'].value : '';
    if (!ua || BOTS.test(ua)) return refuse('rule', 'automated client', host, ip);
  }
  var uri = request.uri;
  var qs = query(request.querystring);
  if (conf.f) {
    var why = await shield(request, ip, qs);
    if (why) return refuse('shield', why, host, ip);
  }
  if (conf.u) {
    var gate = await underAttack(request, host, uri);
    if (gate) return gate;
  }
  if (conf.c === 'www' && host === conf.d) return redirect(301, 'https://www.' + conf.d + uri + qs);
  if (conf.c === 'apex' && host === 'www.' + conf.d) return redirect(301, 'https://' + conf.d + uri + qs);
  if (conf.r) {
    var rules;
    try {
      var list = await kvs.get(host + '#r');
      rules = JSON.parse(list);
    } catch (err) {
      rules = [];
    }
    for (var i = 0; i < rules.length; i++) {
      var from = rules[i][0];
      var to = rules[i][1];
      if (rules[i][3]) {
        var prefix = from.slice(0, -1);
        if (uri.indexOf(prefix) === 0) {
          var rest = uri.slice(prefix.length);
          return redirect(rules[i][2], (to.slice(-1) === '*' ? to.slice(0, -1) + rest : to) + qs);
        }
      } else if (uri === from) {
        return redirect(rules[i][2], to + (to.indexOf('?') === -1 ? qs : ''));
      }
    }
  }
  if (conf.o || conf.m) {
    var route = {};
    try {
      var routeRaw = await kvs.get(host + '#o');
      route = JSON.parse(routeRaw);
    } catch (err) {
      route = {};
    }
    var paths = route.o || [];
    for (var j = 0; j < paths.length; j++) {
      var p = paths[j][0];
      if (p.slice(-1) === '*' ? uri.indexOf(p.slice(0, -1)) === 0 : uri === p) {
        toOrigin(request, route.O[paths[j][1]], route.k);
        return request;
      }
    }
    if (conf.m) toOrigin(request, 'bucket', route.k);
  }
  if (conf.s && uri.slice(uri.lastIndexOf('/')).indexOf('.') === -1) request.uri = '/index.html';
  return request;
}
