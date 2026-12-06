import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cleanDomain, cleanMessage, dkimRecords, emailLimitsFor, formatMailbox, MAX_RECIPIENTS, overageCents, parseMailbox, reputationProblem, sendsAs,
} from './email.mjs';
import { makeEnv } from './runtime.mjs';
import { cleanBindings } from './storage.mjs';

test('sending domains', () => {
  assert.deepEqual(cleanDomain('Example.COM.'), ['example.com', null]);
  assert.deepEqual(cleanDomain('mail.example.co.uk'), ['mail.example.co.uk', null]);
  assert.ok(cleanDomain('localhost')[1]);
  assert.ok(cleanDomain('not a domain')[1]);
  assert.ok(cleanDomain('lyrcloud.com')[1], 'Lyrcloud’s own domains are reserved');
  assert.ok(cleanDomain('mail.lyrsoft.com')[1]);
  assert.ok(cleanDomain('x.amazonses.com')[1]);
});

test('mailboxes', () => {
  assert.deepEqual(parseMailbox('Shop <Hello@Example.com>'), { name: 'Shop', address: 'hello@example.com' });
  assert.deepEqual(parseMailbox('"Ana \\"A\\"" <ana@x.io>'), { name: 'Ana A', address: 'ana@x.io' });
  assert.deepEqual(parseMailbox({ name: 'Bo', email: 'bo@x.io' }), { name: 'Bo', address: 'bo@x.io' });
  assert.equal(parseMailbox('nope'), null);
  assert.equal(parseMailbox('a@b'), null);
  assert.equal(parseMailbox('Evil\r\nBcc: x@y.com <a@b.com>'), null, 'header injection is refused');
  assert.equal(formatMailbox({ name: 'Shop', address: 'h@x.io' }), '"Shop" <h@x.io>');
  assert.ok(sendsAs('a@example.com', 'example.com'));
  assert.ok(sendsAs('a@mail.example.com', 'example.com'));
  assert.ok(!sendsAs('a@badexample.com', 'example.com'));
});

test('messages', () => {
  const [m, problem] = cleanMessage({ from: 'Shop <hi@example.com>', to: ['a@x.io', 'B <b@x.io>'], bcc: 'c@x.io', subject: 'Hi\nthere', text: 'Hello' });
  assert.equal(problem, null);
  assert.deepEqual(m.to, ['a@x.io', '"B" <b@x.io>']);
  assert.equal(m.subject, 'Hi there', 'no header injection through the subject');
  assert.equal(m.count, 3);
  assert.ok(cleanMessage({ from: 'x', to: 'a@x.io', subject: 's', text: 't' })[1]);
  assert.ok(cleanMessage({ from: 'h@example.com', subject: 's', text: 't' })[1]);
  assert.ok(cleanMessage({ from: 'h@example.com', to: 'a@x.io', text: 't' })[1]);
  assert.ok(cleanMessage({ from: 'h@example.com', to: 'a@x.io', subject: 's' })[1]);
  assert.ok(cleanMessage({ from: 'h@example.com', to: 'bad', subject: 's', text: 't' })[1]);
  const many = Array.from({ length: MAX_RECIPIENTS + 1 }, (_, i) => `u${i}@x.io`);
  assert.ok(cleanMessage({ from: 'h@example.com', to: many, subject: 's', text: 't' })[1]);
});

test('plans, overage and reputation', () => {
  assert.equal(emailLimitsFor('launch').monthly, 3000);
  assert.equal(emailLimitsFor('scale').daily, 10_000);
  assert.equal(overageCents(3000, 3000), 0);
  assert.equal(overageCents(3001, 3000), 1);
  assert.equal(overageCents(3010, 3000, 1), 0);
  assert.equal(overageCents(3011, 3000, 1), 1);
  assert.equal(overageCents(4000, 3000, 0), 100, '$1 per 1,000');
  assert.equal(reputationProblem({ sent: 50, bounced: 40 }), null, 'too few to judge');
  assert.match(reputationProblem({ sent: 200, bounced: 11 }), /bounced/);
  assert.equal(reputationProblem({ sent: 200, bounced: 10 }), null);
  assert.match(reputationProblem({ sent: 1000, complained: 4 }), /spam/);
  assert.deepEqual(dkimRecords('x.io', ['t1']), [{ type: 'CNAME', name: 't1._domainkey.x.io', value: 't1.dkim.amazonses.com' }]);
});

test('env.EMAIL binding', async () => {
  assert.deepEqual(cleanBindings({ email: 'EMAIL' })[0], [{ binding: 'EMAIL', type: 'email', name: 'email' }]);
  assert.ok(cleanBindings({ email: 'bad name' })[1]);
  assert.ok(cleanBindings({ email: 'X' }, { X: '1' })[1]);
  const calls = [];
  const env = makeEnv({}, [{ binding: 'EMAIL', type: 'email', name: 'email' }], async (r) => { calls.push(r); return { id: 'm1' }; });
  assert.deepEqual(await env.EMAIL.send({ to: 'a@x.io' }), { id: 'm1' });
  assert.deepEqual(calls[0], { op: 'email.send', message: { to: 'a@x.io' } });
});
