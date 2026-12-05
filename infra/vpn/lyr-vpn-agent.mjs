#!/usr/bin/env node
// Lyr VPN node agent (docs/lyr-vpn.md §3). Runs on every VPN node as a systemd service, with no npm
// packages (Node 18+ has fetch). Every 60 seconds it:
//   1. fetches the active peers from the VPN API and applies them with `wg syncconf` (no dropped connections),
//      and puts slowed peers (over fair use) in the nftables set that limits their speed;
//   2. reports each peer's bytes since the last report, and the node's load.
// It never reads or sends users' real IP addresses (WireGuard's endpoints) or anything about their traffic.
//
//   node lyr-vpn-agent.mjs join <api-url> <join-code>   once, at setup: registers the node
//   node lyr-vpn-agent.mjs                              the service
import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const CONFIG = process.env.LYR_VPN_CONFIG || '/etc/lyr-vpn/agent.json';
const IFACE = 'wg0';
const PORT = 51820;
const EVERY_MS = 60_000;

// The same as nodeSignature in api/vpn/vpn-rules.mjs (vpn.test.mjs checks they agree).
export function nodeSignature(secret, method, path, time, body = '') {
  const bodyHash = createHash('sha256').update(body).digest('hex');
  return createHmac('sha256', secret).update(`${method}\n${path}\n${time}\n${bodyHash}`).digest('hex');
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
  const res = await fetch(new URL('/vpn/node/join', api), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, publicKey }) });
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
  const once = async () => {
    const got = await call(cfg, 'GET', version === null ? '/vpn/node/peers' : `/vpn/node/peers?version=${version}`);
    if (!got.unchanged) {
      applyPeers(got.peers);
      idByKey = Object.fromEntries(got.peers.map((p) => [p.publicKey, p.id]));
      peerCount = got.peers.length;
      version = got.version;
    }
    const now = parseTransfer(sh('wg', ['show', IFACE, 'transfer']));
    // The first reading after a start is only the baseline, so nothing is counted twice.
    const usage = before ? usageSince(before, now, idByKey) : [];
    for (let i = 0; i < usage.length || i === 0; i += 1000) await call(cfg, 'POST', '/vpn/node/usage', { usage: usage.slice(i, i + 1000), load: load(peerCount) });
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
