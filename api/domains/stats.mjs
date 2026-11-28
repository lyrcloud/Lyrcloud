// Traffic for a site on the Lyrcloud CDN: CloudFront's access logs (standard logging v2, all three sites
// distributions, infra/aws/sites.yml) go to one CloudWatch Logs group, and this asks Logs Insights about one
// site's hosts: requests and bytes over time, status codes, cache hits, top paths and countries.
import { GetQueryResultsCommand, StartQueryCommand } from '@aws-sdk/client-cloudwatch-logs';

export const STATS_RANGES = { '24h': 1, '7d': 7, '30d': 30 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (value) => `"${String(value).replace(/["\\]/g, '')}"`;

export function statsQueries(hosts, days) {
  const where = `filter \`x-host-header\` in [${hosts.map(quote).join(', ')}]`;
  return {
    series: `${where} | stats count(*) as requests, sum(\`sc-bytes\`) as bytes by bin(${days <= 1 ? '1h' : '1d'}) as at | sort at asc`,
    status: `${where} | stats count(*) as n by \`sc-status\` as status`,
    cache: `${where} | stats count(*) as n by \`x-edge-result-type\` as result`,
    paths: `${where} | stats count(*) as n by \`cs-uri-stem\` as path | sort n desc | limit 10`,
    countries: `${where} | stats count(*) as n by \`c-country\` as country | sort n desc | limit 10`,
  };
}

// Logs Insights rows ([{ field, value }]) -> objects.
const rows = (results) => (results || []).map((row) => Object.fromEntries(row.filter((cell) => !cell.field.startsWith('@')).map((cell) => [cell.field, cell.value])));

// Turns the query answers into the dashboard's numbers.
export function summarize(answers) {
  const series = rows(answers.series).map((row) => ({ at: row.at, requests: Number(row.requests) || 0, bytes: Number(row.bytes) || 0 }));
  const statusClasses = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };
  for (const row of rows(answers.status)) {
    const key = `${String(row.status || '').charAt(0)}xx`;
    if (key in statusClasses) statusClasses[key] += Number(row.n) || 0;
  }
  let hits = 0;
  let total = 0;
  for (const row of rows(answers.cache)) {
    const n = Number(row.n) || 0;
    total += n;
    if (['Hit', 'RefreshHit'].includes(row.result)) hits += n;
  }
  return {
    requests: series.reduce((sum, point) => sum + point.requests, 0),
    bytes: series.reduce((sum, point) => sum + point.bytes, 0),
    cacheHitRate: total ? hits / total : null,
    series,
    status: statusClasses,
    paths: rows(answers.paths).map((row) => ({ path: row.path, requests: Number(row.n) || 0 })),
    countries: rows(answers.countries).map((row) => ({ country: row.country || '—', requests: Number(row.n) || 0 })),
  };
}

// Runs every query at once and waits up to `timeoutMs` for them.
export async function siteStats(logs, logGroup, hosts, range = '7d', { timeoutMs = 20_000 } = {}) {
  const days = STATS_RANGES[range] || 7;
  const endTime = Math.floor(Date.now() / 1000);
  const startTime = endTime - days * 86400;
  const queries = statsQueries(hosts, days);
  const ids = Object.fromEntries(await Promise.all(Object.entries(queries).map(async ([name, queryString]) => [
    name, (await logs.send(new StartQueryCommand({ logGroupName: logGroup, startTime, endTime, queryString, limit: 1000 }))).queryId,
  ])));
  const answers = {};
  const deadline = Date.now() + timeoutMs;
  while (Object.keys(answers).length < Object.keys(ids).length) {
    if (Date.now() > deadline) throw Object.assign(new Error('The statistics took too long. Try a shorter range.'), { status: 504 });
    await sleep(700);
    await Promise.all(Object.entries(ids).filter(([name]) => !(name in answers)).map(async ([name, queryId]) => {
      const result = await logs.send(new GetQueryResultsCommand({ queryId }));
      if (['Complete', 'Failed', 'Cancelled', 'Timeout'].includes(result.status)) {
        if (result.status !== 'Complete') console.error('stats query', name, result.status);
        answers[name] = result.results || [];
      }
    }));
  }
  return { range, from: new Date(startTime * 1000).toISOString(), to: new Date(endTime * 1000).toISOString(), ...summarize(answers) };
}
