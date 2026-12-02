// Copies DynamoDB tables to the new account, swapping old Cognito subs for new ones on the way.
//
//   node scripts/migrate/tables.mjs --from old --to new [--tables a,b] [--map old=new,...] [--write]
//   node scripts/migrate/tables.mjs --from old --to new --verify       compare item counts afterwards
//
// - Tables are matched by name. Stack-made names end in a random suffix (lyrshop-UsersTable-1ACC9FSR6Q2Y0),
//   so those match on the part before it; --map old=new settles anything else.
// - Every string in every item has each old sub (migrate-out/user-map.json, from users.mjs) replaced by
//   the new one, keys included. Run users.mjs --write first.
// - The old account ID is NOT replaced: items that mention it are listed so you can decide
//   (--rewrite-account replaces it everywhere; a customer cloud connection to your own old account must not change).
// - A few items cache things that belong to the old account; they're skipped and the new account's code
//   makes its own (see SKIP).
// - The target table must be empty, unless --force (items with the same key are overwritten).
import { DynamoDBClient, DescribeTableCommand, ListTablesCommand, ScanCommand, BatchWriteItemCommand } from '@aws-sdk/client-dynamodb';
import { OUT_DIR, accounts, all, parseArgs, readJson, retry, sleep } from './lib.mjs';

const USAGE = 'node scripts/migrate/tables.mjs --from <profile> --to <profile> [--tables a,b] [--map old=new] [--force] [--rewrite-account] [--verify] [--write]';
const args = parseArgs();
const ctx = await accounts(args, USAGE);
const oldDb = ctx.client(DynamoDBClient, 'from');
const newDb = ctx.client(DynamoDBClient, 'to');

// Items that only make sense in the account that made them: the code recreates them on first use.
const SKIP = {
  'lyrcloud-domains': [{ pk: 'system', sk: 'delegation-set' }, { pk: 'system', sk: 'cdn-routing' }],
  'lyrcloud-functions': [{ pk: 'system', sk: 'certificate' }],
};

const userMap = readJson(`${OUT_DIR}/user-map.json`, {});
const subs = new Map(Object.values(userMap).flatMap((pool) => Object.entries(pool)).filter(([, to]) => !to.startsWith('(')));
if (!subs.size && !args.verify) console.log(`No ${OUT_DIR}/user-map.json yet (users.mjs --write makes it): user IDs will be copied unchanged.\n`);
const subPattern = subs.size ? new RegExp([...subs.keys()].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;

function rewrite(text, stats) {
  let out = text;
  if (subPattern) out = out.replace(subPattern, (sub) => { stats.subs++; return subs.get(sub); });
  if (out.includes(ctx.fromAccount)) {
    stats.accountMentions++;
    if (args['rewrite-account'] === true) out = out.replaceAll(ctx.fromAccount, ctx.toAccount);
  }
  return out;
}

// Walks a DynamoDB attribute value (S, SS, L, M ...) and rewrites its strings.
function walk(value, stats) {
  if (value.S !== undefined) return { S: rewrite(value.S, stats) };
  if (value.SS) return { SS: value.SS.map((s) => rewrite(s, stats)) };
  if (value.L) return { L: value.L.map((v) => walk(v, stats)) };
  if (value.M) return { M: Object.fromEntries(Object.entries(value.M).map(([k, v]) => [rewrite(k, stats), walk(v, stats)])) };
  return value;
}

const listTables = (db) => all((t) => db.send(new ListTablesCommand(t)), (p) => p.TableNames, 'ExclusiveStartTableName', 'LastEvaluatedTableName');
const [oldTables, newTables] = await Promise.all([listTables(oldDb), listTables(newDb)]);
const manual = Object.fromEntries(String(args.map || '').split(',').filter(Boolean).map((pair) => pair.split('=')));
const stem = (name) => name.replace(/-[A-Z0-9]{8,}$/, '');

function targetFor(name) {
  if (manual[name]) return newTables.includes(manual[name]) ? manual[name] : null;
  if (newTables.includes(name)) return name;
  const candidates = newTables.filter((t) => stem(t) === stem(name) && stem(t) !== t);
  return candidates.length === 1 ? candidates[0] : null;
}

const count = async (db, table) => {
  let n = 0;
  let key;
  do {
    const page = await retry(() => db.send(new ScanCommand({ TableName: table, Select: 'COUNT', ExclusiveStartKey: key })));
    n += page.Count;
    key = page.LastEvaluatedKey;
  } while (key);
  return n;
};

const wanted = args.tables ? String(args.tables).split(',') : oldTables;
let problems = 0;
for (const table of wanted) {
  if (!oldTables.includes(table)) { console.log(`${table}: not in the old account`); problems++; continue; }
  const target = targetFor(table);
  if (!target) { console.log(`${table}: no matching table in the new account (deploy its stack, or --map ${table}=<name>)`); problems++; continue; }

  if (args.verify) {
    const [a, b] = await Promise.all([count(oldDb, table), count(newDb, target)]);
    const skipped = (SKIP[table] || []).length;
    const ok = b >= a - skipped && b <= a;
    if (!ok) problems++;
    console.log(`${ok ? 'ok  ' : 'DIFF'} ${table} ${a} -> ${target} ${b}${skipped ? ` (${skipped} skipped on purpose)` : ''}`);
    continue;
  }

  const keys = (await newDb.send(new DescribeTableCommand({ TableName: target }))).Table.KeySchema.map((k) => k.AttributeName);
  const existing = await count(newDb, target);
  if (existing && args.force !== true) {
    console.log(`${table} -> ${target}: the new table already has ${existing} items; add --force to write over it. Skipped.`);
    problems++;
    continue;
  }

  const skip = SKIP[table] || [];
  const isSkipped = (item) => skip.some((key) => Object.entries(key).every(([k, v]) => item[k]?.S === v));
  const stats = { items: 0, skipped: 0, subs: 0, accountMentions: 0 };
  const mentions = [];
  let batch = [];
  const flush = async () => {
    let requests = batch.map((Item) => ({ PutRequest: { Item } }));
    batch = [];
    for (let attempt = 0; requests.length; attempt++) {
      const result = await retry(() => newDb.send(new BatchWriteItemCommand({ RequestItems: { [target]: requests } })));
      requests = result.UnprocessedItems?.[target] || [];
      if (requests.length) await sleep(Math.min(100 * 2 ** attempt, 5000));
    }
  };

  let key;
  do {
    const page = await retry(() => oldDb.send(new ScanCommand({ TableName: table, ExclusiveStartKey: key })));
    for (const item of page.Items) {
      if (isSkipped(item)) { stats.skipped++; continue; }
      const before = stats.accountMentions;
      const copy = walk({ M: item }, stats).M;
      if (stats.accountMentions > before) mentions.push(keys.map((k) => copy[k]?.S ?? copy[k]?.N).join(' / '));
      stats.items++;
      if (ctx.write) {
        batch.push(copy);
        if (batch.length === 25) await flush();
      }
    }
    key = page.LastEvaluatedKey;
  } while (key);
  if (ctx.write && batch.length) await flush();

  console.log(`${table} -> ${target}: ${stats.items} items${ctx.write ? ' copied' : ''}, ${stats.subs} user IDs swapped${stats.skipped ? `, ${stats.skipped} skipped on purpose` : ''}`);
  if (mentions.length) {
    const action = args['rewrite-account'] === true ? 'rewritten to the new account' : 'left as they are';
    console.log(`  ${mentions.length} item(s) mention the old account ID (${action}): ${mentions.slice(0, 10).join(', ')}${mentions.length > 10 ? ' ...' : ''}`);
  }
}

if (!args.verify && ctx.write) console.log('\nNext: node scripts/migrate/tables.mjs --verify');
if (problems) {
  console.log(`\n${problems} table(s) need attention.`);
  process.exitCode = 1;
}
