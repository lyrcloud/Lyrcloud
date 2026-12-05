// Lyr VPN: the rules, the node agent's helpers, and the API end to end on the in-memory store.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import * as agent from '../../infra/vpn/lyr-vpn-agent.mjs';
import { createVpnApi } from './index.mjs';
import { memoryDb } from './memory-db.mjs';
import {
  accessFor, addressFor, cleanUsage, configText, extendPass, FAIR_USE_BYTES, nodeSignature, nodeSignatureOk, PASS_CENTS, PRIVATE_KEY_PLACEHOLDER,
  publicKeyError, renewalFor, slowFor, proxyToken, proxyTokenOk,
} from './vpn-rules.mjs';

const wgKey = () => generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
const T0 = new Date('2026-12-04T12:00:00.000Z');

// ---------------------------------------------------------------- rules

test('addresses: the same on every node, never the node’s own', () => {
  assert.deepEqual(addressFor(2), { ip4: '10.66.0.2', ip6: 'fd66::2' });
  assert.deepEqual(addressFor(258), { ip4: '10.66.1.2', ip6: 'fd66::102' });
  assert.deepEqual(addressFor(65534), { ip4: '10.66.255.254', ip6: 'fd66::fffe' });
  assert.throws(() => addressFor(1), /No VPN addresses left/);
  assert.throws(() => addressFor(65535), /No VPN addresses left/);
});

test('WireGuard public keys', () => {
  for (let i = 0; i < 20; i += 1) assert.equal(publicKeyError(wgKey()), null);
  assert.match(publicKeyError('abc'), /isn’t a WireGuard public key/);
  assert.match(publicKeyError(`${'A'.repeat(42)}B=`), /isn’t/); // not 32 bytes exactly
});

test('who may connect: staff, Scale and Enterprise plans, or a running pass', () => {
  const pass = { until: '2026-12-10T00:00:00.000Z' };
  assert.equal(accessFor({ staff: true, plan: 'launch', at: T0 }), 'staff');
  assert.equal(accessFor({ plan: 'scale', at: T0 }), 'plan');
  assert.equal(accessFor({ plan: 'launch', pass, at: T0 }), 'pass');
  assert.equal(accessFor({ plan: 'launch', pass, at: new Date('2026-12-11') }), null);
  assert.equal(accessFor({ plan: 'launch', at: T0 }), null);
  assert.equal(accessFor({ staff: true, pass: { suspended: true }, at: T0 }), null);
  assert.equal(slowFor('pass', FAIR_USE_BYTES + 1), true);
  assert.equal(slowFor('pass', FAIR_USE_BYTES), false);
  assert.equal(slowFor('staff', FAIR_USE_BYTES * 5), false);
});

test('passes: 30 days, added on top of a running one; renew from credit or lapse', () => {
  assert.equal(extendPass(null, T0), '2027-01-03T12:00:00.000Z');
  assert.equal(extendPass('2026-12-10T12:00:00.000Z', T0), '2027-01-09T12:00:00.000Z');
  const ended = { until: '2026-12-04T11:00:00.000Z', autoRenew: true };
  assert.equal(renewalFor(ended, PASS_CENTS, T0), 'renew');
  assert.equal(renewalFor(ended, PASS_CENTS - 1, T0), 'lapse');
  assert.equal(renewalFor({ ...ended, autoRenew: false }, 5000, T0), 'lapse');
  assert.equal(renewalFor({ ...ended, lapsed: true }, 5000, T0), 'keep');
  assert.equal(renewalFor({ until: '2026-12-05T00:00:00.000Z', autoRenew: true }, 5000, T0), 'keep');
});

test('config: the browser fills in the private key; IPv6 endpoints are bracketed', () => {
  const device = { name: 'Phone', ip4: '10.66.0.2', ip6: 'fd66::2' };
  const text = configText(device, { id: 'de-1', country: 'de', publicKey: 'NODEKEY=', endpoint: '203.0.113.5' });
  assert.match(text, new RegExp(`PrivateKey = ${PRIVATE_KEY_PLACEHOLDER.replace(/[{}]/g, '\\$&')}`));
  assert.match(text, /Address = 10\.66\.0\.2\/32, fd66::2\/128/);
  assert.match(text, /DNS = 10\.66\.0\.1, fd66::1/);
  assert.match(text, /Endpoint = 203\.0\.113\.5:51820/);
  assert.match(text, /AllowedIPs = 0\.0\.0\.0\/0, ::\/0/);
  assert.match(configText(device, { id: 'de-1', country: 'de', publicKey: 'K=', endpoint: '2001:db8::5' }), /Endpoint = \[2001:db8::5\]:51820/);
});

test('node signatures: the agent and the API agree; old, tampered or foreign requests fail', () => {
  const now = T0.getTime();
  const sig = agent.nodeSignature('s3cret', 'POST', '/vpn/node/usage', String(now), '{"usage":[]}');
  assert.equal(sig, nodeSignature('s3cret', 'POST', '/vpn/node/usage', String(now), '{"usage":[]}'));
  assert.ok(nodeSignatureOk('s3cret', sig, 'POST', '/vpn/node/usage', String(now), '{"usage":[]}', now + 1000));
  assert.ok(!nodeSignatureOk('s3cret', sig, 'POST', '/vpn/node/usage', String(now), '{"usage":[1]}', now));
  assert.ok(!nodeSignatureOk('s3cret', sig, 'GET', '/vpn/node/usage', String(now), '{"usage":[]}', now));
  assert.ok(!nodeSignatureOk('other', sig, 'POST', '/vpn/node/usage', String(now), '{"usage":[]}', now));
  assert.ok(!nodeSignatureOk('s3cret', sig, 'POST', '/vpn/node/usage', String(now), '{"usage":[]}', now + 6 * 60_000));
  assert.ok(!nodeSignatureOk('s3cret', 'zz', 'POST', '/vpn/node/usage', String(now), '', now));
});

test('agent: reads wg transfer counters, counts bytes since last time, survives a restart', () => {
  const before = agent.parseTransfer('KEY1\t100\t50\nKEY2\t10\t10\nKEYX\t5\t5\n');
  const now = agent.parseTransfer('KEY1\t300\t80\nKEY2\t4\t1\nKEY3\t9\t9\n');
  assert.deepEqual(agent.usageSince(before, now, { KEY1: 'dev1', KEY2: 'dev2', KEY3: 'dev3' }), [{ id: 'dev1', rx: 200, tx: 30 }, { id: 'dev2', rx: 4, tx: 1 }]);
  const conf = agent.wgConfig('PRIV=', [{ publicKey: 'PUB=', ip4: '10.66.0.2', ip6: 'fd66::2' }]);
  assert.match(conf, /\[Peer\]\nPublicKey = PUB=\nAllowedIPs = 10\.66\.0\.2\/32, fd66::2\/128/);
  assert.doesNotMatch(conf, /Endpoint/);
});

test('usage reports: bad rows are dropped', () => {
  assert.deepEqual(cleanUsage([{ id: 'abcdef0123456789', rx: 5, tx: 0 }, { id: 'x', rx: 1, tx: 1 }, { id: 'abcdef0123456789', rx: -1, tx: 2 }, { id: 'abcdef0123456789', rx: 0, tx: 0 }, null]), [{ id: 'abcdef0123456789', rx: 5, tx: 0 }]);
  assert.deepEqual(cleanUsage('nope'), []);
});

// ---------------------------------------------------------------- API

const SUPER = { userId: 'u-super', email: 'lyrclouds@gmail.com', provider: 'GoogleOIDC' };
const ALICE = { userId: 'u-alice', email: 'alice@example.com', plan: 'launch' };
const BOB = { userId: 'u-bob', email: 'bob@example.com', plan: 'scale' };

function world({ vpnOn = true, credit = {} } = {}) {
  const db = memoryDb({ users: { [SUPER.userId]: SUPER, [ALICE.userId]: ALICE, [BOB.userId]: BOB }, credit });
  let now = new Date(T0);
  const api = createVpnApi({ db, vpnOn, now: () => now });
  const call = async (user, method, path, body, query) => {
    const res = await api({ requestContext: { http: { method, path, sourceIp: '203.0.113.9' }, authorizer: user ? { jwt: { claims: { sub: user.userId } } } : undefined }, body: body === undefined ? undefined : JSON.stringify(body), queryStringParameters: query });
    return { status: res.statusCode, ...JSON.parse(res.body) };
  };
  const node = async (n, method, path, body, query) => {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const time = String(now.getTime());
    const res = await api({ requestContext: { http: { method, path } }, headers: { 'x-lyr-node': n.nodeId, 'x-lyr-time': time, 'x-lyr-sig': nodeSignature(n.secret, method, path, time, raw) }, body: raw || undefined, queryStringParameters: query });
    return { status: res.statusCode, ...JSON.parse(res.body) };
  };
  const addNode = async (country = 'de', certSha256 = undefined) => {
    const { code } = await call(SUPER, 'POST', '/admin/vpn/nodes', { country });
    return call(null, 'POST', '/vpn/node/join', { code, publicKey: wgKey(), certSha256 });
  };
  return { db, call, node, addNode, tick: () => api({ lyrcloudTask: 'vpn-tick' }), setNow: (d) => { now = new Date(d); } };
}

test('switched off: only staff can use it, and node routes still need a signature', async () => {
  const w = world({ vpnOn: false });
  assert.equal((await w.call(ALICE, 'GET', '/vpn')).status, 404);
  assert.equal((await w.call(SUPER, 'GET', '/vpn')).status, 200);
  assert.equal((await w.call(null, 'GET', '/vpn')).status, 401);
  assert.equal((await w.node({ nodeId: 'de-1', secret: 'x' }, 'GET', '/vpn/node/peers')).status, 401);
  assert.equal((await w.call(ALICE, 'GET', '/admin/vpn')).status, 403);
});

test('joining a node: one-use code from the super admin, address from the request', async () => {
  const w = world();
  assert.equal((await w.call(BOB, 'POST', '/admin/vpn/nodes', { country: 'de' })).status, 403);
  assert.equal((await w.call(SUPER, 'POST', '/admin/vpn/nodes', { country: 'xx' })).status, 400);
  const { code } = await w.call(SUPER, 'POST', '/admin/vpn/nodes', { country: 'de' });
  const joined = await w.call(null, 'POST', '/vpn/node/join', { code, publicKey: wgKey() });
  assert.deepEqual([joined.status, joined.nodeId, joined.endpoint], [200, 'de-1', '203.0.113.9']);
  assert.match(joined.secret, /^[0-9a-f]{64}$/);
  assert.equal((await w.call(null, 'POST', '/vpn/node/join', { code, publicKey: wgKey() })).status, 403); // used up
  assert.equal((await w.addNode('de')).nodeId, 'de-2');
  const expired = await w.call(SUPER, 'POST', '/admin/vpn/nodes', { country: 'sg' });
  w.setNow('2026-12-05T13:00:00.000Z');
  assert.equal((await w.call(null, 'POST', '/vpn/node/join', { code: expired.code, publicKey: wgKey() })).status, 403);
  const view = await w.call(SUPER, 'GET', '/admin/vpn');
  assert.deepEqual(view.nodes.map((n) => n.id), ['de-1', 'de-2']);
  assert.ok(!JSON.stringify(view).includes(joined.secret));
});

test('a Launch user buys a pass from credit, adds a device, and it reaches the node', async () => {
  const w = world({ credit: { [ALICE.userId]: 600 } });
  const n = await w.addNode('de');
  const key = wgKey();

  // Without a pass the device is saved but not on any node yet.
  const added = await w.call(ALICE, 'POST', '/vpn/devices', { name: 'Laptop', publicKey: key });
  assert.deepEqual([added.status, added.connected, added.device.ip4], [200, false, '10.66.0.2']);
  let peers = await w.node(n, 'GET', '/vpn/node/peers');
  assert.deepEqual(peers.peers, []);

  const bought = await w.call(ALICE, 'POST', '/vpn/pass');
  assert.deepEqual([bought.status, bought.credit, bought.until], [200, 101, '2027-01-03T12:00:00.000Z']);
  assert.equal((await w.call(ALICE, 'POST', '/vpn/pass')).status, 402); // $1.01 left
  peers = await w.node(n, 'GET', '/vpn/node/peers');
  assert.deepEqual(peers.peers, [{ id: added.device.id, publicKey: key, ip4: '10.66.0.2', ip6: 'fd66::2', slow: false }]);
  assert.deepEqual(await w.node(n, 'GET', '/vpn/node/peers', undefined, { version: String(peers.version) }), { status: 200, version: peers.version, unchanged: true });

  // The same key can't be a second device; names are checked.
  assert.equal((await w.call(BOB, 'POST', '/vpn/devices', { name: 'Other', publicKey: key })).status, 409);
  assert.equal((await w.call(ALICE, 'POST', '/vpn/devices', { name: '', publicKey: wgKey() })).status, 400);

  const cfg = await w.call(ALICE, 'GET', `/vpn/devices/${added.device.id}/config`, undefined, { node: 'de-1' });
  assert.match(cfg.config, /Endpoint = 203\.0\.113\.9:51820/);
  assert.equal((await w.call(BOB, 'GET', `/vpn/devices/${added.device.id}/config`)).status, 404); // not Bob's

  const view = await w.call(ALICE, 'GET', '/vpn');
  assert.deepEqual([view.access, view.pass.daysLeft, view.devices.length, view.nodes[0].online, view.credit], ['pass', 30, 1, true, 101]);

  // Removing it takes it off the node and frees the key.
  assert.equal((await w.call(ALICE, 'DELETE', `/vpn/devices/${added.device.id}`)).status, 200);
  assert.deepEqual((await w.node(n, 'GET', '/vpn/node/peers')).peers, []);
  assert.equal((await w.call(BOB, 'POST', '/vpn/devices', { name: 'Other', publicKey: key })).status, 200);
});

test('Scale includes the VPN; device limit; usage counts and slows past fair use', async () => {
  const w = world();
  const n = await w.addNode('fi');
  assert.equal((await w.call(BOB, 'POST', '/vpn/pass')).status, 400); // already included
  const devices = [];
  for (let i = 0; i < 5; i += 1) devices.push((await w.call(BOB, 'POST', '/vpn/devices', { name: `Device ${i}`, publicKey: wgKey() })).device);
  assert.equal((await w.call(BOB, 'POST', '/vpn/devices', { name: 'Sixth', publicKey: wgKey() })).status, 409);
  assert.equal((await w.node(n, 'GET', '/vpn/node/peers')).peers.length, 5);

  const half = FAIR_USE_BYTES / 2;
  await w.node(n, 'POST', '/vpn/node/usage', { usage: [{ id: devices[0].id, rx: half, tx: 0 }, { id: 'ffffffffffffffff', rx: 9, tx: 9 }], load: { cpu: 0.4, peers: 5, mbps: 120 } });
  assert.equal((await w.call(BOB, 'GET', '/vpn')).monthBytes, half);
  assert.ok((await w.node(n, 'GET', '/vpn/node/peers')).peers.every((p) => !p.slow));
  await w.node(n, 'POST', '/vpn/node/usage', { usage: [{ id: devices[1].id, rx: half, tx: 1 }] });
  assert.ok((await w.node(n, 'GET', '/vpn/node/peers')).peers.every((p) => p.slow));
  const view = await w.call(BOB, 'GET', '/vpn');
  assert.equal(view.slow, true);
  const admin = await w.call(SUPER, 'GET', '/admin/vpn');
  assert.deepEqual(admin.topUsers, [{ userId: BOB.userId, bytes: FAIR_USE_BYTES + 1 }]);
  assert.deepEqual(admin.nodes[0].load, { cpu: 0.4, peers: 5, mbps: 120 });

  // A new month starts at full speed again (the hourly run re-checks).
  w.setNow('2027-01-01T00:30:00.000Z');
  await w.tick();
  assert.ok((await w.node(n, 'GET', '/vpn/node/peers')).peers.every((p) => !p.slow));
});

test('hourly run: renews from credit, otherwise the pass lapses and devices drop off', async () => {
  const w = world({ credit: { [ALICE.userId]: PASS_CENTS * 2 } });
  const n = await w.addNode('us');
  await w.call(ALICE, 'POST', '/vpn/pass');
  await w.call(ALICE, 'POST', '/vpn/devices', { name: 'Phone', publicKey: wgKey() });

  w.setNow('2027-01-03T12:30:00.000Z');
  assert.deepEqual(await w.tick(), { renewed: 1, lapsed: 0, checked: 1 });
  assert.equal((await w.call(ALICE, 'GET', '/vpn')).pass.until, '2027-02-02T12:00:00.000Z');
  assert.equal(w.db.creditOf[ALICE.userId], 0);

  w.setNow('2027-02-02T12:30:00.000Z');
  assert.deepEqual(await w.tick(), { renewed: 0, lapsed: 1, checked: 1 });
  assert.deepEqual((await w.node(n, 'GET', '/vpn/node/peers')).peers, []);
  const view = await w.call(ALICE, 'GET', '/vpn');
  assert.deepEqual([view.access, view.pass.active], [null, false]);
});

test('staff can suspend a person or a device; retired nodes can’t sign in', async () => {
  const w = world();
  const n = await w.addNode('sg');
  const dev = (await w.call(BOB, 'POST', '/vpn/devices', { name: 'Tablet', publicKey: wgKey() })).device;
  await w.call(BOB, 'POST', '/vpn/devices', { name: 'Phone', publicKey: wgKey() });
  assert.equal((await w.node(n, 'GET', '/vpn/node/peers')).peers.length, 2);

  await w.call(SUPER, 'PUT', `/admin/vpn/users/${BOB.userId}/devices/${dev.id}`, { suspended: true });
  assert.equal((await w.node(n, 'GET', '/vpn/node/peers')).peers.length, 1);
  await w.call(SUPER, 'PUT', `/admin/vpn/users/${BOB.userId}`, { suspended: true });
  assert.equal((await w.node(n, 'GET', '/vpn/node/peers')).peers.length, 0);
  assert.equal((await w.call(BOB, 'GET', '/vpn')).suspended, true);
  await w.call(SUPER, 'PUT', `/admin/vpn/users/${BOB.userId}`, { suspended: false });
  assert.equal((await w.node(n, 'GET', '/vpn/node/peers')).peers.length, 1);

  await w.call(SUPER, 'DELETE', `/admin/vpn/nodes/${n.nodeId}`);
  assert.equal((await w.node(n, 'GET', '/vpn/node/peers')).status, 401);
  assert.deepEqual((await w.call(BOB, 'GET', '/vpn')).nodes, []);
});

// ---------------------------------------------------------------- Lyr Browser

const FP = Array.from({ length: 32 }, (_, i) => (i * 7 % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');

test('proxy tokens: one node, one browser, until they expire', () => {
  const t = proxyToken('node-secret', 'abcdef0123456789', T0.getTime() + 1000);
  assert.ok(proxyTokenOk('node-secret', 'abcdef0123456789', t, T0.getTime()));
  assert.ok(!proxyTokenOk('node-secret', 'abcdef0123456789', t, T0.getTime() + 2000), 'expired');
  assert.ok(!proxyTokenOk('other-node', 'abcdef0123456789', t, T0.getTime()), 'another node');
  assert.ok(!proxyTokenOk('node-secret', 'ffffffffffffffff', t, T0.getTime()), 'another browser');
  assert.ok(!proxyTokenOk('node-secret', 'abcdef0123456789', 'junk', T0.getTime()));
  assert.ok(!proxyTokenOk('node-secret', 'abcdef0123456789', `${T0.getTime() + 1000}.${'0'.repeat(64)}`, T0.getTime()));
});

test('Lyr Browser: pairs once, gets proxy tokens per node, loses them with the pass', async () => {
  const w = world({ credit: { [ALICE.userId]: PASS_CENTS } });
  const n = await w.addNode('de', FP);
  await w.addNode('fi'); // an older node without the proxy: not offered to browsers
  const pair = 'p'.repeat(43);

  assert.equal((await w.call(null, 'POST', '/public/vpn/pair', { pair })).status, 202); // not linked yet
  assert.equal((await w.call(ALICE, 'POST', '/vpn/browser/pair', { pair: 'short' })).status, 400);
  const linked = await w.call(ALICE, 'POST', '/vpn/browser/pair', { pair, name: 'Lyr Browser on Linux' });
  assert.deepEqual([linked.status, linked.device.kind, linked.device.name, linked.connected], [200, 'browser', 'Lyr Browser on Linux', false]);
  assert.equal((await w.call(BOB, 'POST', '/vpn/browser/pair', { pair })).status, 409); // a code links once

  const creds = await w.call(null, 'POST', '/public/vpn/pair', { pair });
  assert.deepEqual([creds.status, creds.userId, creds.deviceId], [200, ALICE.userId, linked.device.id]);
  assert.equal((await w.call(null, 'POST', '/public/vpn/pair', { pair })).status, 202); // collected once
  const ask = { userId: creds.userId, deviceId: creds.deviceId, key: creds.key };

  // No pass yet: no tokens.
  assert.equal((await w.call(null, 'POST', '/public/vpn/browser', ask)).status, 402);
  await w.call(ALICE, 'POST', '/vpn/pass');
  const got = await w.call(null, 'POST', '/public/vpn/browser', ask);
  assert.equal(got.status, 200);
  assert.deepEqual(got.nodes.map((x) => [x.id, x.proxy]), [['de-1', { host: '203.0.113.9', port: 443, certSha256: FP }]]);
  const secret = [...w.db.rows.values()].find((r) => r.row === 'vpnnode' && r.id === 'de-1').secret;
  assert.ok(proxyTokenOk(secret, creds.deviceId, got.nodes[0].token, T0.getTime()));
  assert.equal(got.nodes[0].secret, undefined);
  assert.equal((await w.call(null, 'POST', '/public/vpn/browser', { ...ask, key: 'wrong' })).status, 401);

  // The node lets it through the proxy, not WireGuard.
  const peers = await w.node(n, 'GET', '/vpn/node/peers');
  assert.deepEqual([peers.peers, peers.proxies], [[], [{ id: creds.deviceId, slow: false }]]);
  assert.equal((await w.call(ALICE, 'GET', `/vpn/devices/${creds.deviceId}/config`)).status, 400);

  // Pass over: the node drops it and no new tokens.
  w.setNow('2027-01-04T00:00:00.000Z');
  await w.tick();
  assert.deepEqual((await w.node(n, 'GET', '/vpn/node/peers')).proxies, []);
  assert.equal((await w.call(null, 'POST', '/public/vpn/browser', ask)).status, 402);

  // Removing the browser unlinks it for good.
  await w.call(ALICE, 'DELETE', `/vpn/devices/${creds.deviceId}`);
  assert.equal((await w.call(null, 'POST', '/public/vpn/browser', ask)).status, 401);
});

test('pairing codes expire after 10 minutes; nodes can report their proxy certificate later', async () => {
  const w = world();
  const n = await w.addNode('sg');
  const pair = 'q'.repeat(40);
  await w.call(BOB, 'POST', '/vpn/browser/pair', { pair });
  w.setNow('2026-12-04T12:11:00.000Z');
  assert.equal((await w.call(null, 'POST', '/public/vpn/pair', { pair })).status, 410);
  await w.node(n, 'POST', '/vpn/node/usage', { usage: [], certSha256: FP });
  assert.deepEqual((await w.call(BOB, 'GET', '/vpn')).nodes[0].proxy, { host: '203.0.113.9', port: 443, certSha256: FP });
});

test('node proxy: token checks agree with the API, private targets are refused', () => {
  const exp = T0.getTime() + 60_000;
  const token = proxyToken('s', 'abcdef0123456789', exp);
  assert.ok(agent.proxyTokenOk('s', 'abcdef0123456789', token, T0.getTime()));
  assert.ok(!agent.proxyTokenOk('s', 'abcdef0123456789', token, exp + 1));
  assert.ok(!agent.proxyTokenOk('x', 'abcdef0123456789', token, T0.getTime()));
  const basic = (u) => `Basic ${Buffer.from(u).toString('base64')}`;
  assert.deepEqual(agent.proxyCredentials(basic(`abcdef0123456789:${token}`)), { id: 'abcdef0123456789', token });
  assert.equal(agent.proxyCredentials(basic('nope:x')), null);
  assert.equal(agent.proxyCredentials('Bearer x'), null);
  for (const [ip, port] of [['127.0.0.1', 443], ['10.66.0.1', 53], ['192.168.1.1', 80], ['172.20.0.1', 80], ['169.254.169.254', 80], ['100.64.0.1', 80], ['::1', 443], ['fd66::1', 53], ['fe80::1', 80], ['::ffff:127.0.0.1', 80], ['93.184.216.34', 25], ['224.0.0.1', 80], ['not-an-ip', 80]]) assert.ok(agent.blockedTarget(ip, port), `${ip}:${port}`);
  for (const [ip, port] of [['93.184.216.34', 443], ['1.1.1.1', 80], ['2606:4700::1111', 443], ['172.32.0.1', 443]]) assert.ok(!agent.blockedTarget(ip, port), `${ip}:${port}`);
});

test('node proxy end to end: TLS, signed-in browsers only, bytes counted per device', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const tls = await import('node:tls');
  const net = await import('node:net');
  const dir = mkdtempSync(join(tmpdir(), 'lyr-proxy-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-keyout', join(dir, 'k'), '-out', join(dir, 'c'), '-subj', '/CN=test'], { stdio: 'pipe' });
  const echo = net.createServer((s) => s.on('data', (d) => s.write(`echo:${d}`)));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const id = 'abcdef0123456789';
  const allowed = new Map([[id, { slow: false }]]);
  const server = agent.createProxyServer({ secret: 'node-secret', key: readFileSync(join(dir, 'k')), cert: readFileSync(join(dir, 'c')), allowed, isBlocked: (ip, port) => port === 25 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const ask = (target, user) => new Promise((ok) => {
    const s = tls.connect({ port: server.address().port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
      s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${user ? `Proxy-Authorization: Basic ${Buffer.from(user).toString('base64')}\r\n` : ''}\r\n`);
    });
    let got = '';
    s.on('data', (d) => {
      got += d;
      if (got.startsWith('HTTP/1.1 200') && got.endsWith('\r\n\r\n')) s.write('hi');
      if (got.includes('echo:hi')) s.end();
    });
    s.on('close', () => ok(got));
    s.on('error', () => ok(got));
    setTimeout(() => s.destroy(), 2000);
  });
  try {
    const target = `127.0.0.1:${echo.address().port}`;
    const good = `${id}:${proxyToken('node-secret', id, Date.now() + 60_000)}`;
    const ok = await ask(target, good);
    assert.match(ok, /^HTTP\/1\.1 200 Connection Established/);
    assert.match(ok, /echo:hi/);
    assert.match(await ask(target, null), /^HTTP\/1\.1 407/);
    assert.match(await ask(target, `${id}:${proxyToken('other-node', id, Date.now() + 60_000)}`), /^HTTP\/1\.1 407/);
    assert.match(await ask(target, `ffffffffffffffff:${proxyToken('node-secret', 'ffffffffffffffff', Date.now() + 60_000)}`), /^HTTP\/1\.1 407/); // not on this node's list
    assert.match(await ask('127.0.0.1:25', good), /^HTTP\/1\.1 403/);
    await new Promise((r) => setTimeout(r, 100));
    const usage = agent.takeProxyUsage();
    assert.equal(usage.length, 1);
    assert.equal(usage[0].id, id);
    assert.ok(usage[0].rx >= 7 && usage[0].tx >= 2, JSON.stringify(usage));
  } finally {
    server.close();
    echo.close();
  }
});
