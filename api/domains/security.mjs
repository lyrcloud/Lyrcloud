// Security events for a site on the Lyrcloud CDN: every request the Sites edge function refused
// (infra/cloudfront/site-edge.js logs "shield <why> <host> <ip>" for Lyr Shield and "rule <why> <host> <ip>"
// for the owner's own IP and bot rules) is asked about with Logs Insights, like stats.mjs does for traffic.
// Nothing new is stored: the function's log group already holds the lines.
import { GetQueryResultsCommand, StartQueryCommand } from '@aws-sdk/client-cloudwatch-logs';
import { STATS_RANGES } from './stats.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (value) => `"${String(value).replace(/["\\]/g, '')}"`;

export function securityQueries(hosts, days) {
  const where = `filter @message like /(shield|rule) / | parse @message /(?:^| )(?<kind>shield|rule) (?<why>.+) (?<host>[^ ]+) (?<ip>[^ ]+)$/ | filter host in [${hosts.map(quote).join(', ')}]`;
  return {
    series: `${where} | stats count(*) as n by bin(${days <= 1 ? '1h' : '1d'}) as at | sort at asc`,
    reasons: `${where} | stats count(*) as n by kind, why | sort n desc | limit 20`,
    ips: `${where} | stats count(*) as n by ip | sort n desc | limit 10`,
    recent: `${where} | sort @timestamp desc | limit 25 | display @timestamp, kind, why, host, ip`,
  };
}

const cells = (results) => (results || []).map((row) => Object.fromEntries(row.map((cell) => [cell.field, cell.value])));
const rows = (results) => (results || []).map((row) => Object.fromEntries(row.filter((cell) => !cell.field.startsWith('@')).map((cell) => [cell.field, cell.value])));
const count = (row) => Number(row.n) || 0;
// What each kind of refusal is called on the dashboard.
const source = (kind) => (kind === 'rule' ? 'Your rules' : 'Lyr Shield');

export function summarizeSecurity(answers) {
  const series = rows(answers.series).map((row) => ({ at: row.at, blocked: count(row) }));
  const reasons = rows(answers.reasons).map((row) => ({ source: source(row.kind), reason: row.why || '—', blocked: count(row) }));
  return {
    blocked: series.reduce((sum, point) => sum + point.blocked, 0),
    byShield: reasons.filter((r) => r.source === 'Lyr Shield').reduce((sum, r) => sum + r.blocked, 0),
    byRules: reasons.filter((r) => r.source === 'Your rules').reduce((sum, r) => sum + r.blocked, 0),
    series,
    reasons,
    ips: rows(answers.ips).map((row) => ({ ip: row.ip, blocked: count(row) })).sort((a, b) => b.blocked - a.blocked).slice(0, 10),
    recent: cells(answers.recent).map((row) => ({ at: row['@timestamp'], source: source(row.kind), reason: row.why, host: row.host, ip: row.ip })),
  };
}

// logGroups: one name or a comma-separated list (the customer-origin and Edge Functions distributions each
// have their own function, so their own log group).
export async function siteSecurity(logs, logGroups, hosts, range = '7d', { timeoutMs = 20_000, now = Date.now } = {}) {
  const days = STATS_RANGES[range] || 7;
  const endTime = Math.floor(now() / 1000);
  const startTime = endTime - days * 86400;
  const queries = securityQueries(hosts, days);
  const ids = Object.fromEntries(await Promise.all(Object.entries(queries).map(async ([name, queryString]) => [
    name, (await logs.send(new StartQueryCommand({ logGroupNames: String(logGroups).split(',').map((g) => g.trim()).filter(Boolean), startTime, endTime, queryString, limit: 1000 }))).queryId,
  ])));
  const answers = {};
  const deadline = Date.now() + timeoutMs;
  while (Object.keys(answers).length < Object.keys(ids).length) {
    if (Date.now() > deadline) throw Object.assign(new Error('The security events took too long. Try a shorter range.'), { status: 504 });
    await sleep(700);
    await Promise.all(Object.entries(ids).filter(([name]) => !(name in answers)).map(async ([name, queryId]) => {
      const result = await logs.send(new GetQueryResultsCommand({ queryId }));
      if (['Complete', 'Failed', 'Cancelled', 'Timeout'].includes(result.status)) {
        if (result.status !== 'Complete') console.error('security query', name, result.status);
        answers[name] = result.results || [];
      }
    }));
  }
  return { range, from: new Date(startTime * 1000).toISOString(), to: new Date(endTime * 1000).toISOString(), ...summarizeSecurity(answers) };
}
