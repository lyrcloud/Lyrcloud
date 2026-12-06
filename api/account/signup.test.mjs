import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import { leadingZeroBits, POW_BITS } from '../auth-guard/index.mjs';
import { BLOCKED_IP, createSignUp, inRanges, PAUSED, TOO_MANY } from './signup.mjs';

class SignUpCommand { constructor(input) { this.input = input; this.kind = 'SignUp'; } }
class DescribeUserPoolClientCommand { constructor(input) { this.input = input; this.kind = 'Describe'; } }

function proofFor(email) {
  const nonce = `${email}|${Date.now()}`;
  for (let i = 0; ; i++) {
    if (leadingZeroBits(createHash('sha256').update(`${nonce}:${i}`).digest()) >= POW_BITS) {
      return [{ Name: 'powNonce', Value: nonce }, { Name: 'powAnswer', Value: String(i) }];
    }
  }
}

function setup({ mx = { hosts: ['gmail-smtp-in.l.google.com'] }, feedsFail = false, perDay = 50, signUpError = null } = {}) {
  const counts = new Map();
  const sent = [];
  let feedCalls = 0;
  const cognito = {
    send: async (command) => {
      sent.push(command);
      if (command.kind === 'Describe') return { UserPoolClient: { ClientSecret: 'shh' } };
      if (signUpError) throw signUpError;
      return { UserSub: 'sub-1', UserConfirmed: false, CodeDeliveryDetails: { Destination: 'a***@g***' } };
    },
  };
  const signUp = createSignUp({
    countUse: async (key, period) => {
      const id = `${key}@${period}`;
      counts.set(id, (counts.get(id) || 0) + 1);
      return counts.get(id);
    },
    cognito,
    commands: { SignUpCommand, DescribeUserPoolClientCommand },
    userPoolId: 'pool',
    gateClientId: 'gate',
    perDay,
    feeds: async () => {
      feedCalls++;
      if (feedsFail) throw new Error('down');
      return { entries: ['185.220.101.0/24', '10.0.0.1'] };
    },
    mx: async () => mx,
  });
  const call = (ip, body) => signUp({ requestContext: { http: { sourceIp: ip } } }, body);
  return { call, sent, feedCalls: () => feedCalls };
}

const quiet = async (fn) => {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = error;
  }
};

const proof = proofFor('ada@gmail.com');
const good = { email: ' Ada@Gmail.com', password: 'Passw0rd!', name: 'Ada Lovelace', validationData: proof };

test('inRanges finds an IP inside sorted ranges', () => {
  const ranges = [[1, 5], [10, 20], [3232235520, 3232235775]];
  assert.equal(inRanges(ranges, '192.168.0.77'), true);
  assert.equal(inRanges(ranges, '0.0.0.7'), false);
  assert.equal(inRanges(ranges, '::1'), false);
});

test('a clean sign-up goes to Cognito through the gate client with its secret hash', async () => {
  const { call, sent } = setup();
  const res = await call('203.0.113.9', good);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(JSON.parse(res.body).UserSub, 'sub-1');
  const signUp = sent.find((c) => c.kind === 'SignUp').input;
  assert.equal(signUp.ClientId, 'gate');
  assert.equal(signUp.Username, 'ada@gmail.com');
  assert.equal(signUp.SecretHash, createHmac('sha256', 'shh').update('ada@gmail.com' + 'gate').digest('base64'));
  assert.deepEqual(signUp.ValidationData, proof);
});

test('Tor and Spamhaus-listed IPs are refused; a feed outage lets sign-ups through', async () => {
  const { call, feedCalls } = setup();
  const res = await quiet(() => call('185.220.101.4', good));
  assert.equal(res.statusCode, 403);
  assert.equal(JSON.parse(res.body).message, BLOCKED_IP);
  await call('203.0.113.9', good);
  assert.equal(feedCalls(), 1, 'the lists are cached');
  const down = setup({ feedsFail: true });
  assert.equal((await quiet(() => down.call('185.220.101.4', good))).statusCode, 200);
});

test('more than 5 sign-ups an hour from one IP, or more than the daily total, are refused', async () => {
  const { call } = setup();
  for (let i = 0; i < 5; i++) assert.equal((await call('198.51.100.1', good)).statusCode, 200);
  const sixth = await quiet(() => call('198.51.100.1', good));
  assert.equal(sixth.statusCode, 429);
  assert.equal(JSON.parse(sixth.body).message, TOO_MANY);
  const busy = setup({ perDay: 1 });
  await busy.call('198.51.100.2', good);
  const res = await quiet(() => busy.call('198.51.100.3', good));
  assert.equal(JSON.parse(res.body).message, PAUSED);
});

test('throwaway inboxes (by domain or MX), dotted Gmail, keyboard-mash names and missing proofs are refused', async () => {
  const { call, sent } = setup();
  const cases = [
    { ...good, email: 'blondyyearning@euploading.com', validationData: proofFor('blondyyearning@euploading.com') },
    { ...good, email: 'ber.ge.ma.n.n10.0.8@gmail.com', validationData: proofFor('ber.ge.ma.n.n10.0.8@gmail.com') },
    { ...good, name: 'sdfrgtf wfergt' },
    { ...good, validationData: [] },
  ];
  for (const body of cases) assert.equal((await quiet(() => call('203.0.113.10', body))).statusCode, 400, body.email);
  assert.equal(sent.length, 0);
  const viaMx = setup({ mx: { hosts: ['mx.smtp.is'] } });
  const res = await quiet(() => viaMx.call('203.0.113.11', { ...good, email: 'x@newthrowaway.example', validationData: proofFor('x@newthrowaway.example') }));
  assert.match(JSON.parse(res.body).message, /permanent email/);
  const noDomain = setup({ mx: { hosts: [], missing: true } });
  assert.match(JSON.parse((await quiet(() => noDomain.call('203.0.113.12', good))).body).message, /valid email/);
});

test('Cognito errors come back with their type for the page to explain', async () => {
  const err = Object.assign(new Error('User already exists'), { name: 'UsernameExistsException', $fault: 'client', $metadata: {} });
  const { call } = setup({ signUpError: err });
  const res = await call('203.0.113.13', good);
  assert.equal(res.statusCode, 400);
  assert.equal(JSON.parse(res.body).type, 'UsernameExistsException');
});
