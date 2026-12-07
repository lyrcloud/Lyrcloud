// The email security check against a pretend DNS.
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkEmail, cleanCheckDomain, spfLookups } from './emailcheck.mjs';

const fakeDns = (zone) => ({ txt: async (name) => zone[`TXT ${name}`] || [], mx: async (name) => zone[`MX ${name}`] || [] });
const status = (result) => Object.fromEntries(result.checks.map((c) => [c.id, c.status]));

test('domains are cleaned from what people paste', () => {
  assert.equal(cleanCheckDomain(' https://Shop.Example.com/path?x=1 '), 'shop.example.com');
  assert.equal(cleanCheckDomain('me@shop.example'), 'shop.example');
  assert.equal(cleanCheckDomain('localhost'), null);
  assert.equal(cleanCheckDomain('a..b.com'), null);
});

test('a well set-up domain gets an A', async () => {
  const r = await checkEmail('good.example', fakeDns({
    'MX good.example': [{ priority: 10, exchange: 'mx.good.example' }],
    'TXT good.example': ['v=spf1 include:_spf.mail.example -all', 'google-site-verification=x'],
    'TXT _spf.mail.example': ['v=spf1 ip4:192.0.2.0/24 -all'],
    'TXT _dmarc.good.example': ['v=DMARC1; p=reject; rua=mailto:dmarc@lyrcloud.com'],
    'TXT selector1._domainkey.good.example': ['v=DKIM1; k=rsa; p=MIGf'],
    'TXT _mta-sts.good.example': ['v=STSv1; id=1'],
  }));
  assert.equal(r.grade, 'A');
  assert.deepEqual(status(r), { mx: 'pass', spf: 'pass', dmarc: 'pass', dkim: 'pass', 'mta-sts': 'pass', 'tls-rpt': 'info', bimi: 'info' });
  assert.match(r.checks.find((c) => c.id === 'spf').detail, /1 of 10 DNS lookups/);
});

test('missing SPF and DMARC fail the domain, with fixes that point at Lyrcloud reports', async () => {
  const r = await checkEmail('bare.example', fakeDns({ 'MX bare.example': [{ priority: 10, exchange: 'mx.bare.example' }] }));
  assert.equal(r.grade, 'F');
  assert.match(r.checks.find((c) => c.id === 'dmarc').fix, /rua=mailto:dmarc@lyrcloud.com/);
  assert.match(r.checks.find((c) => c.id === 'spf').fix, /v=spf1 -all/);
});

test('SPF mistakes: two records, +all, and too many lookups', async () => {
  const two = await checkEmail('two.example', fakeDns({ 'TXT two.example': ['v=spf1 -all', 'v=spf1 mx -all'] }));
  assert.equal(status(two).spf, 'fail');
  const open = await checkEmail('open.example', fakeDns({ 'TXT open.example': ['v=spf1 +all'] }));
  assert.match(open.checks.find((c) => c.id === 'spf').detail, /\+all/);
  const zone = { 'TXT many.example': [`v=spf1 ${Array.from({ length: 6 }, (_, i) => `include:i${i}.example`).join(' ')} -all`] };
  for (let i = 0; i < 6; i++) zone[`TXT i${i}.example`] = ['v=spf1 a mx -all'];
  const many = await checkEmail('many.example', fakeDns(zone));
  assert.equal(status(many).spf, 'fail');
  assert.match(many.checks.find((c) => c.id === 'spf').detail, /18 DNS lookups/);
  assert.deepEqual(await spfLookups('v=spf1 include:gone.example -all', fakeDns({}).txt), { count: 1, problems: ['gone.example has no SPF record'] });
});

test('DMARC at p=none or without reports needs work; a null MX is fine', async () => {
  const r = await checkEmail('mon.example', fakeDns({
    'MX mon.example': [{ priority: 0, exchange: '' }],
    'TXT mon.example': ['v=spf1 -all'],
    'TXT _dmarc.mon.example': ['v=DMARC1; p=none'],
  }));
  assert.deepEqual([status(r).mx, status(r).dmarc], ['pass', 'warn']);
  assert.match(r.checks.find((c) => c.id === 'dmarc').fix, /then move from p=none/);
});
