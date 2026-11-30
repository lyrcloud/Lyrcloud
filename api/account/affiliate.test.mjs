// The Lyr affiliate and partner program: rules, routes and the commission ledger, with an in-memory DynamoDB.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { recordSale, reverseSale } from './affiliate-ledger.mjs';
import {
  balances, claimRefusal, cleanApplication, cleanPayoutMethod, cleanSettings, commissionFor, effectiveSettings, normalizeCode, payable,
} from './affiliate-rules.mjs';
import { affiliateRoutes } from './affiliates.mjs';

// ---------------------------------------------------------------- a small DynamoDB

let rows;
const keyOf = (k) => `${k.pk}|${k.sk}`;
function holds(item, expr, names = {}, values = {}) {
  if (!expr) return true;
  return expr.split(' AND ').every((part) => {
    const missing = part.match(/^attribute_not_exists\((\S+)\)$/);
    if (missing) return !item || item[names[missing[1]] || missing[1]] === undefined;
    const [field, token] = part.split(' = ');
    return item && item[names[field] || field] === values[token];
  });
}
function applyUpdate(item, { UpdateExpression, ExpressionAttributeNames: names = {}, ExpressionAttributeValues: values = {} }) {
  for (const [, clause, body] of UpdateExpression.matchAll(/(SET|REMOVE|ADD) (.*?)(?= (?:SET|REMOVE|ADD) |$)/g)) {
    for (const part of body.split(', ')) {
      if (clause === 'SET') {
        const [field, token] = part.split(' = ');
        item[names[field] || field] = structuredClone(values[token]);
      } else if (clause === 'REMOVE') delete item[names[part] || part];
      else {
        const [field, token] = part.split(' ');
        item[names[field] || field] = (item[names[field] || field] || 0) + values[token];
      }
    }
  }
}
const failure = (name) => Object.assign(new Error(name), { name });
function write(op) {
  if (op.Put) {
    const at = keyOf(op.Put.Item);
    if (!holds(rows.get(at), op.Put.ConditionExpression, op.Put.ExpressionAttributeNames, op.Put.ExpressionAttributeValues)) return false;
    return () => rows.set(at, structuredClone(op.Put.Item));
  }
  const u = op.Update;
  const at = keyOf(u.Key);
  if (!holds(rows.get(at), u.ConditionExpression, u.ExpressionAttributeNames, u.ExpressionAttributeValues)) return false;
  return () => {
    const item = rows.get(at) || { ...u.Key };
    applyUpdate(item, u);
    rows.set(at, item);
  };
}
const ddb = {
  async send(command) {
    const name = command.constructor.name;
    const input = command.input;
    if (name === 'GetCommand') return { Item: structuredClone(rows.get(keyOf(input.Key))) };
    if (name === 'QueryCommand') return { Items: [...rows.values()].filter((r) => r.pk === input.ExpressionAttributeValues[':pk']).map((r) => structuredClone(r)) };
    if (name === 'ScanCommand') return { Items: [...rows.values()].map((r) => structuredClone(r)) };
    if (name === 'PutCommand' || name === 'UpdateCommand') {
      const apply = write(name === 'PutCommand' ? { Put: input } : { Update: input });
      if (!apply) throw failure('ConditionalCheckFailedException');
      return apply();
    }
    if (name === 'TransactWriteCommand') {
      const applies = input.TransactItems.map(write);
      if (applies.some((a) => !a)) throw failure('TransactionCanceledException');
      applies.forEach((a) => a());
      return {};
    }
    throw new Error(`unexpected ${name}`);
  },
};

const json = (statusCode, body) => ({ statusCode, body });
const error = (statusCode, message) => ({ statusCode, body: { error: message } });
const mails = [];
let createdAt;
const routes = affiliateRoutes({
  ddb, table: 'aff', json, error, parseBody: (event) => event.body, isStaff: (r) => r === 'admin' || r === 'superadmin',
  accountCreatedAt: async () => createdAt, notify: async (to, subject) => mails.push([to, subject]), superAdminEmail: 'boss@example.com',
});
const call = (caller, method, path, body, role = 'user') => routes.route({ body }, method, path, caller, role);

const ANA = { userId: 'ana', email: 'ana@example.com', name: 'Ana Ray' };
const BEN = { userId: 'ben', email: 'ben@example.com' };
const BOSS = { userId: 'boss', email: 'boss@example.com' };

beforeEach(() => {
  rows = new Map();
  mails.length = 0;
  createdAt = new Date().toISOString();
});

// ---------------------------------------------------------------- rules

test('settings fall back to defaults and changes are checked', () => {
  const s = effectiveSettings({ rates: { 'lyrsoft-plan': 'x', 'lyrcloud-plan': 30 }, holdDays: 999 });
  assert.equal(s.rates['lyrsoft-plan'], 20);
  assert.equal(s.rates['lyrcloud-plan'], 30);
  assert.equal(s.holdDays, 30);
  assert.equal(cleanSettings({ rates: { 'lyrcloud-domain': 95 } })[1], 'lyrcloud-domain must be 0–90%.');
  assert.equal(cleanSettings({ enabled: false, minPayoutCents: 2500 })[0].minPayoutCents, 2500);
  assert.equal(cleanSettings({ enabled: 'no' })[1], 'enabled is true or false.');
});

test('codes, claims and applications', () => {
  assert.equal(normalizeCode(' ana-2026 '), 'ANA-2026');
  assert.equal(normalizeCode('a'), null);
  assert.equal(normalizeCode('<script>'), null);
  const settings = effectiveSettings();
  const now = new Date('2026-11-30T00:00:00Z');
  const affiliate = { userId: 'ana', status: 'active' };
  assert.equal(claimRefusal({ customerId: 'ben', accountCreatedAt: '2026-11-29T00:00:00Z', affiliate, settings, now }), null);
  assert.match(claimRefusal({ customerId: 'ana', accountCreatedAt: '2026-11-29T00:00:00Z', affiliate, settings, now }), /yourself/);
  assert.match(claimRefusal({ customerId: 'ben', accountCreatedAt: '2026-09-01T00:00:00Z', affiliate, settings, now }), /new Lyr accounts/);
  assert.match(claimRefusal({ customerId: 'ben', accountCreatedAt: '2026-11-29T00:00:00Z', affiliate: { ...affiliate, status: 'suspended' }, settings, now }), /isn’t valid/);
  assert.equal(cleanApplication({ company: 'Acme', website: 'acme.io', country: 'us', type: 'agency', about: 'We build sites for 40 clients a year.' })[0].website, 'https://acme.io');
  assert.match(cleanApplication({ company: 'Acme', website: 'acme.io', country: 'US', type: 'spy', about: 'x'.repeat(30) })[1], /kind of partner/);
  assert.equal(cleanPayoutMethod({ method: 'paypal', details: 'nope' })[1], 'Enter the email address of your PayPal account.');
  assert.deepEqual(cleanPayoutMethod({ method: 'lyrpay', details: '' })[0], { method: 'lyrpay', details: '' });
});

test('domains earn on the margin, plans on the price; partners get their tier bonus; the window ends', () => {
  const settings = effectiveSettings();
  const referral = { at: '2026-01-01T00:00:00Z' };
  const affiliate = { userId: 'ana', status: 'active' };
  const domain = commissionFor({ sale: { source: 'lyrcloud-domain', saleCents: 1500, costCents: 1000, paidAt: '2026-02-01T00:00:00Z' }, referral, affiliate, settings });
  assert.equal(domain.baseCents, 500);
  assert.equal(domain.commissionCents, 100);
  assert.equal(domain.availableAt, '2026-03-03T00:00:00.000Z');
  const gold = { ...affiliate, partner: { status: 'approved', tier: 'gold' } };
  assert.equal(commissionFor({ sale: { source: 'lyrsoft-plan', saleCents: 4900, paidAt: '2026-02-01T00:00:00Z' }, referral, affiliate: gold, settings }).commissionCents, 1470);
  assert.equal(commissionFor({ sale: { source: 'lyrsoft-plan', saleCents: 4900, paidAt: '2027-01-02T00:00:00Z' }, referral, affiliate, settings }), null);
  assert.equal(commissionFor({ sale: { source: 'lyrcloud-domain', saleCents: 900, costCents: 1000, paidAt: '2026-02-01T00:00:00Z' }, referral, affiliate, settings }), null);
});

test('balances split held, available, requested and paid', () => {
  const now = new Date('2026-06-01T00:00:00Z');
  const list = [
    { status: 'pending', commissionCents: 500, availableAt: '2026-05-01T00:00:00Z' },
    { status: 'pending', commissionCents: 300, availableAt: '2026-07-01T00:00:00Z' },
    { status: 'pending', commissionCents: -100, availableAt: '2026-06-01T00:00:00Z' },
    { status: 'pending', commissionCents: 200, availableAt: '2026-04-01T00:00:00Z', payoutId: 'p' },
    { status: 'paid', commissionCents: 700, availableAt: '2026-01-01T00:00:00Z' },
    { status: 'reversed', commissionCents: 900, availableAt: '2026-01-01T00:00:00Z' },
  ];
  assert.equal(payable(list, now).length, 2);
  assert.deepEqual(balances(list, now), { pendingCents: 300, availableCents: 400, requestedCents: 200, paidCents: 700, lifetimeCents: 1700 });
});

// ---------------------------------------------------------------- routes and ledger

test('a referred customer’s payments earn commission, refunds take it back, payouts settle it', async () => {
  const mine = await call(ANA, 'GET', '/affiliate');
  assert.equal(mine.statusCode, 200);
  const code = mine.body.code;
  assert.match(code, /^[A-Z0-9]{8}$/);
  assert.equal(mine.body.links.lyrsoft, `https://lyrsoft.com/?ref=${code}`);

  assert.equal((await call(ANA, 'POST', '/affiliate/claim', { code })).statusCode, 400); // yourself
  assert.equal((await call(BEN, 'POST', '/affiliate/claim', { code: 'NOPE1234' })).statusCode, 400);
  assert.equal((await call(BEN, 'POST', '/affiliate/claim', { code: code.toLowerCase(), site: 'lyrsoft' })).statusCode, 201);
  assert.equal((await call(BEN, 'POST', '/affiliate/claim', { code })).statusCode, 409);

  // Ben buys a Lyrsoft plan and a domain; the domain is then refunded.
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  assert.equal((await recordSale(ddb, 'aff', { source: 'lyrsoft-plan', orderId: 'o1', customerId: 'ben', saleCents: 49000, paidAt: old })).commissionCents, 9800);
  assert.equal(await recordSale(ddb, 'aff', { source: 'lyrsoft-plan', orderId: 'o1', customerId: 'ben', saleCents: 49000, paidAt: old }), null); // once
  await recordSale(ddb, 'aff', { source: 'lyrcloud-domain', orderId: 'd1', customerId: 'ben', saleCents: 2000, costCents: 1000 });
  assert.equal(await recordSale(ddb, 'aff', { source: 'lyrcloud-plan', orderId: 'x', customerId: 'carl', saleCents: 2900 }), null); // not referred
  assert.equal(await reverseSale(ddb, 'aff', { source: 'lyrcloud-domain', orderId: 'd1', customerId: 'ben' }), 'reversed');

  let summary = (await call(ANA, 'GET', '/affiliate')).body;
  assert.equal(summary.balances.availableCents, 9800);
  assert.equal(summary.referrals.count, 1);
  assert.equal(summary.referrals.recent[0].who, 'be•@example.com');
  assert.equal(summary.commissions.find((c) => c.orderId === 'd1').status, 'reversed');
  assert.equal(summary.commissions[0].customerId, undefined);

  assert.equal((await call(ANA, 'POST', '/affiliate/payouts')).statusCode, 400); // no payout method yet
  assert.equal((await call(ANA, 'PUT', '/affiliate/payout-method', { method: 'paypal', details: 'ana@pay.example' })).statusCode, 200);
  summary = (await call(ANA, 'POST', '/affiliate/payouts')).body;
  assert.equal(summary.balances.requestedCents, 9800);
  assert.deepEqual(mails.at(-1), ['boss@example.com', 'Affiliate payout requested: $98.00']);
  assert.equal((await call(ANA, 'POST', '/affiliate/payouts')).statusCode, 409);

  const admin = (await call(BOSS, 'GET', '/admin/affiliates', undefined, 'admin')).body;
  assert.equal(admin.affiliates[0].balances.requestedCents, 9800);
  const payout = admin.payouts[0];
  assert.equal((await call(BOSS, 'PUT', `/admin/affiliates/ana/payouts/${payout.payoutId}`, { status: 'paid' }, 'admin')).statusCode, 403);
  assert.equal((await call(BOSS, 'PUT', `/admin/affiliates/ana/payouts/${payout.payoutId}`, { status: 'paid', reference: 'PP-1' }, 'superadmin')).statusCode, 200);
  summary = (await call(ANA, 'GET', '/affiliate')).body;
  assert.equal(summary.balances.paidCents, 9800);
  assert.equal(summary.payouts[0].status, 'paid');

  // A refund after payout leaves a negative adjustment for next time.
  assert.equal(await reverseSale(ddb, 'aff', { source: 'lyrsoft-plan', orderId: 'o1', customerId: 'ben' }), 'adjusted');
  assert.equal((await call(ANA, 'GET', '/affiliate')).body.balances.availableCents, -9800);
});

test('partners apply, staff approve with a tier, and the bonus applies', async () => {
  assert.equal((await call(ANA, 'POST', '/affiliate/partner', { company: 'Ray Studio', website: 'ray.studio', country: 'GB', type: 'agency', about: 'We build and host sites for small shops.' })).body.partner.status, 'pending');
  assert.equal(mails.at(-1)[1], 'New partner application: Ray Studio');
  assert.equal((await call(BEN, 'GET', '/admin/affiliates')).statusCode, 403);
  assert.equal((await call(BOSS, 'PUT', '/admin/affiliates/ana', { partnerStatus: 'approved', tier: 'silver' }, 'admin')).statusCode, 200);
  assert.deepEqual(mails.at(-1), ['ana@example.com', 'You’re a Lyr partner']);
  const mine = (await call(ANA, 'GET', '/affiliate')).body;
  assert.equal(mine.partner.tier, 'silver');
  assert.equal(mine.myRates['lyrsoft-plan'], 25);

  assert.equal((await call(BOSS, 'PUT', '/admin/affiliates/settings', { rates: { 'lyrsoft-plan': 30 } }, 'admin')).statusCode, 403);
  assert.equal((await call(BOSS, 'PUT', '/admin/affiliates/settings', { rates: { 'lyrsoft-plan': 30 } }, 'superadmin')).statusCode, 200);
  assert.equal((await call(ANA, 'GET', '/affiliate')).body.myRates['lyrsoft-plan'], 35);

  // Custom codes are unique and old links keep working.
  const first = mine.code;
  assert.equal((await call(ANA, 'PUT', '/affiliate/code', { code: 'ray-studio' })).body.code, 'RAY-STUDIO');
  assert.equal((await call(BEN, 'PUT', '/affiliate/code', { code: 'RAY-STUDIO' })).statusCode, 409);
  assert.equal((await call(BEN, 'POST', '/affiliate/claim', { code: first })).statusCode, 201);
});

test('old accounts and a paused program can’t be referred', async () => {
  const { code } = (await call(ANA, 'GET', '/affiliate')).body;
  createdAt = '2025-01-01T00:00:00.000Z';
  assert.match((await call(BEN, 'POST', '/affiliate/claim', { code })).body.error, /new Lyr accounts/);
  createdAt = new Date().toISOString();
  await call(BOSS, 'PUT', '/admin/affiliates/settings', { enabled: false }, 'superadmin');
  assert.match((await call(BEN, 'POST', '/affiliate/claim', { code })).body.error, /paused/);
});
