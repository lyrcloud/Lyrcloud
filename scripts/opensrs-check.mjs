#!/usr/bin/env node
// Tries an OpenSRS account from this machine: balance, a lookup and a .com price. Uses the free test system
// (Horizon) unless --live is given. Keys come from the environment, never the command line:
//
//   OPENSRS_USERNAME=... OPENSRS_TEST_API_KEY=... node scripts/opensrs-check.mjs [domain] [--live]
//
// Live calls need this machine's IP allowed in the OpenSRS panel (Account Settings -> IP Access Rules).
import { OPENSRS_LIVE, OPENSRS_TEST, opensrsAvailability, opensrsCall } from '../api/domains/opensrs.mjs';

const live = process.argv.includes('--live');
const domain = process.argv.slice(2).find((arg) => !arg.startsWith('--')) || `lyrcloud-check-${Date.now().toString(36)}.com`;
const username = (live ? process.env.OPENSRS_USERNAME : process.env.OPENSRS_TEST_USERNAME || process.env.OPENSRS_USERNAME) || '';
const apiKey = (live ? process.env.OPENSRS_API_KEY : process.env.OPENSRS_TEST_API_KEY) || '';
if (!username || !apiKey) {
  console.error(`Set OPENSRS_USERNAME and ${live ? 'OPENSRS_API_KEY' : 'OPENSRS_TEST_API_KEY'} first.`);
  process.exit(1);
}
const account = { base: live ? OPENSRS_LIVE : OPENSRS_TEST, username, apiKey };
console.log(`OpenSRS ${live ? 'live' : 'test (Horizon)'} as ${username}`);

const step = async (label, run) => {
  try {
    console.log(`✓ ${label}: ${await run()}`);
  } catch (err) {
    console.log(`✗ ${label}: ${err.message}${err.code ? ` (${err.code})` : ''}`);
    process.exitCode = 1;
  }
};
await step('balance', async () => {
  const { attributes } = await opensrsCall(account, 'GET_BALANCE', {});
  return `$${attributes.balance} (on hold $${attributes.hold_balance})`;
});
await step(`lookup ${domain}`, async () => opensrsAvailability(await opensrsCall(account, 'LOOKUP', { domain, no_cache: 1 })));
await step('.com price, 1 year', async () => `$${(await opensrsCall(account, 'GET_PRICE', { domain, period: 1, reg_type: 'new' })).attributes.price}`);
