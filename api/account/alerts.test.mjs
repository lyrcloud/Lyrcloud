import assert from 'node:assert/strict';
import test from 'node:test';
import {
  accountAlerts, apiAlerts, createWatch, digestEmail, ownerAttackEmail, ownerSiteAttacks, parseShield, productOfApi, productOfHost, shieldAlerts, signUpAlerts, trailAlerts,
} from './alerts.mjs';

test('Shield log lines are parsed, multi-word reasons included', () => {
  assert.deepEqual(parseShield(['abc== shield sql injection www.lyrcloud.com 71.181.45.48', 'abc== START DistributionID: X', 'shield scanner shop.example 1.2.3.4']), [
    { ip: '71.181.45.48', host: 'www.lyrcloud.com', why: 'sql injection' },
    { ip: '1.2.3.4', host: 'shop.example', why: 'scanner' },
  ]);
});

test('one noisy IP and a site under attack raise alerts; background noise does not', () => {
  const blocks = [
    ...Array.from({ length: 12 }, () => ({ ip: '9.9.9.9', host: 'lyrshop.com', why: 'sql injection' })),
    ...Array.from({ length: 45 }, (_, i) => ({ ip: `10.0.0.${i}`, host: 'lyrshop.com', why: 'scanner' })),
    { ip: '8.8.8.8', host: 'client-site.example', why: 'sensitive file' },
  ];
  const alerts = shieldAlerts(blocks);
  assert.deepEqual(alerts.map((a) => a.id).sort(), ['shield-ip#9.9.9.9', 'shield-site#lyrshop.com']);
  assert.equal(alerts.find((a) => a.id === 'shield-site#lyrshop.com').severity, 'high');
  assert.equal(alerts[0].product, 'Lyrshop');
  assert.equal(productOfHost('blog.customer.com'), 'Customer site');
  assert.equal(productOfApi('lyrcloud-functions-ingress'), 'Customer apps (Functions)');
  assert.equal(productOfApi('lyrpay-backend-api'), 'Lyrpay');
});

test('sign-up waves and gate skips raise alerts', () => {
  const refused = (reason, ip) => ({ event: 'sign-up refused', reason, ip });
  const alerts = signUpAlerts([
    ...Array.from({ length: 3 }, () => refused('not-through-gate')),
    ...Array.from({ length: 5 }, (_, i) => refused('bad-ip', `1.1.1.${i}`)),
  ]);
  assert.deepEqual(alerts.map((a) => a.id), ['signup-gate', 'signup-wave']);
  assert.match(alerts[1].detail, /bad-ip 5; from 5 IPs/);
  assert.deepEqual(signUpAlerts([refused('bad-ip')]), []);
});

test('new-account waves and junk accounts that slipped through are flagged', () => {
  const since = Date.parse('2026-12-06T10:00:00Z');
  const user = (email, name, status = 'UNCONFIRMED', at = '2026-12-06T10:05:00Z') => ({
    Username: email, UserStatus: status, UserCreateDate: at, Attributes: [{ Name: 'email', Value: email }, { Name: 'name', Value: name }],
  });
  const users = [
    ...Array.from({ length: 5 }, (_, i) => user(`person${i}@aol.com`, 'Real Person')),
    user('blondyyearning@euploading.com', 'sdfrgtf wfergt', 'EXTERNAL_PROVIDER'),
    user('old@euploading.com', 'Old', 'CONFIRMED', '2026-12-01T00:00:00Z'),
  ];
  const alerts = accountAlerts(users, 'lyrcloud-users', since);
  assert.deepEqual(alerts.map((a) => a.id), ['accounts-wave#lyrcloud-users', 'account#blondyyearning@euploading.com']);
  assert.equal(accountAlerts(users, 'lyrtrip-users', since)[0].product, 'Lyrtrip');
});

test('risky AWS events alert; service calls, ordinary sign-ins and known root use do not', () => {
  const ev = (id, rec) => ({ EventId: id, CloudTrailEvent: JSON.stringify(rec) });
  const alerts = trailAlerts([
    ev('1', { eventName: 'ConsoleLogin', userIdentity: { type: 'IAMUser', arn: 'arn:aws:iam::1:user/ops' }, responseElements: { ConsoleLogin: 'Failure' }, sourceIPAddress: '5.5.5.5' }),
    ev('2', { eventName: 'ConsoleLogin', userIdentity: { type: 'IAMUser', arn: 'arn:aws:iam::1:user/ops' }, responseElements: { ConsoleLogin: 'Success' } }),
    ev('3', { eventName: 'ConsoleLogin', userIdentity: { type: 'Root' }, responseElements: { ConsoleLogin: 'Success' }, sourceIPAddress: '6.6.6.6' }),
    ev('4', { eventName: 'CreateAccessKey', userIdentity: { type: 'IAMUser', arn: 'arn:aws:iam::1:user/ops' }, sourceIPAddress: '7.7.7.7' }),
    ev('5', { eventName: 'CreateRole', userIdentity: { type: 'Root' }, sourceIPAddress: 'cloudformation.amazonaws.com', invokedBy: 'cloudformation.amazonaws.com' }),
    ev('6', { eventName: 'Decrypt', userIdentity: { type: 'Root' }, sourceIPAddress: 'lambda.amazonaws.com' }),
    ev('7', { eventName: 'ListBuckets', userIdentity: { type: 'Root' }, sourceIPAddress: '8.8.4.4', userAgent: 'aws-cli/2.17 Python' }),
    ev('8', { eventName: 'GetObject', userIdentity: { type: 'Root' }, sourceIPAddress: '8.8.4.4' }),
  ]);
  assert.deepEqual(alerts.map((a) => a.id), ['aws#1', 'aws#3', 'aws#4', 'aws-root-ip#8.8.4.4']);
  assert.match(alerts[0].title, /Failed AWS console sign-in for user\/ops from 5.5.5.5/);
  assert.match(alerts[1].title, /root user signed in from 6.6.6.6/);
  assert.match(alerts[3].detail, /^2 calls \(ListBuckets, GetObject\) with aws-cli\/2.17/);
  assert.equal(alerts[3].holdDays, 30);
});

test('API error bursts and Lambda throttling alert', () => {
  const alerts = apiAlerts([{ name: 'lyrpay-api', product: 'Lyrpay', c4xx: 400, c5xx: 60 }, { name: 'quiet', product: 'Other', c4xx: 3, c5xx: 0 }], 25);
  assert.deepEqual(alerts.map((a) => a.id), ['api5#lyrpay-api', 'api4#lyrpay-api', 'lambda-throttles']);
});

test('the digest leads with the most serious alert and escapes HTML', () => {
  const mail = digestEmail([
    { severity: 'low', product: 'Lyrcloud', title: 'Low <b>', detail: 'x' },
    { severity: 'high', product: 'AWS account', title: 'Root signed in', detail: 'y' },
  ]);
  assert.match(mail.subject, /^\[Lyr Watch\] 2 security alerts: Root signed in/);
  assert.match(mail.html, /Low &lt;b&gt;/);
  assert.ok(mail.text.indexOf('Root signed in') < mail.text.indexOf('Low <b>'));
});

test('a run emails new alerts once, holds repeats, keeps going when a source fails', async () => {
  const seen = new Map();
  const saved = [];
  let state = null;
  const store = {
    getConfig: async () => ({ email: 'all' }),
    getState: async () => state,
    putState: async (s) => { state = s; },
    claim: async (id, until) => {
      if ((seen.get(id) || 0) > Date.now()) return false;
      seen.set(id, until);
      return true;
    },
    save: async (a) => saved.push(a),
  };
  const mails = [];
  const sources = {
    shield: async () => Array.from({ length: 10 }, () => 'r shield scanner lyrcloud.com 7.7.7.7'),
    signUps: async () => [],
    pools: async () => { throw new Error('cognito down'); },
    trail: async () => [],
    apis: async () => ({ stats: [], throttles: 0 }),
  };
  const watch = createWatch({ store, sources, send: async (m) => { mails.push(m); return true; } });
  const { error } = console;
  console.error = () => {};
  const log = console.log;
  console.log = () => {};
  try {
    const first = await watch.run();
    assert.equal(first.alerts, 1);
    assert.equal(first.emailed, true);
    assert.equal(first.stats.shieldBlocks, 10);
    assert.match(first.errors[0], /accounts: Error cognito down/);
    const second = await watch.run();
    assert.equal(second.alerts, 0);
  } finally {
    console.error = error;
    console.log = log;
  }
  assert.equal(mails.length, 1);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, 'shield-ip#7.7.7.7');
});

test('site owners hear about attacks on their own sites, once per hold and only if they want to', async () => {
  const lines = [
    ...Array.from({ length: 20 }, (_, i) => `r shield scanner www.shop.example 10.0.0.${i % 4}`),
    ...Array.from({ length: 10 }, () => 'r shield sql injection shop.example 9.9.9.9'),
    ...Array.from({ length: 30 }, () => 'r shield scanner quiet.example 8.8.8.8'),
    ...Array.from({ length: 30 }, () => 'r shield scanner lyrshop.com 7.7.7.7'),
    ...Array.from({ length: 5 }, () => 'r shield scanner small.example 6.6.6.6'),
  ];
  const attacks = ownerSiteAttacks(parseShield(lines));
  assert.deepEqual(attacks.map((a) => [a.domain, a.count]), [['shop.example', 30], ['quiet.example', 30]], 'Lyr sites and small numbers left out');
  assert.deepEqual(attacks[0].topIps[0], ['9.9.9.9', 10]);
  const mail = ownerAttackEmail(attacks[0]);
  assert.match(mail.subject, /shop\.example is under attack: Lyr Shield blocked 30 requests/);
  assert.match(mail.text, /#\/zones\/shop\.example\/events/);
  assert.match(mail.html, /turn it off/);

  const seen = new Map();
  const store = {
    getState: async () => null, putState: async () => {}, save: async () => {}, list: async () => [],
    claim: async (id, until) => { if (seen.has(id)) return false; seen.set(id, until); return true; },
  };
  const sources = { shield: async () => lines, signUps: async () => [], pools: async () => [], trail: async () => [], apis: async () => ({ stats: [], throttles: 0 }) };
  const sent = [];
  const owners = {
    owner: async (domain) => ({ 'shop.example': { email: 'owner@shop.example', alerts: true }, 'quiet.example': { email: 'q@quiet.example', alerts: false } })[domain] || null,
    send: async (to, m) => sent.push([to, m.subject]),
  };
  const watch = createWatch({ store, sources, send: async () => true, owners });
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal((await watch.run()).stats.ownerEmails, 1);
    assert.equal((await watch.run()).stats.ownerEmails, 0, 'held for a day');
  } finally {
    console.log = log;
  }
  assert.deepEqual(sent.map(([to]) => to), ['owner@shop.example']);
});

test('email follows the super admin’s choice: critical only by default, a daily summary, or nothing', async () => {
  const lines = Array.from({ length: 12 }, () => 'r shield scanner lyrcloud.com 5.5.5.5');
  const rootEvent = { EventId: 'e1', EventName: 'ConsoleLogin', CloudTrailEvent: JSON.stringify({ userIdentity: { type: 'Root' }, sourceIPAddress: '1.2.3.4', eventName: 'ConsoleLogin', responseElements: { ConsoleLogin: 'Success' } }) };
  const runWith = async (config, at, events = []) => {
    const seen = new Set();
    const saved = [];
    const store = {
      getConfig: async () => config, getState: async () => null, putState: async () => {},
      save: async (a) => saved.push(a), list: async () => [...saved].reverse(),
      claim: async (id) => (seen.has(id) ? false : (seen.add(id), true)),
    };
    const sources = { shield: async () => lines, signUps: async () => [], pools: async () => [], trail: async () => events, apis: async () => ({ stats: [], throttles: 0 }) };
    const mails = [];
    const watch = createWatch({ store, sources, send: async (m) => { mails.push(m.subject); return true; }, now: () => at });
    const log = console.log;
    console.log = () => {};
    try { await watch.run(); } finally { console.log = log; }
    return { mails, saved };
  };
  const noon = Date.parse('2026-12-08T12:00:00Z');
  let r = await runWith(null, noon);
  assert.equal(r.saved.length, 1, 'still kept for the console');
  assert.deepEqual(r.mails, [], 'a Shield alert alone sends no email by default');
  r = await runWith(null, noon, [rootEvent]);
  assert.equal(r.mails.length, 1);
  assert.ok(r.saved.some((a) => a.kind === 'aws'));
  r = await runWith({ email: 'off' }, noon, [rootEvent]);
  assert.deepEqual(r.mails, []);
  r = await runWith({ email: 'daily' }, Date.parse('2026-12-08T08:05:00Z'));
  assert.equal(r.mails.length, 1);
  assert.match(r.mails[0], /Daily summary: 1 alert/);
  r = await runWith({ email: 'daily' }, noon);
  assert.deepEqual(r.mails, [], 'no summary outside the hour');
});
