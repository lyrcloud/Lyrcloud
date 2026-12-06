import assert from 'node:assert/strict';
import { test } from 'node:test';
import { labelError, newToken, parseToken, secretMatches, tokenMayCall } from './tokens.mjs';

test('tokens parse, match only their own hash, and allow few actions', () => {
  const made = newToken();
  const parsed = parseToken(made.token);
  assert.equal(parsed.id, made.id);
  assert.ok(secretMatches(parsed.secret, made.hash));
  assert.equal(secretMatches(parsed.secret, newToken().hash), false);
  assert.equal(parseToken('lyr_short_x'), null);
  assert.equal(parseToken(`${made.token}x`), null);
  assert.ok(tokenMayCall('PUT', ''));
  assert.ok(tokenMayCall('POST', '/rollback'));
  assert.equal(tokenMayCall('DELETE', ''), false);
  assert.equal(tokenMayCall('GET', '/secrets'), false);
  assert.match(labelError('x'.repeat(61)), /60/);
  assert.equal(labelError('CI'), null);
});
