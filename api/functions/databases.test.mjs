import assert from 'node:assert/strict';
import { test } from 'node:test';
import { centsDue, dbNameError, monthBill, queryError } from './databases.mjs';

test('database names', () => {
  assert.equal(dbNameError('shop-db'), null);
  assert.match(dbNameError('a'), /3–32/);
  assert.match(dbNameError('Shop'), /lowercase/);
  assert.match(dbNameError('a--b'), /two hyphens/);
  assert.match(dbNameError('1db'), /letter/);
});

test('plans include usage; overage costs about 1.75x AWS', () => {
  assert.equal(monthBill({ dpu: 250_000, storageGbHours: 365 }, 'launch').cents, 0);
  assert.equal(monthBill({ dpu: 1_250_000 }, 'launch').cents, 1400);
  assert.equal(Math.round(monthBill({ storageGbHours: 730 * 1.5 }, 'launch').cents), 60);
  assert.equal(monthBill({ dpu: 3_000_000, storageGbHours: 5 * 730 }, 'scale').cents, 0);
  assert.equal(centsDue({ cents: 1400.7 }, 1000), 400);
  assert.equal(centsDue({ cents: 10 }, 20), 0);
});

test('queries are checked before they run', () => {
  assert.equal(queryError('select 1'), null);
  assert.match(queryError(''), /SQL/);
  assert.match(queryError('select $1', 'x'), /list/);
  assert.match(queryError('select $1', [{}]), /Parameters/);
});
