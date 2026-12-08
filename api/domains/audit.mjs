// The audit log: every change an account makes through the domains API (sites, DNS, CDN, security rules, email,
// domains, plans), the functions API (Edge Functions, CI deploys, secrets, tokens, storage, queues, databases…) and the
// account API (profile, mobile number, affiliate program, staff actions on accounts), in words, with who, when, the IP address and the browser. Kept KEEP_DAYS in the domains table:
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

// Functions API calls that use a service rather than change a setting: not logged (they'd drown the log).
const NOT_CHANGES = [
  /^\/ai\//, /^\/browser\//, /^\/email\/send$/, /^\/queues\/[^/]+\/messages$/, /^\/vectors\/[^/]+\/(upsert|query|get|delete)$/,
  /^\/realtime\/(token|publish)$/, /^\/monitors\/(test|[^/]+\/test)$/, /^\/images(\/direct-upload)?$/, /^\/images\/[^/]+\/signed-url$/,
  /^\/workflows\/[^/]+\/instances(\/[^/]+\/events)?$/, /^\/access\/grant$/, /^\/databases\/[^/]+\/(query|batch|exec)$/,
];
const dec = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// The functions API's changes, in words; null for calls that aren't changes.
export function describeFunctions(method, path, body = {}, q = {}) {
  if (NOT_CHANGES.some((re) => re.test(path))) return null;
  const parts = path.split('/').filter(Boolean).map(dec);
  const [area, name, sub, key, more] = parts;
  const verb = method === 'DELETE' ? 'Deleted' : method === 'PUT' ? 'Created' : 'Changed';
  if (area === 'functions' && name) {
    const t = name;
    if (!sub) return { action: method === 'DELETE' ? 'Deleted the function' : 'Deployed the function', target: t };
    if (sub === 'secrets') return { action: method === 'DELETE' ? `Removed secret ${key || ''}`.trim() : `Set secret ${key || ''}`.trim(), target: t };
    if (sub === 'rollback') return { action: body.version ? `Rolled back to release ${body.version}` : 'Rolled back to the previous release', target: t };
    if (sub === 'suspend') return { action: 'Suspended the function', target: t };
    if (sub === 'resume') return { action: 'Resumed the function', target: t };
    if (sub === 'tokens') return { action: method === 'DELETE' ? 'Revoked a deploy token' : `Created a deploy token${body.label ? ` (${String(body.label).slice(0, 60)})` : ''}`, target: t };
    if (sub === 'cache' || sub === 'purge') return { action: body.path ? `Purged the cache for ${body.path}` : body.prefix ? `Purged the cache under ${body.prefix}` : 'Purged the whole cache', target: t };
    return { action: `${method === 'DELETE' ? 'Removed' : 'Changed'} ${parts.slice(2).join(' ')}`, target: t };
  }
  if (area === 'backups') {
    if (!name) return { action: 'Backed up the account now', target: 'Backups' };
    if (sub === 'restore') {
      const c = String(body.collection || '');
      const what = c.startsWith('kv:') ? `key-value namespace ${c.slice(3)}` : c.startsWith('files:') ? `files in bucket ${c.slice(6)}` : c || 'nothing';
      return { action: `Restored ${what} from the ${name} backup`, target: 'Backups' };
    }
  }
  if (area === 'storage') {
    // /storage/kv/{ns}/keys/{key}, /storage/buckets/{b}/objects/{key}
    const store = parts[2];
    const item = parts.slice(4).join('/');
    if (name === 'kv') return { action: method === 'DELETE' ? `Deleted key ${item}` : `Saved key ${item}`, target: `KV ${store}` };
    if (name === 'buckets') return { action: method === 'DELETE' ? `Deleted object ${item}` : `Uploaded object ${item}`, target: `bucket ${store}` };
  }
  if (area === 'databases') {
    if (!name) return { action: `Created database ${body.name || ''}`.trim(), target: body.name || '' };
    if (name === 'resume') return { action: 'Paid from credit and resumed paused databases', target: '' };
    if (sub === 'connect') return { action: `Created a ${body.minutes || 15}-minute database password`, target: name };
    if (!sub) return { action: method === 'DELETE' ? 'Deleted the database' : method === 'PUT' ? 'Created the database' : 'Changed the database', target: name };
    return { action: `Database: ${parts.slice(2).join(' ')}`, target: name };
  }
  if (area === 'queues' && name) {
    if (!sub) return { action: `${verb} the queue`, target: name };
    if (sub === 'replay') return { action: 'Replayed the dead letters', target: name };
    if (sub === 'dead') return { action: 'Dropped the dead letters', target: name };
  }
  if (area === 'vectors' && name && !sub) return { action: `${verb} the vector index${body.dimensions ? ` (${body.dimensions} dimensions)` : ''}`, target: name };
  if (area === 'email') {
    if (name === 'domains' && sub) return { action: method === 'DELETE' ? 'Stopped sending email from the domain' : 'Added a sending domain', target: sub };
    if (name === 'pause') return { action: 'Staff: lifted an email sending pause', target: String(body.userId || '') };
  }
  if (area === 'realtime' && name === 'disconnect') return { action: body.user ? `Disconnected user ${body.user}` : 'Disconnected every connection', target: 'Realtime' };
  if (area === 'workflows' && name) {
    if (!sub) return { action: 'Deleted the workflow', target: name };
    if (sub === 'instances' && more) return { action: `${more === 'terminate' ? 'Terminated' : more === 'resume' ? 'Resumed' : 'Changed'} instance ${key}`, target: name };
  }
  if (area === 'images' && name) return { action: method === 'DELETE' ? 'Deleted the image' : `Changed the image${body.private !== undefined ? ` (${body.private ? 'private' : 'public'})` : ''}`, target: name };
  if (area === 'challenge' && name === 'sites') {
    if (!sub) return { action: `Added a challenge site${body.name ? ` (${body.name})` : ''}`, target: (body.hosts || []).join(', ') };
    if (key === 'rotate-secret') return { action: 'Rotated the challenge site secret', target: sub };
    return { action: method === 'DELETE' ? 'Deleted the challenge site' : 'Changed the challenge site', target: sub };
  }
  if (area === 'monitors') {
    if (!name) return { action: `Added an uptime monitor`, target: String(body.url || '') };
    if (name === 'pages') return { action: sub ? (method === 'DELETE' ? 'Deleted the status page' : 'Changed the status page') : `Created status page ${body.slug || ''}`.trim(), target: sub || String(body.slug || '') };
    if (!sub) return { action: method === 'DELETE' ? 'Deleted the uptime monitor' : body.paused !== undefined && Object.keys(body).length === 1 ? (body.paused ? 'Paused the uptime monitor' : 'Resumed the uptime monitor') : 'Changed the uptime monitor', target: name };
  }
  if (area === 'links') {
    if (!name) return { action: `Created a short link${body.slug ? ` /${body.slug}` : ''}`, target: String(body.target || '').slice(0, 200) };
    if (name === 'domains') {
      if (!sub) return { action: 'Added a short-link domain', target: String(body.domain || '') };
      if (key === 'root') return { action: `Pointed the bare domain at ${body.target || '?'}`, target: sub };
      return { action: 'Removed the short-link domain', target: sub };
    }
    if (!sub) return { action: method === 'DELETE' ? 'Deleted the short link' : `Changed the short link${body.target ? ` → ${body.target}` : ''}`, target: name };
  }
  if (area === 'admin') return { action: `Admin: ${method} ${parts.slice(1).join('/')}`, target: '' };
  return { action: `${method} ${path}`, target: '' };
}

const ACCOUNT_ADMIN = /^\/admin\/(users|settings|updates|affiliates)(\/|$)/;

// The account API's changes, in words.
export function describeAccount(method, path, body = {}) {
  if (path === '/me') {
    const keys = Object.keys(body);
    const bits = [];
    if ('name' in body) bits.push(`changed the name to ${String(body.name).trim().slice(0, 80)}`);
    if ('avatar' in body) bits.push('changed the picture');
    if ('plan' in body) bits.push(`picked the ${body.plan} plan`);
    if ('emailUpdates' in body) bits.push(`turned product update emails ${on(body.emailUpdates)}`);
    const text = bits.length ? bits.join(', ') : `changed the profile (${keys.join(', ')})`;
    return { action: text[0].toUpperCase() + text.slice(1), target: 'Profile' };
  }
  if (path === '/me/phone') return { action: method === 'DELETE' ? 'Removed the mobile number' : 'Asked for a code to verify a mobile number', target: 'Profile' };
  if (path === '/me/phone/verify') return { action: 'Verified a mobile number', target: 'Profile' };
  const aff = path.match(/^\/affiliate\/(claim|code|payout-method|payouts|partner)$/);
  if (aff) {
    const map = {
      claim: `Joined through referral code ${body.code || ''}`.trim(),
      code: `Changed the affiliate code to ${body.code || '?'}`,
      'payout-method': `Set the payout method to ${body.method || '?'}`,
      payouts: 'Asked for an affiliate payout',
      partner: `Applied to be a partner${body.company ? ` (${String(body.company).slice(0, 80)})` : ''}`,
    };
    return { action: map[aff[1]], target: 'Affiliate program' };
  }
  const user = path.match(/^\/admin\/users\/([^/]+)(\/sign-out)?$/);
  if (user) {
    const id = dec(user[1]);
    if (user[2]) return { action: 'Staff: signed the account out everywhere', target: id };
    if (method === 'DELETE') return { action: 'Staff: deleted the account', target: id };
    const bits = [];
    if ('role' in body) bits.push(`role → ${body.role}`);
    if ('plan' in body) bits.push(`plan → ${body.plan}`);
    if ('disabled' in body) bits.push(body.disabled ? 'disabled it' : 'enabled it');
    if ('name' in body) bits.push('name');
    return { action: `Staff: changed the account (${bits.join(', ') || Object.keys(body).join(', ')})`, target: id };
  }
  if (path === '/admin/settings') return { action: body.announcement ? 'Admin: set the site announcement' : 'Admin: cleared the site announcement', target: '' };
  if (path === '/admin/updates') return { action: body.updateId ? 'Admin: carried on sending a product update' : `Admin: emailed a product update${body.subject ? ` (${String(body.subject).slice(0, 80)})` : ''}`, target: '' };
  const adminAff = path.match(/^\/admin\/affiliates\/([^/]+)(?:\/payouts\/([^/]+))?$/);
  if (adminAff) {
    if (adminAff[1] === 'settings') return { action: 'Admin: changed the affiliate program settings', target: '' };
    if (adminAff[2]) return { action: `Admin: marked a payout ${body.status || '?'}`, target: dec(adminAff[1]) };
    return { action: `Staff: changed the affiliate (${Object.keys(body).join(', ')})`, target: dec(adminAff[1]) };
  }
  return { action: `${method} ${path}`, target: '' };
}

// What a request did, in words: { action, target }, or null when it changed nothing worth logging.
export function describe(method, path, event = {}) {
  const body = safeJson(event);
  const q = event.queryStringParameters || {};
  if (path === '/me' || path.startsWith('/me/') || path.startsWith('/affiliate/') || ACCOUNT_ADMIN.test(path)) return describeAccount(method, path, body);
  if (!path.startsWith('/domains') && !path.startsWith('/admin/')) return describeFunctions(method, path, body, q);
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
    const restore = part.match(/^\/backups\/([0-9-]+)\/restore$/);
    if (restore && method === 'POST') {
      const what = [body.dns !== false ? 'DNS records' : null, body.rules === true ? 'security rules' : null].filter(Boolean).join(' and ') || 'nothing';
      return { action: `Restored ${what} from the ${restore[1]} backup`, target: domain };
    }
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
    const described = describe(method, path, event);
    if (!described) return;
    const { action, target } = described;
    const at = new Date(now()).toISOString();
    await ddb.send(new PutCommand({
      TableName: TABLE,
      Item: {
        pk: `audit#${who.userId}`, sk: `${at}#${randomBytes(4).toString('hex')}`,
        at, area: path.split('/')[1] || '', action: action.slice(0, 300), target: String(target || '').slice(0, 200), ok: status < 400, status,
        actor: who.actor || who.email || who.userId, ip: event.requestContext?.http?.sourceIp || '', browser: browserOf(event.requestContext?.http?.userAgent || event.headers?.['user-agent']),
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
    const entries = (page.Items || []).map(({ sk, at, area, action, target, ok, status, actor, ip, browser }) => ({ id: sk, at, area: area || 'domains', action, target, ok, status, actor, ip, browser }));
    return { entries, next: page.LastEvaluatedKey ? page.LastEvaluatedKey.sk : null, keepDays: KEEP_DAYS };
  }

  return { record, audited, list };
}
