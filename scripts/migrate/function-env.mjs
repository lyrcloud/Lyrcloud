// Copies Lambda environment variables from the old account to the new one (docs/migration-plan.md, Phase 0).
// For functions whose settings live only on the function, not in a stack or a secret: Lyrtrip's search and
// checkout functions hold their API keys this way. Values are never printed, only key names.
//
//   node scripts/migrate/function-env.mjs --from old --to new [--write]
//     [--functions lyrtrip-search,lyrtrip-stripe-checkout]   which functions (these two by default)
//     [--replace old=new,old2=new2]                          more text to swap inside values
//     [--overwrite]                                          also replace keys the new function already has
//
// Inside values it swaps: the old account ID for the new one, and each Cognito pool and app client ID for
// the one with the same name in the new account. Keys the new function already has are kept unless
// --overwrite: there they come from the stack or deploy script, which knows the new resources. Values that
// still look like the old account (API, function URL, bucket) are listed by key, to check by hand.
import {
  CognitoIdentityProviderClient, ListUserPoolClientsCommand, ListUserPoolsCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { GetFunctionConfigurationCommand, LambdaClient, UpdateFunctionConfigurationCommand, waitUntilFunctionUpdatedV2 } from '@aws-sdk/client-lambda';
import { accounts, all, parseArgs, retry } from './lib.mjs';

const USAGE = 'node scripts/migrate/function-env.mjs --from <old> --to <new> [--functions a,b] [--replace old=new,...] [--overwrite] [--write]';
const DEFAULT_FUNCTIONS = ['lyrtrip-search', 'lyrtrip-stripe-checkout'];

// Pool name -> { id, clients: { client name -> id } }
async function cognitoIds(client) {
  const pools = await all((t) => client.send(new ListUserPoolsCommand({ MaxResults: 60, ...t })), (p) => p.UserPools, 'NextToken');
  const out = {};
  for (const pool of pools) {
    const clients = await all((t) => client.send(new ListUserPoolClientsCommand({ UserPoolId: pool.Id, MaxResults: 60, ...t })), (p) => p.UserPoolClients, 'NextToken');
    out[pool.Name] = { id: pool.Id, clients: Object.fromEntries(clients.map((c) => [c.ClientName, c.ClientId])) };
  }
  return out;
}

export function idSwaps(oldIds, newIds) {
  const swaps = [];
  const missing = [];
  for (const [name, pool] of Object.entries(oldIds)) {
    const target = newIds[name];
    if (!target) { missing.push(`pool ${name}`); continue; }
    swaps.push([pool.id, target.id]);
    for (const [clientName, id] of Object.entries(pool.clients)) {
      if (target.clients[clientName]) swaps.push([id, target.clients[clientName]]);
      else missing.push(`client ${name}/${clientName}`);
    }
  }
  return { swaps, missing };
}

export function swapAll(value, swaps) {
  let out = value;
  for (const [from, to] of swaps) if (from && from !== to) out = out.split(from).join(to);
  return out;
}

// Signs that a value still names something in the old account.
export function looksOld(value, oldAccount) {
  return value.includes(oldAccount) || /execute-api\.|lambda-url\.|\.cloudfront\.net|us-east-1_[A-Za-z0-9]{9}/.test(value);
}

// The settings the new function should get, and what happened to each key (names only).
export function plan(oldVars, newVars, swaps, { overwrite = false, oldAccount = '', newSwapped = new Set() } = {}) {
  const merged = { ...newVars };
  const report = { copied: [], swapped: [], kept: [], check: [] };
  for (const [key, raw] of Object.entries(oldVars)) {
    if (key in newVars && !overwrite) { report.kept.push(key); continue; }
    const value = swapAll(raw, swaps);
    merged[key] = value;
    (value === raw ? report.copied : report.swapped).push(key);
    // A value that was swapped to a new ID is fine; anything else that looks old needs a look
    if (looksOld(value, oldAccount) && !newSwapped.has(value)) report.check.push(key);
  }
  return { merged, report };
}

async function main() {
  const args = parseArgs();
  const acct = await accounts(args, USAGE);
  const names = typeof args.functions === 'string' ? args.functions.split(',').filter(Boolean) : DEFAULT_FUNCTIONS;
  const extra = typeof args.replace === 'string'
    ? args.replace.split(',').filter(Boolean).map((pair) => { const i = pair.indexOf('='); return [pair.slice(0, i), pair.slice(i + 1)]; })
    : [];

  const [oldIds, newIds] = await Promise.all([
    cognitoIds(acct.client(CognitoIdentityProviderClient, 'from')),
    cognitoIds(acct.client(CognitoIdentityProviderClient, 'to')),
  ]);
  const { swaps, missing } = idSwaps(oldIds, newIds);
  swaps.push([acct.fromAccount, acct.toAccount], ...extra);
  if (missing.length) console.log(`Not in the new account yet, so their IDs stay as they are: ${missing.join(', ')}\n`);
  const newValues = new Set(swaps.map(([, to]) => to));

  const fromLambda = acct.client(LambdaClient, 'from');
  const toLambda = acct.client(LambdaClient, 'to');
  let failed = false;
  for (const name of names) {
    let oldVars;
    let newVars;
    try {
      oldVars = (await retry(() => fromLambda.send(new GetFunctionConfigurationCommand({ FunctionName: name })))).Environment?.Variables || {};
    } catch (error) {
      console.log(`${name}: not in the old account (${error.name}). Skipped.`);
      continue;
    }
    try {
      newVars = (await retry(() => toLambda.send(new GetFunctionConfigurationCommand({ FunctionName: name })))).Environment?.Variables || {};
    } catch (error) {
      console.log(`${name}: not in the new account yet (${error.name}). Deploy its stack first.`);
      failed = true;
      continue;
    }
    const { merged, report } = plan(oldVars, newVars, swaps, {
      overwrite: args.overwrite === true, oldAccount: acct.fromAccount, newSwapped: newValues,
    });
    console.log(`${name}: ${Object.keys(oldVars).length} settings in the old account`);
    if (report.copied.length) console.log(`  copy:            ${report.copied.join(', ')}`);
    if (report.swapped.length) console.log(`  copy, IDs swapped: ${report.swapped.join(', ')}`);
    if (report.kept.length) console.log(`  keep new value:  ${report.kept.join(', ')}`);
    if (report.check.length) console.log(`  CHECK by hand (still names old resources?): ${report.check.join(', ')}`);
    if (acct.write && (report.copied.length || report.swapped.length)) {
      // UpdateFunctionConfiguration replaces all variables, so send the merged set
      await retry(() => toLambda.send(new UpdateFunctionConfigurationCommand({ FunctionName: name, Environment: { Variables: merged } })));
      await waitUntilFunctionUpdatedV2({ client: toLambda, maxWaitTime: 120 }, { FunctionName: name });
      console.log('  written');
    }
    console.log();
  }
  if (!acct.write) console.log('Dry run: nothing was changed. Add --write to copy.');
  if (failed) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
