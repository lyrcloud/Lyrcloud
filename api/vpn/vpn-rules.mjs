// Rules for Lyr VPN (docs/lyr-vpn.md): passes, fair use, device checks, internal addresses, WireGuard
// configs and the signed requests VPN nodes make. No AWS calls here; the node agent
// (infra/vpn/lyr-vpn-agent.mjs) keeps its own copy of nodeSignature, and vpn.test.mjs checks they agree.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// A pass is 30 days of Lyr VPN for $4.99 from prepaid Lyrcloud credit. Scale and Enterprise plans include
// it, and staff use it free. Everyone gets 1 TB a month at full speed, then it slows (never cut off).
export const PASS_CENTS = 499;
export const PASS_DAYS = 30;
export const FAIR_USE_BYTES = 1024 ** 4;
export const MAX_DEVICES = 5;
export const PLANS_WITH_VPN = ['scale', 'enterprise'];
// Node requests older or newer than this are refused, so a captured request can't be replayed later.
export const NODE_CLOCK_SKEW_MS = 5 * 60_000;
export const JOIN_CODE_HOURS = 24;
export const WG_PORT = 51820;

// Countries a node can be in (the dashboard's picker). Add a row to open a new one.
export const VPN_COUNTRIES = {
  de: { name: 'Germany', flag: '🇩🇪' },
  fi: { name: 'Finland', flag: '🇫🇮' },
  nl: { name: 'Netherlands', flag: '🇳🇱' },
  gb: { name: 'United Kingdom', flag: '🇬🇧' },
  us: { name: 'United States', flag: '🇺🇸' },
  ca: { name: 'Canada', flag: '🇨🇦' },
  sg: { name: 'Singapore', flag: '🇸🇬' },
  jp: { name: 'Japan', flag: '🇯🇵' },
  in: { name: 'India', flag: '🇮🇳' },
  au: { name: 'Australia', flag: '🇦🇺' },
};

// The nodes' private network. 10.66.0.1 / fd66::1 is the node itself (and its DNS); devices get the rest.
export const NETWORK = { ip4: '10.66.0.0/16', ip6: 'fd66::/64', dns4: '10.66.0.1', dns6: 'fd66::1' };
export const FIRST_ADDRESS = 2;
export const LAST_ADDRESS = 65534;

const DAY_MS = 86_400_000;

// Device n's addresses, the same on every node: n = 2 → 10.66.0.2 and fd66::2.
export function addressFor(n) {
  if (!Number.isInteger(n) || n < FIRST_ADDRESS || n > LAST_ADDRESS) throw new RangeError('No VPN addresses left.');
  return { ip4: `10.66.${n >> 8}.${n & 255}`, ip6: `fd66::${n.toString(16)}` };
}

export function deviceNameError(name) {
  const text = typeof name === 'string' ? name.trim() : '';
  if (!text || text.length > 40 || /[\u0000-\u001f<>]/.test(text)) return 'Give the device a name of up to 40 characters.';
  return null;
}

// A WireGuard public key: 32 bytes in base64 (44 characters ending in "=").
export function publicKeyError(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(key)) return 'That isn’t a WireGuard public key.';
  return null;
}

export const monthKey = (at = new Date()) => at.toISOString().slice(0, 7);

// Why someone may use the VPN right now: 'staff', 'plan' or 'pass'; null when they may not.
export function accessFor({ staff = false, plan, pass, at = new Date() }) {
  if (pass?.suspended) return null;
  if (staff) return 'staff';
  if (PLANS_WITH_VPN.includes(plan)) return 'plan';
  if (pass?.until && Date.parse(pass.until) > at.getTime()) return 'pass';
  return null;
}

// Over the month's fair use: still connected, but slowed on the nodes. Staff are never slowed.
export const slowFor = (access, monthBytes) => access !== 'staff' && Number(monthBytes || 0) > FAIR_USE_BYTES;

// A new pass starts now, or when the current one ends if it's still running.
export function extendPass(until, at = new Date()) {
  const from = Math.max(at.getTime(), Date.parse(until || 0) || 0);
  return new Date(from + PASS_DAYS * DAY_MS).toISOString();
}

// What the hourly run does with a pass: 'keep' it, 'renew' it from credit, or let it 'lapse'.
export function renewalFor(pass, creditCents, at = new Date()) {
  if (!pass?.until || pass.lapsed) return 'keep';
  if (Date.parse(pass.until) > at.getTime()) return 'keep';
  if (pass.autoRenew && !pass.suspended && Number(creditCents) >= PASS_CENTS) return 'renew';
  return 'lapse';
}

export const daysLeft = (until, at = new Date()) => Math.max(0, Math.ceil((Date.parse(until || 0) - at.getTime()) / DAY_MS));

// The WireGuard config for one device on one node. The browser puts the private key in place of
// PRIVATE_KEY_PLACEHOLDER; Lyrcloud never sees it.
export const PRIVATE_KEY_PLACEHOLDER = '{{PRIVATE_KEY}}';
export function configText(device, node) {
  return [
    '[Interface]',
    `# Lyr VPN · ${device.name} · ${VPN_COUNTRIES[node.country]?.name || node.country} (${node.id})`,
    `PrivateKey = ${PRIVATE_KEY_PLACEHOLDER}`,
    `Address = ${device.ip4}/32, ${device.ip6}/128`,
    `DNS = ${NETWORK.dns4}, ${NETWORK.dns6}`,
    '',
    '[Peer]',
    `PublicKey = ${node.publicKey}`,
    `Endpoint = ${node.endpoint.includes(':') && !node.endpoint.startsWith('[') ? `[${node.endpoint}]` : node.endpoint}:${WG_PORT}`,
    'AllowedIPs = 0.0.0.0/0, ::/0',
    'PersistentKeepalive = 25',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------- nodes

export const newSecret = () => randomBytes(32).toString('hex');
export const newJoinCode = () => `lyrvpn-${randomBytes(15).toString('base64url')}`;
export const hashCode = (code) => createHash('sha256').update(String(code)).digest('hex');

// What a node signs: method, path, time and the body's hash, with its own secret.
export function nodeSignature(secret, method, path, time, body = '') {
  const bodyHash = createHash('sha256').update(body).digest('hex');
  return createHmac('sha256', secret).update(`${method}\n${path}\n${time}\n${bodyHash}`).digest('hex');
}

export function nodeSignatureOk(secret, signature, method, path, time, body = '', nowMs = Date.now()) {
  if (!secret || typeof signature !== 'string' || !/^\d{10,16}$/.test(String(time))) return false;
  if (Math.abs(nowMs - Number(time)) > NODE_CLOCK_SKEW_MS) return false;
  const expected = Buffer.from(nodeSignature(secret, method, path, time, body), 'hex');
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function nodeError({ country, publicKey, endpoint }) {
  if (!VPN_COUNTRIES[country]) return 'Pick a country from the list.';
  if (publicKey !== undefined && publicKeyError(publicKey)) return 'The node’s WireGuard public key isn’t valid.';
  if (endpoint !== undefined && !/^(\d{1,3}(\.\d{1,3}){3}|[0-9a-f:]{3,39}|[a-z0-9.-]{3,253})$/i.test(String(endpoint))) return 'The node’s address isn’t valid.';
  return null;
}

// One usage report from a node: [{ id, rx, tx }] byte counts since its last report. Bad rows are dropped.
export function cleanUsage(rows) {
  if (!Array.isArray(rows)) return [];
  const okBytes = (n) => Number.isSafeInteger(n) && n >= 0 && n < 1024 ** 4;
  return rows
    .filter((r) => r && typeof r.id === 'string' && /^[a-z0-9]{8,32}$/.test(r.id) && okBytes(r.rx) && okBytes(r.tx) && r.rx + r.tx > 0)
    .slice(0, 2000);
}

// ---------------------------------------------------------------- Lyr Browser (the in-browser VPN)
// The browser doesn't use WireGuard: it sends its traffic through each node's HTTPS proxy on TCP 443.
// It pairs with a Lyr account once (a random pairing code the signed-in dashboard confirms), then trades
// its device key for short-lived proxy tokens, one per node, which the node checks with its own secret.

export const PROXY_PORT = 443;
export const PROXY_TOKEN_HOURS = 24;
export const PAIR_MINUTES = 10;

export const pairCodeOk = (code) => typeof code === 'string' && /^[A-Za-z0-9_-]{32,64}$/.test(code);

// "<expires ms>.<hmac>": valid on one node, for one browser device, until it expires.
export function proxyToken(nodeSecret, deviceId, expiresMs) {
  const mac = createHmac('sha256', nodeSecret).update(`proxy\n${deviceId}\n${expiresMs}`).digest('hex');
  return `${expiresMs}.${mac}`;
}

export function proxyTokenOk(nodeSecret, deviceId, token, nowMs = Date.now()) {
  const [exp, mac] = String(token || '').split('.');
  if (!/^\d{12,16}$/.test(exp || '') || !/^[0-9a-f]{64}$/.test(mac || '') || Number(exp) < nowMs) return false;
  const expected = Buffer.from(proxyToken(nodeSecret, deviceId, Number(exp)).split('.')[1], 'hex');
  return timingSafeEqual(expected, Buffer.from(mac, 'hex'));
}

export const certFingerprintOk = (fp) => typeof fp === 'string' && /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fp);
