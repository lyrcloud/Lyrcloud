// OpenSRS translations and the registrar routing rules, without the network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  envelope,
  fromOps,
  opensrsAccountProblem,
  opensrsAvailability,
  opensrsCall,
  opensrsContact,
  opensrsDate,
  OpenSrsError,
  opensrsMaybeDone,
  opensrsPriceEntry,
  opensrsTransferRefusal,
  opensrsTransferState,
  opensrsVerification,
  profileCredentials,
  signature,
} from './opensrs.mjs';
import { pricesAt, routePrices } from './rules.mjs';

test('OPS envelopes round-trip, escape text and read nested arrays', () => {
  const xml = envelope({ protocol: 'XCP', attributes: { domain: 'a&b.com', list: [{ name: 'ns1' }, { name: 'ns2' }], empty: '' } });
  assert.match(xml, /^<\?xml/);
  assert.match(xml, /a&amp;b\.com/);
  assert.deepEqual(fromOps(xml), { protocol: 'XCP', attributes: { domain: 'a&b.com', list: [{ name: 'ns1' }, { name: 'ns2' }], empty: '' } });
  // OpenSRS's own spacing, single quotes and self-closing items.
  const reply = `<?xml version='1.0'?><!DOCTYPE OPS_envelope SYSTEM 'ops.dtd'><OPS_envelope><header><version>0.9</version></header><body><data_block>
    <dt_assoc><item key='is_success'>1</item><item key="note"/><item key="attributes"><dt_assoc><item key="price">20.2</item></dt_assoc></item></dt_assoc>
    </data_block></body></OPS_envelope>`;
  assert.deepEqual(fromOps(reply), { is_success: '1', note: '', attributes: { price: '20.2' } });
});

test('requests are signed with MD5(MD5(xml + key) + key)', () => {
  assert.equal(signature('<x/>', 'key'), '5253b622e134b5ef112e49d8ae7f36b0');
});

test('the client sends signed XML and turns failures into OpenSrsError', async () => {
  let sent;
  const fetchImpl = async (url, init) => {
    sent = { url, ...init };
    return new Response(envelope({ is_success: '0', response_code: '440', response_text: 'Registration Failed: over quota' }));
  };
  const account = { base: 'https://horizon.opensrs.net:55443', username: 'me', apiKey: 'k' };
  const err = await opensrsCall(account, 'sw_register', { domain: 'x.com' }, { fetchImpl }).catch((e) => e);
  assert.equal(sent.headers['X-Username'], 'me');
  assert.equal(sent.headers['X-Signature'], signature(sent.body, 'k'));
  assert.equal(fromOps(sent.body).action, 'SW_REGISTER');
  assert.ok(err instanceof OpenSrsError);
  assert.equal(err.code, 440);
  assert.equal(opensrsAccountProblem(err), true, 'out of funds: nothing happened, the backup may take it');

  const ip = await opensrsCall(account, 'get_balance', {}, { fetchImpl: async () => new Response(envelope({ is_success: '0', response_code: '400', response_text: 'Access denied: invalid IP address' })) }).catch((e) => e);
  assert.equal(ip.code, 'Lyrcloud:IpNotAllowed');
  assert.equal(opensrsAccountProblem(ip), true);
  // What Horizon really answers for an unknown username.
  const login = await opensrsCall(account, 'get_balance', {}, { fetchImpl: async () => new Response(envelope({ is_success: '0', response_code: '400', response_text: 'Could not get credentials for reseller nobody.' })) }).catch((e) => e);
  assert.deepEqual([login.code, opensrsAccountProblem(login)], [410, true]);

  const unreachable = await opensrsCall(account, 'lookup', {}, { fetchImpl: async () => { throw new TypeError('fetch failed'); } }).catch((e) => e);
  assert.deepEqual([unreachable.code, unreachable.sent, opensrsAccountProblem(unreachable)], ['Lyrcloud:Unreachable', false, true]);
  const slow = await opensrsCall(account, 'sw_register', {}, { fetchImpl: async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); } }).catch((e) => e);
  assert.deepEqual([opensrsMaybeDone(slow), opensrsAccountProblem(slow)], [true, false], 'a timeout may have gone through');

  const taken = await opensrsCall(account, 'lookup', { domain: 'x.com' }, { fetchImpl: async () => new Response(envelope({ is_success: '1', response_code: '211', response_text: 'Domain taken', attributes: { status: 'taken' } })) });
  assert.equal(opensrsAvailability(taken), 'UNAVAILABLE');
});

test('lookups, dates, prices and contacts translate to our shapes', () => {
  assert.equal(opensrsAvailability({ code: 210, attributes: { status: 'available' } }), 'AVAILABLE');
  assert.equal(opensrsAvailability({ code: 211, attributes: { status: 'taken', reason: 'Premium Name' } }), 'PREMIUM');
  assert.equal(opensrsAvailability(null), 'DONT_KNOW');
  assert.equal(opensrsDate('2027-01-03 06:48:18'), '2027-01-03T06:48:18.000Z');
  assert.equal(opensrsDate(''), null);

  const reply = (price, extra = {}) => ({ attributes: { price: String(price), prices: { 1: String(price), 2: String(price * 2) }, ...extra } });
  const com = opensrsPriceEntry('com', { register: reply(9), renew: reply(10), transfer: reply(9) });
  assert.deepEqual([com.register, com.renew, com.transfer, com.registerYears, com.plain], [9, 10, 9, [1, 2], true]);
  assert.equal(opensrsPriceEntry('uk', { register: reply(5), renew: reply(5), transfer: reply(5) }).plain, false, 'needs registry data the checkout doesn’t collect');
  assert.equal(opensrsPriceEntry('blue', { register: reply(84, { is_registry_premium: '1' }), renew: null, transfer: null }), null);

  const contact = opensrsContact({ firstName: 'Alice', lastName: 'Liddell', email: 'a@example.com', phoneCountry: '+44', phone: '(20) 7946-0000', address1: '1 Rabbit Hole', city: 'Oxford', zip: 'OX1', country: 'GB' });
  assert.deepEqual([contact.phone, contact.state, contact.org_name, contact.postal_code], ['+44.2079460000', 'Oxford', 'Alice Liddell', 'OX1']);

  const { reg_username: user, reg_password: password } = profileCredentials();
  assert.match(user, /^lc[A-Za-z0-9]{1,18}$/);
  assert.ok(password.length >= 10 && password.length <= 20);
});

test('transfer and verification answers become what the dashboard shows', () => {
  assert.deepEqual(opensrsTransferState({ status: 'completed' }), { state: 'done' });
  assert.equal(opensrsTransferState({ status: 'cancelled', reason: 'Rejected' }).state, 'failed');
  assert.match(opensrsTransferState({ status: 'pending_owner' }).message, /approve/);
  assert.equal(opensrsTransferRefusal({ transferrable: '1' }), null);
  assert.match(opensrsTransferRefusal({ transferrable: '0', reason: 'Domain is locked' }), /locked/);
  assert.match(opensrsTransferRefusal({ transferrable: '0', reason_code: 'domain_already_belongs_to_current_reseller' }), /already with/);
  assert.deepEqual(opensrsVerification({ registrant_verification_status: 'verified' }), { pending: false });
  assert.deepEqual(opensrsVerification({ registrant_verification_status: 'suspended', verification_deadline: '2026-12-20 00:00:00' }, 'a@example.com'),
    { pending: true, email: 'a@example.com', deadline: '2026-12-20T00:00:00.000Z', expired: true });
});

test('routing: OpenSRS sells what it can, DNA the rest, each the other’s backup', () => {
  const dna = { com: { register: 16, renew: 16, plain: true }, io: { register: 71, renew: 71, plain: true }, uk: { register: 8, renew: 8, plain: true } };
  const opensrs = { com: { register: 9, renew: 10, plain: true }, uk: { register: 5, renew: 5, plain: false }, xyz: { register: 2, renew: 12, plain: true } };
  const routed = routePrices(dna, opensrs, { primary: 'opensrs', dnaOnly: [] });
  assert.deepEqual(Object.fromEntries(Object.entries(routed).map(([tld, entry]) => [tld, [entry.registrar, entry.backup]])), {
    com: ['opensrs', 'dna'], io: ['dna', null], uk: ['dna', null], xyz: ['opensrs', null],
  });
  assert.equal(routed.com.register, 9);
  assert.equal(pricesAt(routed, 'dna').com.register, 16, 'a DNA domain renews at DNA’s price');
  assert.equal(pricesAt(routed, 'dna').xyz.register, 2, 'no DNA price: the routed one');
  assert.equal(routePrices(dna, opensrs, { primary: 'opensrs', dnaOnly: ['com'] }).com.registrar, 'dna');
  assert.equal(routePrices(dna, opensrs, { primary: 'dna', dnaOnly: [] }).com.registrar, 'dna');
  assert.equal(routePrices(dna, {}, { primary: 'opensrs', dnaOnly: [] }).com.registrar, 'dna', 'not connected: all DNA');
});
