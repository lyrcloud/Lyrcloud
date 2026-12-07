// The weekly site report without AWS.
import assert from 'node:assert/strict';
import test from 'node:test';
import { attention, createReports, reportEmail, weekOf } from './report.mjs';

test('weeks are ISO weeks, Monday-based', () => {
  assert.equal(weekOf(Date.parse('2026-12-07T08:00:00Z')), '2026-W50');
  assert.equal(weekOf(Date.parse('2026-12-13T23:00:00Z')), '2026-W50');
  assert.equal(weekOf(Date.parse('2027-01-01T08:00:00Z')), '2026-W53');
});

test('what needs attention, and what doesn’t', () => {
  const ok = { domain: 'a.example', status: 'active', cdn: { status: 'live' }, protect: { firewall: 'on' } };
  assert.deepEqual(attention(ok, { check: { grade: 'A', checks: [] }, security: { blocked: 3 } }), []);
  const messy = { domain: 'b.example', status: 'pending', cdn: { status: 'live' }, protect: { firewall: 'off', attack: 'on' } };
  const items = attention(messy, { check: { grade: 'F', checks: [{ label: 'SPF', status: 'fail' }, { label: 'DMARC', status: 'warn' }] } });
  assert.equal(items.length, 4);
  assert.match(items.map(([, t]) => t).join(' '), /Name servers.*Under Attack mode.*firewall is off.*grade F \(SPF failing\)/);
});

test('the email sums up every site and links to unsubscribe', () => {
  const mail = reportEmail([
    { site: { domain: 'a.example', status: 'active', cdn: { status: 'live' }, protect: { firewall: 'on' } }, stats: { requests: 1200, cacheHitRate: 0.8 }, security: { blocked: 40 }, dmarc: { messages: 50, pass: 49 }, check: { grade: 'B', checks: [] } },
    { site: { domain: 'b.example', status: 'active', protect: {} }, stats: null, security: null, dmarc: null, check: { grade: 'F', checks: [{ label: 'SPF', status: 'fail' }] } },
  ], { unsubscribeUrl: 'https://api.example/public/reports/unsubscribe?u=1&t=x', week: '2026-W50' });
  assert.equal(mail.subject, 'Your Lyrcloud week: 1 thing to look at');
  assert.match(mail.text, /1,200 requests · 80% from cache · 40 attacks blocked · 98% of 50 emails passed DMARC · email grade B/);
  assert.match(mail.html, /unsubscribe\?u=1&amp;t=x/);
  assert.match(mail.html, /grade F \(SPF failing\)/);
});

function fakeDdb() {
  const items = new Map();
  const k = (key) => `${key.pk}|${key.sk}`;
  return {
    items,
    commands: { GetCommand: class { constructor(i) { this.op = 'get'; this.i = i; } }, PutCommand: class { constructor(i) { this.op = 'put'; this.i = i; } } },
    ddb: { async send({ op, i }) {
      if (op === 'get') return { Item: items.get(k(i.Key)) };
      if (i.ConditionExpression && items.has(k(i.Item))) throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
      items.set(k(i.Item), i.Item);
      return {};
    } },
  };
}

test('one email per owner per week; unsubscribing stops them, with a signed link', async () => {
  const { ddb, commands } = fakeDdb();
  const sites = [
    { domain: 'b.example', ownerId: 'u1', ownerEmail: 'one@x.example', status: 'active' },
    { domain: 'a.example', ownerId: 'u1', ownerEmail: 'one@x.example', status: 'active' },
    { domain: 'c.example', ownerId: 'u2', ownerEmail: 'two@x.example', status: 'active' },
  ];
  const sent = [];
  const now = () => Date.parse('2026-12-07T08:00:00Z');
  const reports = createReports({ ddb, TABLE: 't', commands, listSites: async () => sites, facts: async (s) => (s.domain === 'b.example' ? Promise.reject(new Error('logs down')) : { check: { grade: 'A', checks: [] } }), send: async (m) => sent.push(m), apiBase: 'https://api.example', now });
  const { error, log } = console;
  console.error = () => {};
  console.log = () => {};
  try {
    assert.deepEqual(await reports.run(), { week: '2026-W50', owners: 2, sent: 2, skipped: 0, unfinished: 0 });
    assert.deepEqual(await reports.run(), { week: '2026-W50', owners: 2, sent: 0, skipped: 2, unfinished: 0 }, 'a second run the same week sends nothing');
  } finally {
    console.error = error;
    console.log = log;
  }
  assert.deepEqual(sent.map((m) => m.to), ['one@x.example', 'two@x.example']);
  assert.match(sent[0].text, /a\.example[\s\S]*b\.example/, 'sites in order, and one that failed still listed');

  const url = new URL(sent[0].unsubscribeUrl);
  const forged = await reports.unsubscribe({ u: 'u2', t: url.searchParams.get('t') });
  assert.match(forged.body, /didn’t work/);
  const off = await reports.unsubscribe(Object.fromEntries(url.searchParams));
  assert.match(off.body, /won’t get weekly reports/);
  const later = createReports({ ddb, TABLE: 't', commands, listSites: async () => sites, facts: async () => ({}), send: async (m) => sent.push(m), apiBase: 'https://api.example', now: () => Date.parse('2026-12-14T08:00:00Z') });
  console.log = () => {};
  try {
    const next = await later.run();
    assert.deepEqual([next.sent, next.skipped], [1, 1], 'next week: the unsubscribed owner is skipped');
  } finally {
    console.log = log;
  }
  assert.match((await reports.unsubscribe({ ...Object.fromEntries(url.searchParams), on: '1' })).body, /back on/);
});
