// Lyr VPN API (docs/lyr-vpn.md). Manages devices, passes and VPN nodes. The traffic itself goes through
// the nodes (cheap VPSs running WireGuard and infra/vpn/lyr-vpn-agent.mjs), never through AWS.
//
// Users (Lyr account sign-in; only staff while VPN_ON is false):
//   GET    /vpn                              pass, credit, devices, nodes, this month's usage
//   POST   /vpn/pass                         buy 30 days from Lyrcloud credit (or add them to a running pass)
//   PUT    /vpn/pass                         { autoRenew }
//   POST   /vpn/devices                      { name, publicKey } → the device and its addresses
//   DELETE /vpn/devices/{id}                 remove it (it drops off every node within a minute)
//   GET    /vpn/devices/{id}/config?node=ID  the WireGuard config without the private key (the browser adds it)
// Nodes (signed with the node's secret: x-lyr-node, x-lyr-time, x-lyr-sig):
//   POST   /vpn/node/join                    { code, publicKey } one-time join code → { nodeId, secret }
//   GET    /vpn/node/peers?version=N         active peers, or { unchanged: true }
//   POST   /vpn/node/usage                   { usage: [{ id, rx, tx }], load? }
// Staff:
//   GET    /admin/vpn                        nodes, devices, this month's top users
//   POST   /admin/vpn/nodes                  { country } → a join code for a new node (super admin)
//   DELETE /admin/vpn/nodes/{id}             retire a node (super admin)
//   PUT    /admin/vpn/users/{userId}         { suspended } suspend or restore someone's VPN
//   PUT    /admin/vpn/users/{userId}/devices/{id}   { suspended }
// Lyr Browser (no WireGuard: the nodes' HTTPS proxy on TCP 443):
//   POST   /vpn/browser/pair                 { pair, name? } signed in: links that browser to your account
//   POST   /public/vpn/pair                  { pair } the browser collects { userId, deviceId, key } once (202 until linked)
//   POST   /public/vpn/browser               { userId, deviceId, key } → nodes with a 24-hour proxy token each
// The hourly run ({ lyrcloudTask: 'vpn-tick' }) renews or ends passes and re-checks everyone's access.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isStaff, planFor, roleFor } from '../account/roles.mjs';
import {
  accessFor, addressFor, cleanUsage, configText, daysLeft, deviceNameError, extendPass, FAIR_USE_BYTES, FIRST_ADDRESS, hashCode,
  JOIN_CODE_HOURS, MAX_DEVICES, monthKey, newJoinCode, newSecret, nodeError, nodeSignatureOk, PASS_CENTS, PASS_DAYS, publicKeyError,
  renewalFor, slowFor, VPN_COUNTRIES, PAIR_MINUTES, pairCodeOk, PROXY_PORT, PROXY_TOKEN_HOURS, proxyToken, certFingerprintOk,
} from './vpn-rules.mjs';

const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex');

class VpnError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (statusCode, body) => ({ statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(body) });
const error = (statusCode, message) => json(statusCode, { error: message });
const ONLINE_MS = 3 * 60_000;

// deps: { db, now?, vpnOn?, superAdminEmail? }. db is the small interface in dynamo-db.mjs (tests use memory-db).
export function createVpnApi(deps) {
  const { db } = deps;
  const clock = deps.now || (() => new Date());
  const iso = () => clock().toISOString();
  const vpnOn = Boolean(deps.vpnOn);
  const superAdminEmail = deps.superAdminEmail || 'lyrclouds@gmail.com';

  async function caller(event) {
    const userId = event.requestContext?.authorizer?.jwt?.claims?.sub;
    if (!userId) return null;
    const profile = (await db.user(userId)) || { userId };
    const role = roleFor(profile, superAdminEmail);
    return { userId, profile, role, staff: isStaff(role), plan: planFor(profile), email: profile.email || null };
  }

  const passOf = (userId) => db.get(`vpnpass#${userId}`, 'pass');
  const devicesOf = async (userId) => (await db.query(`vpndev#${userId}`)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const monthBytes = async (userId) => Number((await db.get(`vpnuse#${userId}`, monthKey(clock())))?.bytes || 0);
  const bumpPeers = () => db.add('#vpn', 'peers', { version: 1 });

  // Puts the user's devices on every node, or takes them off, to match what they may use now.
  async function syncUser(userId) {
    const profile = (await db.user(userId)) || { userId };
    const staff = isStaff(roleFor(profile, superAdminEmail));
    const access = accessFor({ staff, plan: planFor(profile), pass: await passOf(userId), at: clock() });
    const slow = slowFor(access, await monthBytes(userId));
    let changed = false;
    for (const device of await devicesOf(userId)) {
      const current = await db.get('vpnpeers', device.id);
      if (access && !device.suspended) {
        // A Lyr Browser has no WireGuard key or address: nodes only let it through their proxy.
        const peer = device.kind === 'browser'
          ? { pk: 'vpnpeers', sk: device.id, row: 'vpnpeer', id: device.id, userId, kind: 'browser', slow }
          : { pk: 'vpnpeers', sk: device.id, row: 'vpnpeer', id: device.id, userId, publicKey: device.publicKey, ip4: device.ip4, ip6: device.ip6, slow };
        if (!current || current.slow !== slow || current.publicKey !== peer.publicKey) {
          await db.put(peer);
          changed = true;
        }
      } else if (current) {
        await db.del('vpnpeers', device.id);
        changed = true;
      }
    }
    if (changed) await bumpPeers();
    return access;
  }

  const publicDevice = (d) => ({ id: d.id, kind: d.kind || 'wireguard', name: d.name, publicKey: d.publicKey || null, ip4: d.ip4 || null, ip6: d.ip6 || null, suspended: Boolean(d.suspended), createdAt: d.createdAt });
  const publicNode = (n) => ({
    id: n.id, country: n.country, ...VPN_COUNTRIES[n.country], publicKey: n.publicKey || null, endpoint: n.endpoint || null,
    online: Boolean(n.lastSeen && clock().getTime() - Date.parse(n.lastSeen) < ONLINE_MS), load: n.load || null,
    proxy: n.certSha256 ? { host: n.endpoint, port: PROXY_PORT, certSha256: n.certSha256 } : null,
  });
  const liveNodes = async () => (await db.query('vpnnode')).filter((n) => n.publicKey && !n.retired).sort((a, b) => a.id.localeCompare(b.id));

  // ------------------------------------------------------------ users

  async function overview(who) {
    const [pass, devices, nodes, credit, bytes] = await Promise.all([passOf(who.userId), devicesOf(who.userId), liveNodes(), db.credit(who.userId), monthBytes(who.userId)]);
    const access = accessFor({ staff: who.staff, plan: who.plan, pass, at: clock() });
    return json(200, {
      on: vpnOn, access, plan: who.plan, credit,
      pass: pass?.until ? { until: pass.until, daysLeft: daysLeft(pass.until, clock()), autoRenew: pass.autoRenew !== false, active: access === 'pass' } : null,
      suspended: Boolean(pass?.suspended),
      priceCents: PASS_CENTS, passDays: PASS_DAYS, fairUseBytes: FAIR_USE_BYTES, monthBytes: bytes, slow: slowFor(access, bytes),
      maxDevices: MAX_DEVICES, devices: devices.map(publicDevice), nodes: nodes.map(publicNode),
    });
  }

  async function buyPass(who) {
    const pass = await passOf(who.userId);
    if (pass?.suspended) throw new VpnError(403, 'Your Lyr VPN is suspended. Contact support.');
    if (who.staff || ['scale', 'enterprise'].includes(who.plan)) throw new VpnError(400, 'Your plan already includes Lyr VPN.');
    const credit = await db.spendCredit(who.userId, PASS_CENTS);
    if (credit === null) throw new VpnError(402, `A 30-day pass is $${(PASS_CENTS / 100).toFixed(2)}. Add Lyrcloud credit first.`);
    const until = extendPass(pass?.until, clock());
    await db.put({ ...(pass || {}), pk: `vpnpass#${who.userId}`, sk: 'pass', row: 'vpnpass', userId: who.userId, email: who.email, until, autoRenew: pass?.autoRenew !== false, lapsed: false, updatedAt: iso() });
    await db.put({ pk: `vpnpay#${who.userId}`, sk: `${iso()}#${randomBytes(3).toString('hex')}`, row: 'vpnpay', userId: who.userId, cents: PASS_CENTS, until, kind: 'buy' });
    await syncUser(who.userId);
    return json(200, { until, credit, daysLeft: daysLeft(until, clock()) });
  }

  async function setAutoRenew(who, body) {
    const pass = await passOf(who.userId);
    if (!pass) throw new VpnError(404, 'You don’t have a Lyr VPN pass yet.');
    await db.set(pass.pk, pass.sk, { autoRenew: body.autoRenew === true });
    return json(200, { autoRenew: body.autoRenew === true });
  }

  async function addDevice(who, body) {
    const refused = deviceNameError(body.name) || publicKeyError(body.publicKey);
    if (refused) throw new VpnError(400, refused);
    const devices = await devicesOf(who.userId);
    if (devices.length >= MAX_DEVICES) throw new VpnError(409, `You can have up to ${MAX_DEVICES} devices. Remove one first.`);
    // WireGuard can't have two peers with one key, so a key belongs to one device anywhere in Lyr VPN.
    const claimed = await db.put({ pk: `vpnkey#${body.publicKey}`, sk: 'key', row: 'vpnkey', userId: who.userId }, { ifAbsent: true });
    if (!claimed) throw new VpnError(409, 'That key is already used by another device. Make a new one.');
    const n = FIRST_ADDRESS - 1 + Number((await db.add('#vpn', 'ip', { next: 1 })).next);
    const device = { pk: `vpndev#${who.userId}`, sk: '', row: 'vpndev', id: randomBytes(8).toString('hex'), userId: who.userId, name: body.name.trim(), publicKey: body.publicKey, ...addressFor(n), createdAt: iso() };
    device.sk = device.id;
    await db.put(device);
    const access = await syncUser(who.userId);
    return json(200, { device: publicDevice(device), connected: Boolean(access) });
  }

  async function removeDevice(who, id) {
    const device = await db.get(`vpndev#${who.userId}`, id);
    if (!device) throw new VpnError(404, 'Device not found.');
    await db.del(device.pk, device.sk);
    if (device.publicKey) await db.del(`vpnkey#${device.publicKey}`, 'key');
    if (await db.get('vpnpeers', id)) {
      await db.del('vpnpeers', id);
      await bumpPeers();
    }
    return json(200, { removed: id });
  }

  async function deviceConfig(who, id, nodeId) {
    const device = await db.get(`vpndev#${who.userId}`, id);
    if (!device) throw new VpnError(404, 'Device not found.');
    if (device.kind === 'browser') throw new VpnError(400, 'A Lyr Browser doesn’t use a WireGuard config.');
    const nodes = await liveNodes();
    const node = nodes.find((n) => n.id === nodeId) || nodes[0];
    if (!node) throw new VpnError(503, 'No VPN locations are open yet.');
    return json(200, { node: node.id, config: configText(device, node) });
  }

  // ------------------------------------------------------------ Lyr Browser

  // Signed in (on the dashboard): links the browser that made `pair` to this account as a new device.
  async function pairBrowser(who, body) {
    if (!pairCodeOk(body.pair)) throw new VpnError(400, 'That pairing link isn’t valid. Start again from Lyr Browser.');
    const key = `vpnpair#${sha256(body.pair)}`;
    if (await db.get(key, 'pair')) throw new VpnError(409, 'This browser is already linked. Go back to Lyr Browser.');
    if ((await devicesOf(who.userId)).length >= MAX_DEVICES) throw new VpnError(409, `You can have up to ${MAX_DEVICES} devices. Remove one first.`);
    const name = deviceNameError(body.name) ? 'Lyr Browser' : body.name.trim();
    const secret = randomBytes(32).toString('base64url');
    const device = { pk: `vpndev#${who.userId}`, sk: '', row: 'vpndev', id: randomBytes(8).toString('hex'), kind: 'browser', userId: who.userId, name, keyHash: sha256(secret), createdAt: iso() };
    device.sk = device.id;
    await db.put(device);
    await db.put({ pk: key, sk: 'pair', row: 'vpnpair', userId: who.userId, deviceId: device.id, key: secret, expiresAt: new Date(clock().getTime() + PAIR_MINUTES * 60_000).toISOString() });
    const access = await syncUser(who.userId);
    return json(200, { device: publicDevice(device), connected: Boolean(access) });
  }

  // The browser collects its key once. Until the dashboard links it: 202.
  async function collectPair(body) {
    if (!pairCodeOk(body.pair)) throw new VpnError(400, 'Bad pairing code.');
    const row = await db.get(`vpnpair#${sha256(body.pair)}`, 'pair');
    if (!row) return json(202, { waiting: true });
    await db.del(row.pk, row.sk);
    if (Date.parse(row.expiresAt) < clock().getTime()) throw new VpnError(410, 'The pairing took too long. Start again from Lyr Browser.');
    return json(200, { userId: row.userId, deviceId: row.deviceId, key: row.key });
  }

  // Proxy tokens for every node, if the account may use Lyr VPN now.
  async function browserTokens(body) {
    const device = typeof body.userId === 'string' && typeof body.deviceId === 'string' && (await db.get(`vpndev#${body.userId}`, body.deviceId));
    const given = Buffer.from(sha256(body.key || ''), 'hex');
    if (!device || device.kind !== 'browser' || !timingSafeEqual(given, Buffer.from(device.keyHash, 'hex'))) throw new VpnError(401, 'This browser isn’t linked any more. Connect it to your Lyr account again.');
    const peer = await db.get('vpnpeers', device.id);
    if (!peer) throw new VpnError(402, device.suspended ? 'This browser has been suspended.' : 'You don’t have Lyr VPN right now. Get a pass in Lyrcloud → VPN.');
    const expires = clock().getTime() + PROXY_TOKEN_HOURS * 3_600_000;
    const nodes = (await liveNodes()).filter((n) => n.certSha256 && !n.retired);
    return json(200, {
      slow: Boolean(peer.slow),
      expiresAt: new Date(expires).toISOString(),
      nodes: nodes.map((n) => ({ ...publicNode(n), token: proxyToken(n.secret, device.id, expires) })).map(({ publicKey, load, ...n }) => n),
    });
  }

  // ------------------------------------------------------------ nodes

  async function joinNode(event, body) {
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const join = code && (await db.get(`vpnjoin#${hashCode(code)}`, 'join'));
    if (!join || Date.parse(join.expiresAt) < clock().getTime()) throw new VpnError(403, 'That join code is wrong or has expired.');
    const endpoint = body.endpoint || event.requestContext?.http?.sourceIp;
    const refused = nodeError({ country: join.country, publicKey: body.publicKey, endpoint });
    if (refused) throw new VpnError(400, refused);
    await db.del(join.pk, join.sk);
    const taken = new Set((await db.query('vpnnode')).map((n) => n.id));
    let i = 1;
    while (taken.has(`${join.country}-${i}`)) i += 1;
    const node = { pk: 'vpnnode', sk: `${join.country}-${i}`, row: 'vpnnode', id: `${join.country}-${i}`, country: join.country, endpoint, publicKey: body.publicKey, certSha256: certFingerprintOk(body.certSha256) ? body.certSha256 : null, secret: newSecret(), createdAt: iso(), lastSeen: iso() };
    await db.put(node);
    return json(200, { nodeId: node.id, secret: node.secret, endpoint });
  }

  async function signedNode(event, raw) {
    const h = event.headers || {};
    const node = h['x-lyr-node'] && (await db.get('vpnnode', String(h['x-lyr-node'])));
    const method = event.requestContext.http.method;
    if (!node || node.retired || !nodeSignatureOk(node.secret, h['x-lyr-sig'], method, event.requestContext.http.path, h['x-lyr-time'], raw, clock().getTime())) return null;
    return node;
  }

  async function nodePeers(node, query) {
    const version = Number((await db.get('#vpn', 'peers'))?.version || 0);
    await db.set(node.pk, node.sk, { lastSeen: iso() });
    if (query?.version !== undefined && Number(query.version) === version) return json(200, { version, unchanged: true });
    const all = await db.query('vpnpeers');
    const peers = all.filter((p) => p.publicKey).map((p) => ({ id: p.id, publicKey: p.publicKey, ip4: p.ip4, ip6: p.ip6, slow: Boolean(p.slow) }));
    const proxies = all.filter((p) => p.kind === 'browser').map((p) => ({ id: p.id, slow: Boolean(p.slow) }));
    return json(200, { version, peers, proxies });
  }

  async function nodeUsage(node, body) {
    const month = monthKey(clock());
    const crossed = new Set();
    for (const row of cleanUsage(body.usage)) {
      const peer = await db.get('vpnpeers', row.id);
      if (!peer) continue;
      const bytes = row.rx + row.tx;
      await db.add(`vpnuse#${peer.userId}`, `${month}#${row.id}`, { rx: row.rx, tx: row.tx });
      const total = await db.add(`vpnuse#${peer.userId}`, month, { bytes });
      if (total.row !== 'vpnuse') await db.set(`vpnuse#${peer.userId}`, month, { row: 'vpnuse' });
      if (!peer.slow && total.bytes > FAIR_USE_BYTES && total.bytes - bytes <= FAIR_USE_BYTES) crossed.add(peer.userId);
    }
    for (const userId of crossed) await syncUser(userId);
    const load = body.load && typeof body.load === 'object' ? { cpu: Number(body.load.cpu) || 0, peers: Number(body.load.peers) || 0, mbps: Number(body.load.mbps) || 0 } : node.load;
    const cert = certFingerprintOk(body.certSha256) ? { certSha256: body.certSha256 } : {};
    await db.set(node.pk, node.sk, { lastSeen: iso(), load: load || null, ...cert });
    return json(200, { ok: true });
  }

  // ------------------------------------------------------------ staff

  async function admin() {
    const [nodes, peers, uses] = await Promise.all([db.query('vpnnode'), db.query('vpnpeers'), db.scanRows('vpnuse')]);
    const month = monthKey(clock());
    const top = uses.filter((u) => u.sk === month).sort((a, b) => b.bytes - a.bytes).slice(0, 20).map((u) => ({ userId: u.pk.slice('vpnuse#'.length), bytes: u.bytes }));
    return json(200, { on: vpnOn, nodes: nodes.filter((n) => !n.retired).map(publicNode), activeDevices: peers.length, topUsers: top, countries: VPN_COUNTRIES });
  }

  async function newNodeCode(who, body) {
    if (who.role !== 'superadmin') throw new VpnError(403, 'Only the super admin adds VPN nodes.');
    const refused = nodeError({ country: body.country });
    if (refused) throw new VpnError(400, refused);
    const code = newJoinCode();
    const expiresAt = new Date(clock().getTime() + JOIN_CODE_HOURS * 3_600_000).toISOString();
    await db.put({ pk: `vpnjoin#${hashCode(code)}`, sk: 'join', row: 'vpnjoin', country: body.country, expiresAt, createdBy: who.email });
    return json(200, { code, country: body.country, expiresAt });
  }

  async function retireNode(who, id) {
    if (who.role !== 'superadmin') throw new VpnError(403, 'Only the super admin removes VPN nodes.');
    const node = await db.get('vpnnode', id);
    if (!node) throw new VpnError(404, 'Node not found.');
    await db.set(node.pk, node.sk, { retired: true, secret: null });
    return json(200, { retired: id });
  }

  async function suspendUser(userId, body) {
    const pass = await passOf(userId);
    await db.put({ ...(pass || { pk: `vpnpass#${userId}`, sk: 'pass', row: 'vpnpass', userId }), suspended: body.suspended === true, updatedAt: iso() });
    await syncUser(userId);
    return json(200, { userId, suspended: body.suspended === true });
  }

  async function suspendDevice(userId, id, body) {
    const device = await db.get(`vpndev#${userId}`, id);
    if (!device) throw new VpnError(404, 'Device not found.');
    await db.set(device.pk, device.sk, { suspended: body.suspended === true });
    await syncUser(userId);
    return json(200, { id, suspended: body.suspended === true });
  }

  // ------------------------------------------------------------ hourly

  async function tick() {
    const at = clock();
    const passes = await db.scanRows('vpnpass');
    const users = new Set([...passes.map((p) => p.userId), ...(await db.query('vpnpeers')).map((p) => p.userId)]);
    let renewed = 0;
    let lapsed = 0;
    for (const pass of passes) {
      const decision = renewalFor(pass, await db.credit(pass.userId), at);
      if (decision === 'renew') {
        const credit = await db.spendCredit(pass.userId, PASS_CENTS);
        if (credit !== null) {
          // Carries on from when the old pass ended, so the hour's wait for this run isn't lost.
          const until = extendPass(pass.until, new Date(pass.until));
          await db.set(pass.pk, pass.sk, { until, updatedAt: at.toISOString() });
          await db.put({ pk: `vpnpay#${pass.userId}`, sk: `${at.toISOString()}#${randomBytes(3).toString('hex')}`, row: 'vpnpay', userId: pass.userId, cents: PASS_CENTS, until, kind: 'renew' });
          renewed += 1;
          continue;
        }
      }
      if (decision !== 'keep') {
        await db.set(pass.pk, pass.sk, { lapsed: true, updatedAt: at.toISOString() });
        lapsed += 1;
      }
    }
    for (const userId of users) await syncUser(userId);
    return { renewed, lapsed, checked: users.size };
  }

  // ------------------------------------------------------------ entry

  return async function handler(event) {
    if (event?.lyrcloudTask === 'vpn-tick') return tick();
    const method = event.requestContext?.http?.method;
    const path = event.requestContext?.http?.path || '';
    const raw = (event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body) || '';
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return error(400, 'The request body isn’t valid JSON.');
    }
    if (!body || typeof body !== 'object') body = {};
    try {
      if (path === '/vpn/node/join' && method === 'POST') return await joinNode(event, body);
      if (path === '/public/vpn/pair' && method === 'POST') return await collectPair(body);
      if (path === '/public/vpn/browser' && method === 'POST') return await browserTokens(body);
      if (path.startsWith('/vpn/node/')) {
        const node = await signedNode(event, raw);
        if (!node) return error(401, 'unauthorized');
        if (path === '/vpn/node/peers' && method === 'GET') return await nodePeers(node, event.queryStringParameters);
        if (path === '/vpn/node/usage' && method === 'POST') return await nodeUsage(node, body);
        return error(404, 'not_found');
      }

      const who = await caller(event);
      if (!who) return error(401, 'unauthorized');
      if (who.profile.disabled === true && who.role !== 'superadmin') return error(403, 'This account has been disabled.');

      if (path === '/admin/vpn' || path.startsWith('/admin/vpn/')) {
        if (!who.staff) return error(403, 'Admins only.');
        const parts = path.split('/').slice(3);
        if (path === '/admin/vpn' && method === 'GET') return await admin();
        if (path === '/admin/vpn/nodes' && method === 'POST') return await newNodeCode(who, body);
        if (parts[0] === 'nodes' && parts.length === 2 && method === 'DELETE') return await retireNode(who, parts[1]);
        if (parts[0] === 'users' && parts.length === 2 && method === 'PUT') return await suspendUser(parts[1], body);
        if (parts[0] === 'users' && parts[2] === 'devices' && parts.length === 4 && method === 'PUT') return await suspendDevice(parts[1], parts[3], body);
        return error(404, 'not_found');
      }

      if (!vpnOn && !who.staff) return error(404, 'Lyr VPN isn’t available yet.');
      if (path === '/vpn' && method === 'GET') return await overview(who);
      if (path === '/vpn/pass' && method === 'POST') return await buyPass(who);
      if (path === '/vpn/pass' && method === 'PUT') return await setAutoRenew(who, body);
      if (path === '/vpn/devices' && method === 'POST') return await addDevice(who, body);
      if (path === '/vpn/browser/pair' && method === 'POST') return await pairBrowser(who, body);
      const device = path.match(/^\/vpn\/devices\/([a-f0-9]{16})(\/config)?$/);
      if (device && !device[2] && method === 'DELETE') return await removeDevice(who, device[1]);
      if (device && device[2] && method === 'GET') return await deviceConfig(who, device[1], event.queryStringParameters?.node);
      return error(404, 'not_found');
    } catch (err) {
      if (err instanceof VpnError) return error(err.status, err.message);
      if (err instanceof RangeError) return error(503, err.message);
      console.error('VPN API failed', err);
      return error(500, 'Something went wrong. Please try again.');
    }
  };
}

// In Lambda: DynamoDB, the users table and the VPN_ON switch from the environment.
let lambdaHandler;
export const handler = async (event) => {
  if (!lambdaHandler) {
    const { dynamoDb } = await import('./dynamo-db.mjs');
    lambdaHandler = createVpnApi({ db: dynamoDb(process.env), vpnOn: process.env.VPN_ON === 'true', superAdminEmail: process.env.SUPER_ADMIN_EMAIL });
  }
  return lambdaHandler(event);
};
