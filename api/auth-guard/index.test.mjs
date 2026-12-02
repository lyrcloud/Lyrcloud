import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { checkProof, handler, leadingZeroBits } from './index.mjs';

const BITS = 8; // small, so the tests solve quickly
const solve = (nonce, bits = BITS) => {
  for (let i = 0; ; i++) {
    if (leadingZeroBits(createHash('sha256').update(`${nonce}:${i}`).digest()) >= bits) return String(i);
  }
};

test('a solved proof for the same email and a recent time holds', () => {
  const now = Date.now();
  const nonce = `ada@example.com|${now}`;
  assert.equal(checkProof('Ada@Example.com ', { powNonce: nonce, powAnswer: solve(nonce) }, now, BITS), null);
});

test('proofs that are missing, for another email, too old, or wrong are refused', () => {
  const now = Date.now();
  const nonce = `ada@example.com|${now}`;
  const answer = solve(nonce);
  assert.equal(checkProof('ada@example.com', {}, now, BITS), 'missing');
  assert.equal(checkProof('bob@example.com', { powNonce: nonce, powAnswer: answer }, now, BITS), 'other-email');
  assert.equal(checkProof('ada@example.com', { powNonce: nonce, powAnswer: answer }, now + 31 * 60 * 1000, BITS), 'expired');
  assert.equal(checkProof('ada@example.com', { powNonce: `ada@example.com|${now + 10 * 60 * 1000}`, powAnswer: '1' }, now, BITS), 'expired');
  assert.equal(checkProof('ada@example.com', { powNonce: nonce, powAnswer: 'x1' }, now, BITS), 'malformed');
  let wrong = 0;
  while (leadingZeroBits(createHash('sha256').update(`${nonce}:${wrong}`).digest()) >= BITS) wrong++;
  assert.equal(checkProof('ada@example.com', { powNonce: nonce, powAnswer: String(wrong) }, now, BITS), 'wrong-answer');
});

test('only self-service sign-ups are checked; log-only mode lets them through', async () => {
  const google = { triggerSource: 'PreSignUp_ExternalProvider', request: { userAttributes: { email: 'a@b.c' } } };
  assert.equal(await handler(google), google);
  const admin = { triggerSource: 'PreSignUp_AdminCreateUser', request: { userAttributes: { email: 'a@b.c' } } };
  assert.equal(await handler(admin), admin);
  // ENFORCE isn't set in tests, so an unproven sign-up is only logged.
  const bot = { triggerSource: 'PreSignUp_SignUp', request: { userAttributes: { email: 'a@b.c' } }, callerContext: { clientId: 'x' } };
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(await handler(bot), bot);
  } finally {
    console.log = log;
  }
});
