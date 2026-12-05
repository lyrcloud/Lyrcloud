#!/usr/bin/env node
// Lyr VPN node agent (docs/lyr-vpn.md §3). Runs on every VPN node as a systemd service, with no npm
// packages (Node 18+ has fetch). Every 60 seconds it:
//   1. fetches the active peers from the VPN API and applies them with `wg syncconf` (no dropped connections),
//      and puts slowed peers (over fair use) in the nftables set that limits their speed;
//   2. reports each peer's bytes since the last report, and the node's load.
//   3. runs the HTTPS proxy on TCP 443 that Lyr Browser uses (no WireGuard needed): each browser signs in
//      with a proxy token the VPN API gave it for this node (Basic auth: device id and token).
// It never reads or sends users' real IP addresses or anything about where their traffic goes.
//
//   node lyr-vpn-agent.mjs join <api-url> <join-code>   once, at setup: registers the node
//   node lyr-vpn-agent.mjs                              the service
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual, X509Certificate } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

const CONFIG = process.env.LYR_VPN_CONFIG || '/etc/lyr-vpn/agent.json';
const IFACE = 'wg0';
const PORT = 51820;
const EVERY_MS = 60_000;
const PROXY_PORT = 443;
const PROXY_CERT = '/etc/lyr-vpn/proxy.crt';
const PROXY_KEY = '/etc/lyr-vpn/proxy.key';

// The same as nodeSignature in api/vpn/vpn-rules.mjs (vpn.test.mjs checks they agree).
export function nodeSignature(secret, method, path, time, body = '') {
  const bodyHash = createHash('sha256').update(body).digest('hex');
  return createHmac('sha256', secret).update(`${method}\n${path}\n${time}\n${bodyHash}`).digest('hex');
}

// The same as proxyToken/proxyTokenOk in api/vpn/vpn-rules.mjs.
export function proxyTokenOk(nodeSecret, deviceId, token, nowMs = Date.now()) {
  const [exp, mac] = String(token || '').split('.');
  if (!/^\d{12,16}$/.test(exp || '') || !/^[0-9a-f]{64}$/.test(mac || '') || Number(exp) < nowMs) return false;
  const expected = createHmac('sha256', nodeSecret).update(`proxy\n${deviceId}\n${exp}`).digest();
  return timingSafeEqual(expected, Buffer.from(mac, 'hex'));
}

// Proxy-Authorization: Basic <deviceId:token> → { id, token } or null.
export function proxyCredentials(header) {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(String(header || ''));
  if (!m) return null;
  const [id, token] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
  return /^[a-f0-9]{16}$/.test(id || '') && token ? { id, token } : null;
}

// Where the proxy won't go: this node, private networks and the VPN's own network (so nobody reaches
// another user or the node's services), and port 25 (spam).
export function blockedTarget(ip, port) {
  if (port === 25 || !Number.isInteger(port) || port < 1 || port > 65535) return true;
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || a >= 224;
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x.startsWith('::ffff:')) return blockedTarget(x.slice(7), port);
    return x === '::' || x === '::1' || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith('ff');
  }
  return true;
}

// `wg show wg0 transfer` → { publicKey: { rx, tx } }
export function parseTransfer(text) {
  const out = {};
  for (const line of String(text).trim().split('\n')) {
    const [key, rx, tx] = line.split('\t');
    if (key && rx !== undefined) out[key] = { rx: Number(rx), tx: Number(tx) };
  }
  return out;
}

// Bytes since the last reading, per device. A counter that went down means WireGuard restarted.
export function usageSince(before, now, idByKey) {
  const usage = [];
  for (const [key, cur] of Object.entries(now)) {
    const id = idByKey[key];
    const prev = before[key];
    if (!id || !prev) continue;
    const rx = cur.rx >= prev.rx ? cur.rx - prev.rx : cur.rx;
    const tx = cur.tx >= prev.tx ? cur.tx - prev.tx : cur.tx;
    if (rx + tx > 0) usage.push({ id, rx, tx });
  }
  return usage;
}

// The whole interface config that `wg syncconf` applies: the node's key and port, then one block per peer.
export function wgConfig(privateKey, peers) {
  const lines = ['[Interface]', `PrivateKey = ${privateKey}`, `ListenPort = ${PORT}`, ''];
  for (const p of peers) lines.push('[Peer]', `PublicKey = ${p.publicKey}`, `AllowedIPs = ${p.ip4}/32, ${p.ip6}/128`, '');
  return lines.join('\n');
}

const sh = (cmd, args, input) => execFileSync(cmd, args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });

async function call(cfg, method, path, payload) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const time = String(Date.now());
  const url = new URL(path, cfg.api);
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', 'x-lyr-node': cfg.nodeId, 'x-lyr-time': time, 'x-lyr-sig': nodeSignature(cfg.secret, method, url.pathname, time, body) },
    body: body || undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${url.pathname}: ${res.status} ${data.error || ''}`);
  return data;
}

async function join(api, code) {
  const publicKey = sh('wg', ['show', IFACE, 'public-key']).trim();
  let certSha256;
  try {
    certSha256 = new X509Certificate(readFileSync(PROXY_CERT)).fingerprint256;
  } catch {
    certSha256 = undefined;
  }
  const res = await fetch(new URL('/vpn/node/join', api), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, publicKey, certSha256 }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `join failed (${res.status})`);
  writeFileSync(`${CONFIG}.tmp`, JSON.stringify({ api, nodeId: data.nodeId, secret: data.secret }, null, 2), { mode: 0o600 });
  renameSync(`${CONFIG}.tmp`, CONFIG);
  console.log(`Joined Lyr VPN as ${data.nodeId} (${data.endpoint}).`);
}

function applyPeers(peers) {
  const privateKey = readFileSync('/etc/wireguard/wg0.key', 'utf8').trim();
  writeFileSync('/run/lyr-vpn-wg.conf', wgConfig(privateKey, peers), { mode: 0o600 });
  sh('wg', ['syncconf', IFACE, '/run/lyr-vpn-wg.conf']);
  // Slowed peers: the lyrvpn table's slow4/slow6 sets (node-setup.sh) limit what reaches them.
  const slow = peers.filter((p) => p.slow);
  const script = [
    'flush set inet lyrvpn slow4', 'flush set inet lyrvpn slow6',
    ...(slow.length ? [`add element inet lyrvpn slow4 { ${slow.map((p) => p.ip4).join(', ')} }`, `add element inet lyrvpn slow6 { ${slow.map((p) => p.ip6).join(', ')} }`] : []),
  ].join('\n');
  sh('nft', ['-f', '-'], `${script}\n`);
}

// ---------------------------------------------------------------- the browser proxy

const proxy = { allowed: new Map(), usage: new Map() }; // device id → { slow }; device id → { rx, tx }

function count(id, rx, tx) {
  const u = proxy.usage.get(id) || { rx: 0, tx: 0 };
  u.rx += rx;
  u.tx += tx;
  proxy.usage.set(id, u);
}
function takeProxyUsage() {
  const rows = [...proxy.usage].map(([id, u]) => ({ id, rx: u.rx, tx: u.tx })).filter((u) => u.rx + u.tx > 0);
  proxy.usage.clear();
  return rows;
}

// Picks an address for host that the proxy may reach, or throws. Connecting to the checked address
// (not the name again) means a name can't change to a private address in between.
async function safeAddress(host, port, isBlocked = blockedTarget) {
  const bare = host.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(bare) ? [{ address: bare }] : await lookup(bare, { all: true });
  const ok = addresses.find((a) => !isBlocked(a.address, port));
  if (!ok) throw new Error('blocked');
  return ok.address;
}

// The proxy server. opts: { secret, key, cert, allowed: Map, isBlocked? } (tests pass their own).
export function createProxyServer({ secret, key, cert, allowed = proxy.allowed, isBlocked = blockedTarget }) {
  const authorised = (req) => {
    const c = proxyCredentials(req.headers['proxy-authorization']);
    const list = typeof allowed === 'function' ? allowed() : allowed;
    return c && list.has(c.id) && proxyTokenOk(secret, c.id, c.token) ? c.id : null;
  };
  const DENY = 'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Lyr VPN"\r\nContent-Length: 0\r\n\r\n';
  const server = https.createServer({ key, cert }, async (req, res) => {
    const id = authorised(req);
    if (!id) return res.writeHead(407, { 'proxy-authenticate': 'Basic realm="Lyr VPN"' }).end();
    let target;
    try {
      target = new URL(req.url);
      if (target.protocol !== 'http:') throw new Error('only http');
    } catch {
      return res.writeHead(400).end();
    }
    try {
      const port = Number(target.port || 80);
      const ip = await safeAddress(target.hostname, port, isBlocked);
      const headers = { ...req.headers, host: target.host };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const up = http.request({ host: ip, port, method: req.method, path: `${target.pathname}${target.search}`, headers, setHost: false }, (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.on('data', (d) => count(id, d.length, 0));
        r.pipe(res);
      });
      up.on('error', () => res.writeHead(502).end());
      req.on('data', (d) => count(id, 0, d.length));
      req.pipe(up);
    } catch {
      res.writeHead(403).end();
    }
  });
  server.on('connect', async (req, socket, head) => {
    socket.on('error', () => {});
    const id = authorised(req);
    if (!id) return socket.end(DENY);
    const m = /^(.+):(\d{1,5})$/.exec(String(req.url));
    if (!m) return socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    let ip;
    try {
      ip = await safeAddress(m[1], Number(m[2]), isBlocked);
    } catch {
      return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    }
    const up = net.connect(Number(m[2]), ip, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    up.on('close', () => count(id, up.bytesRead, up.bytesWritten));
  });
  return server;
}

function startProxy(cfg) {
  const cert = readFileSync(PROXY_CERT);
  createProxyServer({ secret: cfg.secret, key: readFileSync(PROXY_KEY), cert, allowed: () => proxy.allowed }).listen(PROXY_PORT, '::');
  return new X509Certificate(cert).fingerprint256;
}

export { count as countProxyBytes, takeProxyUsage };

let lastNet = null;
function load(peerCount) {
  const cpu = Number(readFileSync('/proc/loadavg', 'utf8').split(' ')[0]);
  const bytes = readFileSync('/proc/net/dev', 'utf8').split('\n').filter((l) => /^\s*(eth|ens|enp)/.test(l))
    .reduce((sum, l) => { const f = l.split(':')[1].trim().split(/\s+/); return sum + Number(f[0]) + Number(f[8]); }, 0);
  const at = Date.now();
  const mbps = lastNet ? Math.round(((bytes - lastNet.bytes) * 8) / ((at - lastNet.at) / 1000) / 1e6) : 0;
  lastNet = { bytes, at };
  return { cpu, peers: peerCount, mbps: Math.max(0, mbps) };
}

async function run() {
  const cfg = JSON.parse(readFileSync(CONFIG, 'utf8'));
  let version = null;
  let idByKey = {};
  let peerCount = 0;
  let before = null;
  let certSha256 = null;
  try {
    certSha256 = startProxy(cfg);
  } catch (err) {
    console.error('Browser proxy not started:', err.message);
  }
  const once = async () => {
    const got = await call(cfg, 'GET', version === null ? '/vpn/node/peers' : `/vpn/node/peers?version=${version}`);
    if (!got.unchanged) {
      applyPeers(got.peers);
      idByKey = Object.fromEntries(got.peers.map((p) => [p.publicKey, p.id]));
      peerCount = got.peers.length;
      proxy.allowed = new Map((got.proxies || []).map((p) => [p.id, { slow: p.slow }]));
      version = got.version;
    }
    const now = parseTransfer(sh('wg', ['show', IFACE, 'transfer']));
    // The first reading after a start is only the baseline, so nothing is counted twice.
    const usage = [...(before ? usageSince(before, now, idByKey) : []), ...takeProxyUsage()];
    for (let i = 0; i < usage.length || i === 0; i += 1000) await call(cfg, 'POST', '/vpn/node/usage', { usage: usage.slice(i, i + 1000), load: load(peerCount + proxy.allowed.size), certSha256 });
    before = now;
  };
  for (;;) {
    await once().catch((err) => console.error(new Date().toISOString(), err.message));
    await new Promise((r) => setTimeout(r, EVERY_MS));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, api, code] = process.argv.slice(2);
  (cmd === 'join' ? join(api, code) : run()).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
