// The AWS side of Lyrcloud SQL databases: one Aurora DSQL cluster per customer database, reached as its
// "admin" Postgres user with short-lived IAM tokens. deploy-functions.sh bundles this file with pg and the
// DSQL clients (esbuild), since the Lambda runtime doesn't carry them. Everything is on the `engine`
// object so tests can replace it.
import { CloudWatchClient, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { CreateClusterCommand, DeleteClusterCommand, DSQLClient, GetClusterCommand } from '@aws-sdk/client-dsql';
import { DsqlSigner } from '@aws-sdk/dsql-signer';
import pg from 'pg';
import { MAX_ROWS } from './databases.mjs';

const region = () => process.env.AWS_REGION || 'us-east-1';
let dsqlClient;
let cwClient;
const dsql = () => (dsqlClient ??= new DSQLClient({}));
const cw = () => (cwClient ??= new CloudWatchClient({}));

export const endpointOf = (identifier) => `${identifier}.dsql.${region()}.on.aws`;

async function createCluster({ owner, name }) {
  const out = await dsql().send(new CreateClusterCommand({
    deletionProtectionEnabled: false,
    tags: { Name: `lyrdb-${name}`, lyrcloud: 'databases', 'lyrcloud:owner': owner, 'lyrcloud:db': name },
  }));
  return { identifier: out.identifier, arn: out.arn, status: out.status, endpoint: out.endpoint || endpointOf(out.identifier) };
}

async function clusterStatus(identifier) {
  try {
    const out = await dsql().send(new GetClusterCommand({ identifier }));
    return out.status;
  } catch (err) {
    if (err.name === 'ResourceNotFoundException') return 'DELETED';
    throw err;
  }
}

async function deleteCluster(identifier) {
  try {
    await dsql().send(new DeleteClusterCommand({ identifier }));
  } catch (err) {
    if (err.name !== 'ResourceNotFoundException') throw err;
  }
}

// A Postgres password for the cluster's admin user, good for `seconds`.
async function adminToken(endpoint, seconds = 900) {
  const signer = new DsqlSigner({ hostname: endpoint, region: region(), expiresIn: seconds });
  return signer.getDbConnectAdminAuthToken();
}

// Connections are kept per warm Lambda for up to 40 minutes (DSQL ends them at 60).
const pool = new Map();
async function clientFor(endpoint) {
  const kept = pool.get(endpoint);
  if (kept && Date.now() - kept.at < 40 * 60_000 && !kept.broken) return kept.client;
  if (kept) kept.client.end().catch(() => {});
  const client = new pg.Client({
    host: endpoint, port: 5432, user: 'admin', database: 'postgres', password: await adminToken(endpoint),
    ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 8000, query_timeout: 20_000,
  });
  const entry = { client, at: Date.now(), broken: false };
  client.on('error', () => { entry.broken = true; });
  await client.connect();
  pool.set(endpoint, entry);
  return client;
}

export class QueryError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'QueryError';
    this.code = code;
  }
}

// Runs one statement -> { columns, rows, rowCount, command, truncated, ms }.
async function query(endpoint, sql, params = []) {
  const started = Date.now();
  let client;
  try {
    client = await clientFor(endpoint);
    const res = await client.query({ text: sql, values: params || [], rowMode: 'array' });
    const last = Array.isArray(res) ? res.at(-1) : res;
    const rows = last.rows || [];
    return {
      columns: (last.fields || []).map((f) => f.name),
      rows: rows.slice(0, MAX_ROWS).map((row) => row.map(plainValue)),
      rowCount: last.rowCount ?? rows.length,
      command: last.command || null,
      truncated: rows.length > MAX_ROWS,
      ms: Date.now() - started,
    };
  } catch (err) {
    if (client && !err.code) pool.get(endpoint) && (pool.get(endpoint).broken = true);
    // Postgres errors have a SQLSTATE code and a message meant for people.
    if (err.code && /^[0-9A-Z]{5}$/.test(err.code)) throw new QueryError(err.message, err.code);
    if (/timeout/i.test(err.message)) throw new QueryError('The query took longer than 20 seconds and was stopped.', 'timeout');
    throw err;
  }
}

// Dates and big numbers as JSON-friendly values.
function plainValue(value) {
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `\\x${value.toString('hex')}`;
  if (typeof value === 'bigint') return value.toString();
  return value;
}

// DPUs used by each cluster between `start` and `end`, and its latest stored bytes.
async function usage(identifiers, start, end) {
  const out = Object.fromEntries(identifiers.map((id) => [id, { dpu: 0, storageBytes: null }]));
  for (let i = 0; i < identifiers.length; i += 200) {
    const batch = identifiers.slice(i, i + 200);
    const queries = batch.flatMap((id, n) => [
      { Id: `d${n}`, MetricStat: { Metric: { Namespace: 'AWS/AuroraDSQL', MetricName: 'TotalDPU', Dimensions: [{ Name: 'ClusterId', Value: id }] }, Period: 3600, Stat: 'Sum' } },
      { Id: `s${n}`, MetricStat: { Metric: { Namespace: 'AWS/AuroraDSQL', MetricName: 'ClusterStorageSize', Dimensions: [{ Name: 'ClusterId', Value: id }] }, Period: 3600, Stat: 'Maximum' } },
    ]);
    let NextToken;
    do {
      const res = await cw().send(new GetMetricDataCommand({ StartTime: start, EndTime: end, MetricDataQueries: queries, NextToken }));
      for (const r of res.MetricDataResults || []) {
        const id = batch[Number(r.Id.slice(1))];
        const values = r.Values || [];
        if (r.Id.startsWith('d')) out[id].dpu += values.reduce((a, b) => a + b, 0);
        else if (values.length) out[id].storageBytes = Math.max(out[id].storageBytes || 0, ...values);
      }
      NextToken = res.NextToken;
    } while (NextToken);
  }
  return out;
}

export const engine = { createCluster, clusterStatus, deleteCluster, adminToken, query, usage, endpointOf };
