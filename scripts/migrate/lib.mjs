// Shared helpers for the account migration scripts (docs/migration-plan.md).
// Every script reads from one AWS profile and writes to another, and changes nothing without --write.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';

export const OUT_DIR = 'migrate-out'; // git-ignored: holds the user map (emails)

export function parseArgs(argv = process.argv.slice(2)) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { args._.push(arg); continue; }
    const [key, inline] = arg.slice(2).split('=', 2);
    if (inline !== undefined) args[key] = inline;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) args[key] = argv[++i];
    else args[key] = true;
  }
  return args;
}

// Opens both accounts and refuses to run if they're the same one or a profile is missing.
export async function accounts(args, usage) {
  const from = args.from || process.env.FROM_PROFILE;
  const to = args.to || process.env.TO_PROFILE;
  if (!from || !to) {
    console.error(`${usage}\n\nGive the AWS profiles: --from <old account profile> --to <new account profile>.`);
    process.exit(2);
  }
  const region = args.region || process.env.AWS_REGION || 'us-east-1';
  const id = async (profile) => (await new STSClient({ profile, region }).send(new GetCallerIdentityCommand({}))).Account;
  const [fromAccount, toAccount] = await Promise.all([id(from), id(to)]);
  const write = args.write === true;
  // A dry run against one account is a harmless way to see what would be copied; writing never is.
  if (fromAccount === toAccount && write) {
    console.error(`--from and --to are the same account (${fromAccount}). Stopping.`);
    process.exit(2);
  }
  if (fromAccount === toAccount) console.log('Both profiles are the same account: a preview only.');
  console.log(`From ${fromAccount} (${from}) to ${toAccount} (${to}), ${region}. ${write ? 'WRITING.' : 'Dry run: add --write to change the new account.'}\n`);
  return { from, to, region, fromAccount, toAccount, write, client: (Client, side) => new Client({ profile: side === 'from' ? from : to, region }) };
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
}

export function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

// Every page of a paginated AWS list call.
export async function all(fetchPage, pick, tokenIn, tokenOut = tokenIn) {
  const items = [];
  let token;
  do {
    const page = await fetchPage(token ? { [tokenIn]: token } : {});
    items.push(...(pick(page) || []));
    token = page[tokenOut];
  } while (token);
  return items;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Retries AWS throttling with backoff.
export async function retry(fn, attempts = 8) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (error) {
      const throttled = /Throttl|TooManyRequests|RequestLimitExceeded|ProvisionedThroughputExceeded|Rate exceeded/i.test(`${error.name} ${error.message}`);
      if (!throttled || i >= attempts) throw error;
      await sleep(Math.min(200 * 2 ** i, 10_000));
    }
  }
}
