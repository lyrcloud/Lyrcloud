// DMARC reports for a site on Lyrcloud DNS, like Cloudflare's DMARC Management: who sends email as the domain,
// and whether that mail passes SPF and DKIM.
//
// The site's _dmarc record sends aggregate reports (rua) to DMARC_ADDRESS. Mail for it reaches SES inbound
// (lyrcloud.com's MX), where the "lyrcloud-dmarc-reports" receipt rule (infra/aws/domains.yml) stores it in the mail
// bucket under dmarc/ and calls the domains function. Each report (XML, zipped or gzipped, as an attachment) is
// parsed and added up per domain, day and sending IP in the domains table; reports about domains that aren't
// sites on Lyrcloud are dropped. Items expire after KEEP_DAYS.
//
// Mailbox providers only send reports to another domain's address if that domain agrees: lyrcloud.com publishes
// "*._report._dmarc.lyrcloud.com TXT v=DMARC1" (RFC 7489 section 7.1).
import { promises as dns } from 'node:dns';
import { gunzipSync, inflateRawSync } from 'node:zlib';

export const DMARC_ADDRESS = 'dmarc@lyrcloud.com';
export const DMARC_RANGES = { '7d': 7, '30d': 30, '90d': 90 };
const KEEP_DAYS = 120;
const MAX_XML = 5 * 1024 * 1024;

// ------------------------------------------------------------------ unpacking the mail

const isZip = (b) => b.length > 4 && b.readUInt32LE(0) === 0x04034b50;
const isGzip = (b) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;
const isXml = (b) => /^\s*(<\?xml|<feedback)/.test(b.subarray(0, 200).toString('utf8'));

// The XML files in a zip archive, through its central directory (sizes in local headers may be zero).
export function unzip(buf) {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return [];
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out = [];
  for (let n = 0; n < count && at + 46 <= buf.length && buf.readUInt32LE(at) === 0x02014b50; n++) {
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLen).toString('utf8');
    at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    if (!/\.xml$/i.test(name) || buf.readUInt32LE(local) !== 0x04034b50) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    const xml = method === 8 ? inflateRawSync(data, { maxOutputLength: MAX_XML }) : method === 0 ? data : null;
    if (xml) out.push(xml.toString('utf8'));
  }
  return out;
}

function unpack(body) {
  if (isZip(body)) return unzip(body);
  if (isGzip(body)) return [gunzipSync(body, { maxOutputLength: MAX_XML }).toString('utf8')];
  if (isXml(body)) return [body.toString('utf8')];
  return [];
}

function headersOf(text) {
  const out = {};
  for (const line of text.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at > 0) out[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return out;
}

// Every DMARC report XML in a raw message: attachments of any MIME depth, base64 or not.
export function extractReports(raw, depth = 0) {
  const text = Buffer.isBuffer(raw) ? raw.toString('latin1') : String(raw);
  const split = text.search(/\r?\n\r?\n/);
  if (split < 0 || depth > 5) return [];
  const headers = headersOf(text.slice(0, split));
  const body = text.slice(split).replace(/^\r?\n\r?\n/, '');
  const type = headers['content-type'] || 'text/plain';
  const boundary = type.match(/boundary="?([^";]+)"?/i)?.[1];
  if (/^multipart\//i.test(type) && boundary) {
    return body.split(`--${boundary}`).slice(1).filter((part) => !part.startsWith('--')).flatMap((part) => extractReports(part.replace(/^\r?\n/, ''), depth + 1));
  }
  const encoding = (headers['content-transfer-encoding'] || '').toLowerCase();
  const bytes = encoding === 'base64' ? Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64') : Buffer.from(body, 'latin1');
  try {
    return unpack(bytes);
  } catch (err) {
    console.error('dmarc attachment unreadable', err.message);
    return [];
  }
}

// ------------------------------------------------------------------ reading a report

const tag = (xml, name) => xml.match(new RegExp(`<${name}>\\s*([\\s\\S]*?)\\s*</${name}>`, 'i'))?.[1] ?? '';
const tags = (xml, name) => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'gi'))].map((m) => m[1]);
const unescape = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();

export function parseReport(xml) {
  const meta = tag(xml, 'report_metadata');
  const policy = tag(xml, 'policy_published');
  const domain = unescape(tag(policy, 'domain')).toLowerCase();
  if (!domain || !meta) return null;
  const begin = Number(tag(tag(meta, 'date_range'), 'begin')) || 0;
  return {
    org: unescape(tag(meta, 'org_name')).slice(0, 100) || 'Unknown',
    id: unescape(tag(meta, 'report_id')).slice(0, 200),
    begin,
    end: Number(tag(tag(meta, 'date_range'), 'end')) || begin,
    domain,
    policy: { p: unescape(tag(policy, 'p')), sp: unescape(tag(policy, 'sp')), pct: unescape(tag(policy, 'pct')) },
    rows: tags(xml, 'record').map((record) => {
      const row = tag(record, 'row');
      const evaluated = tag(row, 'policy_evaluated');
      const dkim = unescape(tag(evaluated, 'dkim')).toLowerCase();
      const spf = unescape(tag(evaluated, 'spf')).toLowerCase();
      return {
        ip: unescape(tag(row, 'source_ip')),
        count: Number(tag(row, 'count')) || 0,
        disposition: unescape(tag(evaluated, 'disposition')).toLowerCase() || 'none',
        dkim: dkim === 'pass',
        spf: spf === 'pass',
        headerFrom: unescape(tag(tag(record, 'identifiers'), 'header_from')).toLowerCase(),
      };
    }).filter((r) => r.ip && r.count > 0),
  };
}

// ------------------------------------------------------------------ the record

export function dmarcTags(value) {
  const out = {};
  for (const part of String(value || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0) out[part.slice(0, at).trim().toLowerCase()] = part.slice(at + 1).trim();
  }
  return out;
}

export const reportsHere = (value) => (dmarcTags(value).rua || '').toLowerCase().split(',').some((uri) => uri.trim().replace(/^mailto:/, '').replace(/!.*$/, '') === DMARC_ADDRESS);

// The record with reports to Lyrcloud added (other report addresses kept) and the chosen policy.
export function suggestRecord(current, policy) {
  const t = current && /^v=DMARC1/i.test(current.trim()) ? dmarcTags(current) : {};
  const rua = (t.rua || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!reportsHere(current)) rua.push(`mailto:${DMARC_ADDRESS}`);
  const next = { ...t, v: 'DMARC1', p: policy || t.p || 'none', rua: rua.join(',') };
  const order = ['v', 'p', 'sp', 'pct', 'rua', 'ruf', 'adkim', 'aspf', 'fo', 'ri'];
  return [...order.filter((k) => next[k]), ...Object.keys(next).filter((k) => !order.includes(k))].map((k) => `${k}=${next[k]}`).join('; ');
}

// ------------------------------------------------------------------ storing and summing up

const day = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);
const keep = (nowMs) => Math.floor(nowMs / 1000) + KEEP_DAYS * 86400;

// deps: { ddb, TABLE, commands: { GetCommand, PutCommand, UpdateCommand, QueryCommand }, s3Get(key) -> Buffer, now }
export function createDmarc({ ddb, TABLE, commands, s3Get, now = Date.now, reverse = (ip) => dns.reverse(ip) }) {
  const { GetCommand, PutCommand, UpdateCommand, QueryCommand } = commands;

  // The site a report is about: its domain or a parent of it (reports for mail.example.com count for example.com).
  async function siteFor(domain) {
    const labels = domain.split('.');
    for (let i = 0; i <= Math.min(3, labels.length - 2); i++) {
      const name = labels.slice(i).join('.');
      const site = (await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: `site#${name}`, sk: 'site' } }))).Item;
      if (site) return name;
    }
    return null;
  }

  async function store(report) {
    const domain = await siteFor(report.domain);
    if (!domain) return 'no-site';
    try {
      await ddb.send(new PutCommand({
        TableName: TABLE,
        Item: { pk: `dmarcreport#${domain}`, sk: `${report.org}#${report.id}`, at: new Date(now()).toISOString(), expiresAt: keep(now()) },
        ConditionExpression: 'attribute_not_exists(pk)',
      }));
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return 'duplicate';
      throw err;
    }
    const byIp = new Map();
    for (const row of report.rows) {
      const sum = byIp.get(row.ip) || byIp.set(row.ip, { count: 0, pass: 0, dkim: 0, spf: 0, rejected: 0, quarantined: 0 }).get(row.ip);
      sum.count += row.count;
      if (row.dkim || row.spf) sum.pass += row.count;
      if (row.dkim) sum.dkim += row.count;
      if (row.spf) sum.spf += row.count;
      if (row.disposition === 'reject') sum.rejected += row.count;
      if (row.disposition === 'quarantine') sum.quarantined += row.count;
    }
    for (const [ip, s] of byIp) {
      await ddb.send(new UpdateCommand({
        TableName: TABLE,
        Key: { pk: `dmarc#${domain}`, sk: `${day(report.begin || now() / 1000)}#${ip}` },
        UpdateExpression: 'ADD #c :c, pass :p, dkim :d, spf :s, rejected :r, quarantined :q, orgs :o SET expiresAt = :e',
        ExpressionAttributeNames: { '#c': 'count' },
        ExpressionAttributeValues: { ':c': s.count, ':p': s.pass, ':d': s.dkim, ':s': s.spf, ':r': s.rejected, ':q': s.quarantined, ':o': new Set([report.org]), ':e': keep(now()) },
      }));
    }
    await ddb.send(new UpdateCommand({
      TableName: TABLE,
      Key: { pk: `dmarc#${domain}`, sk: 'meta' },
      UpdateExpression: 'ADD reports :one SET lastReportAt = :at, lastOrg = :org, policy = :pol',
      ExpressionAttributeValues: { ':one': 1, ':at': new Date(now()).toISOString(), ':org': report.org, ':pol': report.policy.p || 'none' },
    }));
    return 'stored';
  }

  // One SES receipt: every report in every message.
  async function inbound(event) {
    const results = { stored: 0, skipped: 0 };
    for (const record of event.Records || []) {
      const { mail, receipt } = record.ses || {};
      if (!mail?.messageId || receipt?.virusVerdict?.status === 'FAIL') continue;
      let raw;
      try {
        raw = await s3Get(`dmarc/${mail.messageId}`);
      } catch (err) {
        console.error('dmarc mail missing', mail.messageId, err.name);
        continue;
      }
      for (const xml of extractReports(raw)) {
        const report = parseReport(xml);
        const outcome = report ? await store(report) : 'unreadable';
        if (outcome === 'stored') results.stored += 1;
        else results.skipped += 1;
        console.log(JSON.stringify({ event: 'dmarc report', outcome, domain: report?.domain, org: report?.org }));
      }
    }
    return results;
  }

  async function name(ip) {
    try {
      const [host] = await Promise.race([reverse(ip), new Promise((_, no) => setTimeout(() => no(new Error('slow')), 1500))]);
      return host ? String(host).toLowerCase().replace(/\.$/, '') : null;
    } catch {
      return null;
    }
  }

  async function summary(domain, range = '30d') {
    const days = DMARC_RANGES[range] || 30;
    const from = day(now() / 1000 - (days - 1) * 86400);
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'pk = :pk AND sk BETWEEN :from AND :to',
        ExpressionAttributeValues: { ':pk': `dmarc#${domain}`, ':from': from, ':to': '9999' },
        ExclusiveStartKey,
      }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey && items.length < 20_000);
    const meta = (await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: `dmarc#${domain}`, sk: 'meta' } }))).Item || null;
    const totals = { messages: 0, pass: 0, dkim: 0, spf: 0, rejected: 0, quarantined: 0 };
    const byDay = new Map();
    const byIp = new Map();
    const byOrg = new Map();
    for (const item of items) {
      const [date, ip] = item.sk.split('#');
      const n = Number(item.count) || 0;
      totals.messages += n;
      for (const key of ['pass', 'dkim', 'spf', 'rejected', 'quarantined']) totals[key] += Number(item[key]) || 0;
      const d = byDay.get(date) || byDay.set(date, { date, messages: 0, pass: 0 }).get(date);
      d.messages += n;
      d.pass += Number(item.pass) || 0;
      const s = byIp.get(ip) || byIp.set(ip, { ip, messages: 0, pass: 0, dkim: 0, spf: 0 }).get(ip);
      s.messages += n;
      for (const key of ['pass', 'dkim', 'spf']) s[key] += Number(item[key]) || 0;
      for (const org of item.orgs || []) byOrg.set(org, (byOrg.get(org) || 0) + n);
    }
    const sources = [...byIp.values()].sort((a, b) => b.messages - a.messages).slice(0, 25);
    await Promise.all(sources.slice(0, 15).map(async (s) => { s.host = await name(s.ip); }));
    return {
      range, from, to: day(now() / 1000),
      ...totals,
      series: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
      sources,
      reporters: [...byOrg].map(([org, messages]) => ({ org, messages })).sort((a, b) => b.messages - a.messages).slice(0, 10),
      reports: meta?.reports || 0,
      lastReportAt: meta?.lastReportAt || null,
    };
  }

  return { inbound, store, summary, siteFor };
}
