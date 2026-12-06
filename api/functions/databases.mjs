// Lyrcloud SQL databases: the pure rules (names, plan quotas, prices, usage and overage). Each customer
// database is its own Aurora DSQL cluster (serverless, Postgres-compatible, nothing to pay while idle).
// db-engine.mjs does the AWS and Postgres work; index.mjs the routes; the hourly task meters and bills.
//
// Prices, as the user chose on 2026-12-05: each plan includes some databases, storage and DPUs (DSQL's
// unit of work) a month; past that, usage comes from Lyrcloud credit at about 1.75x AWS's price
// (AWS: $8 per million DPU, $0.33 per GB-month). A database pauses when the credit runs out.

export const DB_NAME_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

export function dbNameError(name) {
  if (typeof name !== 'string' || !DB_NAME_RE.test(name)) return 'Database names use 3–32 lowercase letters, digits and hyphens, starting with a letter.';
  if (name.includes('--')) return 'Database names can’t have two hyphens in a row.';
  return null;
}

export const DB_QUOTAS = {
  launch: { databases: 1, storageGb: 0.5, dpu: 250_000 },
  scale: { databases: 5, storageGb: 5, dpu: 3_000_000 },
  enterprise: { databases: 20, storageGb: 50, dpu: 30_000_000 },
};
export const dbQuotaFor = (plan) => DB_QUOTAS[plan] ?? DB_QUOTAS.launch;

// Overage prices, in cents.
export const DB_PRICES = { centsPerMillionDpu: 1400, centsPerGbMonth: 60 };
export const HOURS_PER_MONTH = 730;

// Lyrcloud keeps a few clusters spare under AWS's default quota of 20 per region.
export const DB_GLOBAL_CAP_DEFAULT = 18;

// One month's usage for an owner -> what's included, what's over, and what it costs (cents, unrounded).
// `storageGbHours` adds each hour's stored GB, so a full month at 1 GB is 730.
export function monthBill({ dpu = 0, storageGbHours = 0 }, plan) {
  const quota = dbQuotaFor(plan);
  const overDpu = Math.max(0, dpu - quota.dpu);
  const overGbHours = Math.max(0, storageGbHours - quota.storageGb * HOURS_PER_MONTH);
  const cents = (overDpu / 1_000_000) * DB_PRICES.centsPerMillionDpu + (overGbHours / HOURS_PER_MONTH) * DB_PRICES.centsPerGbMonth;
  return { quota, overDpu, overGbHours, cents };
}

// What to take from credit now: whole cents owed beyond what was already charged this month.
export const centsDue = (bill, chargedCents = 0) => Math.max(0, Math.floor(bill.cents - chargedCents));

export const monthOf = (date = new Date()) => date.toISOString().slice(0, 7);

// SQL sent to /query and env.DB: text, not too long, with simple parameters.
export const MAX_SQL_CHARS = 100_000;
export const MAX_ROWS = 1000;
export function queryError(sql, params) {
  if (typeof sql !== 'string' || !sql.trim()) return 'Send the SQL as text in "sql".';
  if (sql.length > MAX_SQL_CHARS) return `SQL can be at most ${MAX_SQL_CHARS / 1000}k characters.`;
  if (params !== undefined && params !== null) {
    if (!Array.isArray(params)) return '"params" must be a list, for $1, $2 and so on.';
    if (params.length > 500) return 'At most 500 parameters.';
    if (params.some((p) => p !== null && !['string', 'number', 'boolean'].includes(typeof p))) return 'Parameters must be text, numbers, true/false or null.';
  }
  return null;
}

// Data table keys. Databases belong to an owner (names are per owner); the index row lists them all for
// the hourly task and the global cap.
export const dbKey = (owner, name) => ({ pk: `db#${owner}`, sk: name });
export const DB_INDEX_PK = 'dbindex';
export const dbIndexKey = (owner, name) => ({ pk: DB_INDEX_PK, sk: `${owner}#${name}` });
export const usageKey = (owner, month) => ({ pk: `dbusage#${owner}`, sk: month });
