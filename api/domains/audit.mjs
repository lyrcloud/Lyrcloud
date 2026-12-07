// The audit log: every change an account makes through the domains API (sites, DNS, CDN, security rules, email,
// domains, plans), in words, with who, when, the IP address and the browser. Kept KEEP_DAYS in the domains table:
// { pk: "audit#<owner>", sk: "<ISO time>#<random>" }. Reads (GET) aren't logged; failed changes are, marked failed,
// because a refused attempt (wrong plan, a blocked change) is worth seeing too.
import { randomBytes } from 'node:crypto';

export const KEEP_DAYS = 365;
const PAGE = 50;

const safeJson = (event) => {
  try {
    return event.body ? JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : {};
  } catch {
    return {};
  }
};
const on = (v) => (v === true || v === 'on' ? 'on' : 'off');

// What a request did, in words: { action, target }.
export function describe(method, path, event = {}) {
  const body = safeJson(event);
  const q = event.queryStringParameters || {};
  const site = path.match(/^\/domains\/sites\/([^/]+)(\/.*)?$/);
  if (path === '/domains/sites' && method === 'POST') return { action: 'Added a site', target: String(body.domain || '') };
  if (site) {
    const domain = decodeURIComponent(site[1]);
    const part = site[2] || '';
    const rec = (b) => `${b.type || '?'} ${b.name || '@'}`;
    const map = {
      'DELETE ': 'Removed the site',
      'PUT /records': `Saved DNS record ${rec(body)}`,
      'DELETE /records': `Deleted DNS record ${rec(q)}`,
      'PUT /cdn': body.mode === 'off' || body.enabled === false ? 'Turned the CDN off' : `Set up the CDN${body.mode ? ` (${body.mode})` : ''}${body.origin ? ` → ${body.origin}` : ''}`,
      'PUT /routing': `Changed path routing (${(body.routes || []).length} route${(body.routes || []).length === 1 ? '' : 's'})`,
      'POST /purge': body.paths?.length ? `Purged the cache for ${body.paths.slice(0, 3).join(', ')}${body.paths.length > 3 ? '…' : ''}` : 'Purged the whole cache',
      'PUT /dnssec': `Turned DNSSEC ${on(body.enabled)}`,
      'PUT /email': body.enabled === false ? 'Turned email forwarding off' : `Saved email forwarding (${(body.routes || []).length} route${(body.routes || []).length === 1 ? '' : 's'})`,
      'POST /email/destinations': `Added forwarding address ${body.address || ''}`.trim(),
      'DELETE /email/destinations': `Removed forwarding address ${q.address || ''}`.trim(),
      'PUT /security': `Turned attack emails ${on(body.alerts)}`,
      'PUT /dmarc': `Set the DMARC policy to ${body.policy || '?'}`,
    };
    if (`${method} ${part}` === 'PUT /protect') {
      const keys = Object.keys(body);
      if (keys.length === 1 && keys[0] === 'attack') return { action: `Turned Under Attack mode ${on(body.attack)}`, target: domain };
      if (keys.length === 1 && keys[0] === 'ips') return { action: `Changed the IP ${body.ips?.allow?.length ? 'allow' : 'block'} list (${(body.ips?.allow?.length ? body.ips.allow : body.ips?.block || []).length} entries)`, target: domain };
      if (keys.length === 1 && keys[0] === 'firewall') return { action: `Turned the Lyr Shield firewall ${on(body.firewall)}`, target: domain };
      return { action: `Changed security rules (${keys.join(', ') || 'all'})`, target: domain };
    }
    const action = map[`${method} ${part}`];
    if (action) return { action, target: domain };
  }
  if (path === '/domains/checkout' && method === 'POST') return { action: `Checked out ${(body.items || body.domains || []).length || 1} domain${(body.items || body.domains || []).length > 1 ? 's' : ''}`, target: [].concat(body.domain || body.items?.map?.((i) => i.domain) || []).join(', ') };
  const domain = path.match(/^\/domains\/([^/]+)(\/records|\/verify-email|\/dns-move)?$/);
  if (domain && !['sites', 'plan', 'subdomains', 'checkout', 'audit'].includes(domain[1])) {
    const d = decodeURIComponent(domain[1]);
    if (domain[2] === '/records') return { action: method === 'DELETE' ? `Deleted DNS record ${q.type || ''} ${q.name || ''}`.trim() : `Saved DNS record ${body.type || ''} ${body.name || ''}`.trim(), target: d };
    if (domain[2] === '/dns-move') return { action: 'Moved DNS to Lyrcloud', target: d };
    if (domain[2] === '/verify-email') return { action: 'Resent the registrant email check', target: d };
    if (method === 'PATCH' || method === 'PUT') {
      const changed = Object.keys(body);
      if (changed.includes('autoRenew')) return { action: `Turned auto-renew ${on(body.autoRenew)}`, target: d };
      if (changed.includes('nameservers')) return { action: 'Changed name servers', target: d };
      if (changed.includes('locked')) return { action: `${body.locked ? 'Locked' : 'Unlocked'} the domain`, target: d };
      return { action: `Changed domain settings (${changed.join(', ')})`, target: d };
    }
  }
  if (path.startsWith('/domains/plan')) return { action: method === 'DELETE' ? 'Cancelled the plan' : `Changed the plan${body.plan ? ` to ${body.plan}` : ''}`, target: '' };
  if (path.startsWith('/domains/subdomains')) return { action: `${method === 'DELETE' ? 'Released' : method === 'POST' ? 'Claimed' : 'Changed'} a lyr.cloud address`, target: decodeURIComponent(path.split('/')[3] || body.label || '') };
  if (path.startsWith('/admin/')) return { action: `Admin: ${method} ${path.replace(/^\/admin\//, '')}`, target: '' };
  return { action: `${method} ${path}`, target: '' };
}

// Shortens a user agent to "Chrome on macOS", "lyrcloud CLI 0.23.0"…
export function browserOf(ua = '') {
  const s = String(ua);
  const cli = s.match(/^lyrcloud\/(\S+)/i) || (s.startsWith('node') ? ['', ''] : null);
  if (cli) return `lyrcloud CLI${cli[1] ? ` ${cli[1]}` : ''}`;
  const name = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : s.split(/[ /]/)[0] || 'Unknown';
  const os = /Windows/.test(s) ? 'Windows' : /iPhone|iPad/.test(s) ? 'iOS' : /Android/.test(s) ? 'Android' : /Mac OS X/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : '';
  return os ? `${name} on ${os}` : name;
}

// deps: { ddb, TABLE, commands: { PutCommand, QueryCommand }, now }
export function createAudit({ ddb, TABLE, commands, now = Date.now }) {
  const { PutCommand, QueryCommand } = commands;

  async function record(who, event, status) {
    const method = event.requestContext?.http?.method;
    const path = event.requestContext?.http?.path || '';
    const { action, target } = describe(method, path, event);
    const at = new Date(now()).toISOString();
    await ddb.send(new PutCommand({
      TableName: TABLE,
      Item: {
        pk: `audit#${who.userId}`, sk: `${at}#${randomBytes(4).toString('hex')}`,
        at, action: action.slice(0, 300), target: String(target || '').slice(0, 200), ok: status < 400, status,
        actor: who.email || who.userId, ip: event.requestContext?.http?.sourceIp || '', browser: browserOf(event.requestContext?.http?.userAgent || event.headers?.['user-agent']),
        expiresAt: Math.floor(now() / 1000) + KEEP_DAYS * 86400,
      },
    }));
  }

  // Runs a change and logs it, whatever its outcome; a failure to log never fails the change.
  async function audited(who, event, run) {
    const method = event.requestContext?.http?.method;
    let response;
    try {
      response = await run();
    } catch (err) {
      if (method !== 'GET') await record(who, event, 500).catch(() => {});
      throw err;
    }
    if (method !== 'GET' && method !== 'OPTIONS') await record(who, event, response?.statusCode || 200).catch((err) => console.error('audit log failed', err.name, err.message));
    return response;
  }

  async function list(ownerId, { before, limit = PAGE } = {}) {
    const page = await ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: before ? 'pk = :pk AND sk < :before' : 'pk = :pk',
      ExpressionAttributeValues: { ':pk': `audit#${ownerId}`, ...(before ? { ':before': String(before) } : {}) },
      ScanIndexForward: false,
      Limit: Math.min(Number(limit) || PAGE, 200),
    }));
    const entries = (page.Items || []).map(({ sk, at, action, target, ok, status, actor, ip, browser }) => ({ id: sk, at, action, target, ok, status, actor, ip, browser }));
    return { entries, next: page.LastEvaluatedKey ? page.LastEvaluatedKey.sk : null, keepDays: KEEP_DAYS };
  }

  return { record, audited, list };
}
