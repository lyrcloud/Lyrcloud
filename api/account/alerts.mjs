// Lyr Watch: security alerts for the admin, across Lyrcloud, the other Lyr products and customers' sites and apps.
// Runs every 15 minutes (lyrcloud-security-alerts, infra/aws/account-api.yml), looks at what happened since the
// last run, emails the admin a digest of anything new and keeps it for the admin console (GET /admin/alerts).
//
// What it watches (all free to read):
//   shield    Lyr Shield's edge blocks ("shield <why> <host> <ip>" in the CloudFront Function logs) for
//             lyrcloud.com, Lyrshop and every customer site on Lyrcloud Sites: one IP blocked again and again,
//             or a site getting a lot of blocked requests at once
//   sign-ups  sign-ups refused by POST /public/sign-up and the pool's trigger, and tries to skip the API
//   accounts  waves of new unconfirmed accounts, and new accounts with throwaway emails or keyboard-mash names
//             (Google sign-ins and the Lyrtrip pool don't go through the sign-up checks), in every user pool
//   aws       risky AWS account events from CloudTrail's free event history: the root user, failed console
//             sign-ins, new IAM users or access keys, policy changes on users, MFA removed, logging turned off
//   apis      bursts of 4xx/5xx responses on every API Gateway API (each product's, customers' Functions apps)
//             and Lambda throttling (the account runs 10 functions at once), which is what a flood looks like
// The same alert (same IP, site, event...) is raised at most once every 6 hours.
// Alerts live in the admin console (Security tab, the bell in the top bar). Email is a setting the super admin
// picks (EMAIL_MODES): by default only critical alerts, the AWS account ones, are emailed.
// Site owners are told too: a customer site with OWNER_SITE_BLOCKS or more Lyr Shield blocks in a run gets an
// email to its owner (at most once a day), unless they turned attack emails off on the site's Security page.
import { signUpProblem } from '../auth-guard/rules.mjs';

export const THRESHOLDS = {
  shieldIp: 10, // blocks from one IP in one run
  shieldSite: 50, // blocks on one site in one run
  signUpsRefused: 5,
  gateSkips: 3, // sign-ups sent straight to Cognito
  newUnconfirmed: 5,
  api4xx: 300,
  api5xx: 50,
  throttles: 20,
};
export const REPEAT_HOURS = 6;
export const OWNER_HOLD_HOURS = 24;
// What reaches the super admin's inbox. Everything is in the admin console either way.
//   critical  only AWS account events (root keys from a new IP, new IAM users or keys, logging off...), at once
//   daily     critical ones at once, plus one summary of the last 24 hours at DIGEST_HOUR UTC
//   all       every new alert, every 15 minutes (the old behaviour)
//   off       no email
export const EMAIL_MODES = ['critical', 'daily', 'all', 'off'];
export const DEFAULT_EMAIL_MODE = 'critical';
export const DIGEST_HOUR = 8;
export const isCritical = (alert) => alert.kind === 'aws';
export const emailModeOf = (config) => (EMAIL_MODES.includes(config?.email) ? config.email : DEFAULT_EMAIL_MODE);
const KEEP_DAYS = 30;
const MAX_WINDOW_MS = 2 * 3600 * 1000;
const TRAIL_DELAY_MS = 20 * 60 * 1000; // CloudTrail events arrive up to ~15 minutes late
export const TRAIL_EVENTS = [
  'ConsoleLogin', 'CreateUser', 'CreateAccessKey', 'CreateLoginProfile', 'UpdateLoginProfile', 'AttachUserPolicy',
  'PutUserPolicy', 'AddUserToGroup', 'DeactivateMFADevice', 'DeleteVirtualMFADevice', 'DeleteTrail', 'StopLogging',
];

export function productOfHost(host) {
  const h = String(host || '').toLowerCase().replace(/^www\./, '');
  if (h === 'lyrcloud.com' || h.endsWith('.lyrcloud.com')) return 'Lyrcloud';
  if (h === 'lyrshop.com' || h.endsWith('.lyrshop.com')) return 'Lyrshop';
  if (h === 'lyrsoft.com') return 'Lyrsoft';
  if (h === 'lyrpay.com') return 'Lyrpay';
  if (h === 'lyrtrip.com') return 'Lyrtrip';
  return 'Customer site';
}

export function productOfApi(name) {
  const n = String(name || '').toLowerCase();
  if (n.startsWith('lyrcloud-functions-ingress') || n.startsWith('lyrcloud-realtime')) return 'Customer apps (Functions)';
  for (const [prefix, product] of [['lyrcloud', 'Lyrcloud'], ['lyrshop', 'Lyrshop'], ['lyrsoft', 'Lyrsoft'], ['lyrpay', 'Lyrpay'], ['lyrtrip', 'Lyrtrip']]) {
    if (n.startsWith(prefix)) return product;
  }
  return 'Other';
}

// "<request id> shield sql injection www.lyrcloud.com 1.2.3.4" -> { why, host, ip }
export function parseShield(messages) {
  const out = [];
  for (const message of messages) {
    const text = String(message);
    const at = text.indexOf(' shield ');
    if (at < 0 && !text.startsWith('shield ')) continue;
    const words = (at >= 0 ? text.slice(at + 8) : text.slice(7)).trim().split(/\s+/);
    if (words.length < 3) continue;
    out.push({ ip: words.pop(), host: words.pop(), why: words.join(' ') });
  }
  return out;
}

const list = (items, n = 3) => [...items].slice(0, n).join(', ') + (items.size > n || items.length > n ? '…' : '');

export function shieldAlerts(blocks, t = THRESHOLDS) {
  const byIp = new Map();
  const bySite = new Map();
  for (const b of blocks) {
    const ip = byIp.get(b.ip) || byIp.set(b.ip, { count: 0, hosts: new Set(), why: new Set() }).get(b.ip);
    ip.count++;
    ip.hosts.add(b.host);
    ip.why.add(b.why);
    const site = bySite.get(b.host) || bySite.set(b.host, { count: 0, ips: new Set(), why: new Set() }).get(b.host);
    site.count++;
    site.ips.add(b.ip);
    site.why.add(b.why);
  }
  const alerts = [];
  for (const [host, s] of bySite) {
    if (s.count < t.shieldSite) continue;
    alerts.push({
      id: `shield-site#${host}`, severity: 'high', kind: 'shield', product: productOfHost(host),
      title: `${host} is under attack: ${s.count} requests blocked`,
      detail: `Lyr Shield blocked ${s.count} requests from ${s.ips.size} IP${s.ips.size === 1 ? '' : 's'} (${list(s.why)}).`,
    });
  }
  for (const [ip, s] of byIp) {
    if (s.count < t.shieldIp) continue;
    alerts.push({
      id: `shield-ip#${ip}`, severity: 'medium', kind: 'shield', product: productOfHost([...s.hosts][0]),
      title: `${ip} blocked ${s.count} times`,
      detail: `Attacks on ${list(s.hosts)} (${list(s.why)}). Lyr Shield blocked every one.`,
    });
  }
  return alerts;
}

// Log lines from the trigger and the sign-up API: {"event":"sign-up refused","reason":...,"ip"?...}
export function signUpAlerts(records, t = THRESHOLDS) {
  const refused = records.filter((r) => r.event === 'sign-up refused');
  const alerts = [];
  const skips = refused.filter((r) => r.reason === 'not-through-gate');
  if (skips.length >= t.gateSkips) {
    alerts.push({
      id: 'signup-gate', severity: 'medium', kind: 'sign-ups', product: 'Lyrcloud',
      title: `${skips.length} sign-ups sent straight to Cognito`,
      detail: 'Someone is scripting sign-ups against the user pool, skipping the website. All were refused.',
    });
  }
  const checked = refused.filter((r) => r.reason !== 'not-through-gate');
  if (checked.length >= t.signUpsRefused) {
    const reasons = new Map();
    for (const r of checked) reasons.set(r.reason, (reasons.get(r.reason) || 0) + 1);
    const ips = new Set(checked.map((r) => r.ip).filter(Boolean));
    alerts.push({
      id: 'signup-wave', severity: 'medium', kind: 'sign-ups', product: 'Lyrcloud',
      title: `${checked.length} sign-ups refused`,
      detail: `Reasons: ${[...reasons].map(([k, v]) => `${k} ${v}`).join(', ')}${ips.size ? `; from ${ips.size} IP${ips.size === 1 ? '' : 's'}` : ''}. A bot wave, most likely.`,
    });
  }
  return alerts;
}

const attr = (user, name) => (user.Attributes || []).find((a) => a.Name === name)?.Value || '';

export function accountAlerts(users, poolName, since, t = THRESHOLDS) {
  const fresh = users.filter((u) => new Date(u.UserCreateDate).getTime() > since);
  const alerts = [];
  const unconfirmed = fresh.filter((u) => u.UserStatus === 'UNCONFIRMED');
  if (unconfirmed.length >= t.newUnconfirmed) {
    alerts.push({
      id: `accounts-wave#${poolName}`, severity: 'medium', kind: 'accounts', product: poolName === 'lyrtrip-users' ? 'Lyrtrip' : 'Lyrcloud',
      title: `${unconfirmed.length} new unconfirmed accounts in ${poolName}`,
      detail: `Recent: ${unconfirmed.slice(0, 5).map((u) => attr(u, 'email')).join(', ')}. Bot sign-ups make Cognito email strangers.`,
    });
  }
  for (const u of fresh) {
    const problem = signUpProblem(attr(u, 'email'), attr(u, 'name'));
    if (!problem) continue;
    alerts.push({
      id: `account#${u.Username}`, severity: 'low', kind: 'accounts', product: poolName === 'lyrtrip-users' ? 'Lyrtrip' : 'Lyrcloud',
      title: `Suspicious new account: ${attr(u, 'email')}`,
      detail: `${problem.replace(/-/g, ' ')} · name "${attr(u, 'name')}" · ${u.UserStatus} · pool ${poolName}. Disable it in the Users tab if it's junk.`,
    });
  }
  return alerts;
}

// Calls an AWS service makes for you (CloudFormation creating roles, Lambda decrypting its settings) carry the
// service as their source; they're never a person.
export const byService = (rec) => Boolean(rec.invokedBy) || /amazonaws\.com$|^AWS Internal$/.test(String(rec.sourceIPAddress || ''));
export const ROOT_IP_HOLD_DAYS = 30;

// CloudTrail LookupEvents items (CloudTrailEvent is the JSON record). This account's own command line signs
// in with root access keys, so root calls alone aren't news: root use from an IP that hasn't used them in
// ROOT_IP_HOLD_DAYS is (a leaked key looks exactly like that), as is any of TRAIL_EVENTS or a root sign-in.
export function trailAlerts(events) {
  const alerts = [];
  const rootIps = new Map();
  for (const e of events) {
    let rec;
    try {
      rec = JSON.parse(e.CloudTrailEvent || '{}');
    } catch {
      continue;
    }
    if (byService(rec)) continue;
    const root = rec.userIdentity?.type === 'Root';
    const who = root ? 'the root user' : rec.userIdentity?.arn?.split(':').pop() || e.Username || 'someone';
    const from = rec.sourceIPAddress ? ` from ${rec.sourceIPAddress}` : '';
    const id = `aws#${e.EventId || rec.eventID}`;
    if (rec.eventName === 'ConsoleLogin') {
      const failed = rec.responseElements?.ConsoleLogin === 'Failure';
      if (!failed && !root) continue;
      alerts.push({
        id, severity: 'high', kind: 'aws', product: 'AWS account',
        title: failed ? `Failed AWS console sign-in for ${who}${from}` : `AWS root user signed in${from}`,
        detail: failed ? `${rec.errorMessage || 'Wrong password'}. If this wasn't you, someone is trying your AWS password.` : 'If this wasn\'t you, change the root password and check MFA now.',
      });
      continue;
    }
    if (TRAIL_EVENTS.includes(rec.eventName)) {
      alerts.push({
        id, severity: 'high', kind: 'aws', product: 'AWS account',
        title: `${rec.eventName} by ${who}${from}`,
        detail: `${rec.errorCode ? `Failed (${rec.errorCode}). ` : ''}New users, keys and policy changes on users are how a break-in stays in. Check it was you.`,
      });
      continue;
    }
    if (root && rec.sourceIPAddress) {
      const seen = rootIps.get(rec.sourceIPAddress) || rootIps.set(rec.sourceIPAddress, { count: 0, names: new Set(), agent: rec.userAgent }).get(rec.sourceIPAddress);
      seen.count++;
      seen.names.add(rec.eventName);
    }
  }
  for (const [ip, seen] of rootIps) {
    alerts.push({
      id: `aws-root-ip#${ip}`, severity: 'high', kind: 'aws', product: 'AWS account', holdDays: ROOT_IP_HOLD_DAYS,
      title: `Root access keys used from a new IP: ${ip}`,
      detail: `${seen.count} call${seen.count === 1 ? '' : 's'} (${list(seen.names)})${seen.agent ? ` with ${String(seen.agent).split(' ')[0]}` : ''}. If this wasn't you, deactivate the root access keys in IAM now.`,
    });
  }
  return alerts;
}

// [{ name, product, c4xx, c5xx }] plus the account's Lambda throttles.
export function apiAlerts(stats, throttles, t = THRESHOLDS) {
  const alerts = [];
  for (const s of stats) {
    if (s.c5xx >= t.api5xx) {
      alerts.push({ id: `api5#${s.name}`, severity: 'medium', kind: 'apis', product: s.product, title: `${s.name}: ${s.c5xx} server errors`, detail: 'A burst of 5xx responses: an outage, or a flood the API can’t keep up with.' });
    }
    if (s.c4xx >= t.api4xx) {
      alerts.push({ id: `api4#${s.name}`, severity: 'medium', kind: 'apis', product: s.product, title: `${s.name}: ${s.c4xx} refused requests`, detail: 'A burst of 4xx responses: scanning, password guessing or a broken client.' });
    }
  }
  if (throttles >= t.throttles) {
    alerts.push({ id: 'lambda-throttles', severity: 'medium', kind: 'apis', product: 'AWS account', title: `${throttles} Lambda calls throttled`, detail: 'The account runs at most 10 functions at once; something is sending a flood of requests.' });
  }
  return alerts;
}

const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 };
const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export const OWNER_SITE_BLOCKS = 25;

// Lyr Shield blocks on customers' sites, per site (www. folded into the domain), busiest first.
export function ownerSiteAttacks(blocks, min = OWNER_SITE_BLOCKS) {
  const bySite = new Map();
  for (const b of blocks) {
    if (productOfHost(b.host) !== 'Customer site') continue;
    const domain = String(b.host).toLowerCase().replace(/^www\./, '');
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) continue;
    const site = bySite.get(domain) || bySite.set(domain, { domain, count: 0, ips: new Map(), why: new Map() }).get(domain);
    site.count++;
    site.ips.set(b.ip, (site.ips.get(b.ip) || 0) + 1);
    site.why.set(b.why, (site.why.get(b.why) || 0) + 1);
  }
  const top = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n);
  return [...bySite.values()].filter((s) => s.count >= min).sort((a, b) => b.count - a.count)
    .map((s) => ({ domain: s.domain, count: s.count, ipCount: s.ips.size, topIps: top(s.ips, 5), reasons: top(s.why, 5) }));
}

export function ownerAttackEmail(attack, dashboard = 'https://www.lyrcloud.com/dashboard.html') {
  const page = `${dashboard}#/zones/${encodeURIComponent(attack.domain)}/events`;
  const subject = `${attack.domain} is under attack: Lyr Shield blocked ${attack.count} requests`;
  const ips = attack.topIps.map(([ip, n]) => `${ip} (${n})`).join(', ');
  const reasons = attack.reasons.map(([why, n]) => `${why} (${n})`).join(', ');
  const text = [
    `Lyr Shield blocked ${attack.count} requests to ${attack.domain} in the last few minutes, from ${attack.ipCount} IP address${attack.ipCount === 1 ? '' : 'es'}.`,
    `Your site is still up: every one of these requests was stopped at the edge.`,
    '', `What they tried: ${reasons}`, `Busiest addresses: ${ips}`, '',
    `See every blocked request, block these addresses, or turn on Under Attack mode (every visitor's browser passes a short check first): ${page}`,
    '', `You get this email at most once a day per site. Turn it off on the same page.`, '— Lyrcloud',
  ].join('\n');
  const html = `<div style="font-family:system-ui,sans-serif;max-width:600px;color:#222">
<h2 style="margin:0 0 8px">${escHtml(attack.domain)} is under attack</h2>
<p>Lyr Shield blocked <b>${attack.count}</b> requests to <b>${escHtml(attack.domain)}</b> in the last few minutes, from ${attack.ipCount} IP address${attack.ipCount === 1 ? '' : 'es'}. Your site is still up: every one of these requests was stopped at the edge.</p>
<p><b>What they tried:</b> ${escHtml(reasons)}<br><b>Busiest addresses:</b> ${escHtml(ips)}</p>
<p>If it keeps up, turn on <b>Under Attack mode</b> on the same page: every visitor's browser passes a short check first, and bots stop at the edge.</p>
<p><a href="${page}" style="display:inline-block;background:#1f6feb;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">See the security events</a></p>
<p style="color:#666;font-size:13px">You get this email at most once a day per site. You can turn it off on the same page.</p></div>`;
  return { subject, text, html };
}

export function digestEmail(alerts, consoleUrl = 'https://www.lyrcloud.com/dashboard.html#/admin?tab=security', { daily = false } = {}) {
  const sorted = [...alerts].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const subject = (daily
    ? `[Lyr Watch] Daily summary: ${sorted.length} alert${sorted.length === 1 ? '' : 's'} in the last 24 hours`
    : `[Lyr Watch] ${sorted.length} security alert${sorted.length === 1 ? '' : 's'}: ${sorted[0].title}`).slice(0, 180);
  const text = [
    ...sorted.map((a) => `${a.severity.toUpperCase()} · ${a.product}\n${a.title}\n${a.detail}\n`),
    `All alerts: ${consoleUrl}`,
  ].join('\n');
  const colour = { high: '#c62828', medium: '#e65100', low: '#546e7a' };
  const html = `<div style="font-family:system-ui,sans-serif;max-width:640px">
<h2 style="margin:0 0 12px">Lyr Watch: ${sorted.length} security alert${sorted.length === 1 ? '' : 's'}</h2>
${sorted.map((a) => `<div style="border-left:4px solid ${colour[a.severity]};padding:8px 12px;margin:0 0 10px;background:#fafafa">
<div style="font-size:12px;color:${colour[a.severity]};font-weight:600">${a.severity.toUpperCase()} · ${escHtml(a.product)}</div>
<div style="font-weight:600;margin:2px 0">${escHtml(a.title)}</div><div style="color:#444">${escHtml(a.detail)}</div></div>`).join('\n')}
<p><a href="${consoleUrl}">Open the Security tab in the admin console</a></p></div>`;
  return { subject, text, html };
}

// deps: { store, sources, send, now }
//   store:   { getState(), putState(state), claim(id, untilMs) -> bool, save(alert), list(n) }
//   sources: { shield(since, until), signUps(since, until), pools(), trail(since, until), apis(since, until) }
//   owners:  optional { owner(domain) -> { email, alerts } | null, send(to, mail) } for site owners' attack emails
export function createWatch({ store, sources, send, owners = null, now = Date.now, thresholds = THRESHOLDS }) {
  async function run() {
    const until = now();
    const state = (await store.getState()) || {};
    const since = Math.max(state.lastRun || until - 15 * 60 * 1000, until - MAX_WINDOW_MS);
    const found = [];
    const stats = {};
    const errors = [];
    const step = async (name, fn) => {
      try {
        await fn();
      } catch (err) {
        errors.push(`${name}: ${err.name || 'Error'} ${err.message || ''}`.trim());
        console.error(`Lyr Watch ${name} failed`, err);
      }
    };
    let blocks = [];
    await step('shield', async () => {
      blocks = parseShield(await sources.shield(since, until));
      stats.shieldBlocks = blocks.length;
      found.push(...shieldAlerts(blocks, thresholds));
    });
    if (owners) {
      await step('owners', async () => {
        stats.ownerEmails = 0;
        for (const attack of ownerSiteAttacks(blocks, thresholds.ownerSite || OWNER_SITE_BLOCKS)) {
          const owner = await owners.owner(attack.domain);
          if (!owner?.email || owner.alerts === false) continue;
          if (!(await store.claim(`owner-site#${attack.domain}`, until + OWNER_HOLD_HOURS * 3600 * 1000))) continue;
          await owners.send(owner.email, ownerAttackEmail(attack));
          stats.ownerEmails++;
        }
      });
    }
    await step('sign-ups', async () => {
      const records = await sources.signUps(since, until);
      stats.signUpsRefused = records.filter((r) => r.event === 'sign-up refused').length;
      found.push(...signUpAlerts(records, thresholds));
    });
    await step('accounts', async () => {
      stats.newAccounts = 0;
      for (const { name, users } of await sources.pools()) {
        stats.newAccounts += users.filter((u) => new Date(u.UserCreateDate).getTime() > since).length;
        found.push(...accountAlerts(users, name, since, thresholds));
      }
    });
    await step('aws', async () => {
      const events = await sources.trail(since - TRAIL_DELAY_MS, until);
      found.push(...trailAlerts(events));
    });
    await step('apis', async () => {
      const { stats: apiStats, throttles } = await sources.apis(since, until);
      stats.api4xx = apiStats.reduce((n, s) => n + s.c4xx, 0);
      stats.api5xx = apiStats.reduce((n, s) => n + s.c5xx, 0);
      found.push(...apiAlerts(apiStats, throttles, thresholds));
    });

    const fresh = [];
    for (const alert of found) {
      // AWS events are one-offs (their id is the event's); the rest may repeat after REPEAT_HOURS.
      const hold = alert.holdDays ? alert.holdDays * 86400000 : alert.kind === 'aws' ? 3 * 86400000 : REPEAT_HOURS * 3600 * 1000;
      const { holdDays, ...kept } = alert;
      if (await store.claim(alert.id, until + hold)) fresh.push({ ...kept, at: new Date(until).toISOString() });
    }
    for (const alert of fresh) await store.save(alert);
    // Email, as the super admin chose. The console shows every alert regardless.
    const mode = emailModeOf(store.getConfig ? await store.getConfig().catch(() => null) : null);
    let emailed = false;
    const mail = async (message) => {
      try {
        emailed = (await send(message)) || emailed;
      } catch (err) {
        errors.push(`email: ${err.name || 'Error'}`);
        console.error('Lyr Watch email failed', err);
      }
    };
    const urgent = fresh.filter((a) => mode === 'all' || ((mode === 'critical' || mode === 'daily') && isCritical(a)));
    if (urgent.length) await mail(digestEmail(urgent));
    if (mode === 'daily' && new Date(until).getUTCHours() === DIGEST_HOUR
      && await store.claim(`digest#${new Date(until).toISOString().slice(0, 10)}`, until + 23 * 3600 * 1000)) {
      const day = (store.list ? await store.list(200) : []).filter((a) => Date.parse(a.at) > until - 86400000);
      if (day.length) await mail(digestEmail(day, undefined, { daily: true }));
    }
    const result = { lastRun: until, since, stats, alerts: fresh.length, emailMode: mode, emailed, errors };
    await store.putState(result);
    console.log(JSON.stringify({ event: 'lyr watch', ...result }));
    return result;
  }
  // Marks the IPs root keys were used from recently as known, without alerting (run once after deploying).
  async function learnRootIps(events) {
    const ips = trailAlerts(events).filter((a) => a.id.startsWith('aws-root-ip#')).map((a) => a.id);
    for (const id of ips) await store.claim(id, now() + ROOT_IP_HOLD_DAYS * 86400000);
    return ips.map((id) => id.split('#')[1]);
  }
  return { run, learnRootIps };
}

export const keepUntil = (ms) => Math.floor(ms / 1000) + KEEP_DAYS * 86400;

// The lyrcloud-security-alerts table: { pk: "alert", sk: "<time>#<id>" } alerts, { pk: "seen#<id>" } repeat
// holds, { pk: "state", sk: "watch" } the last run. Items expire through the expiresAt TTL.
export function createAlertStore(ddb, table, { GetCommand, PutCommand, QueryCommand }) {
  return {
    async getState() {
      return (await ddb.send(new GetCommand({ TableName: table, Key: { pk: 'state', sk: 'watch' } }))).Item?.state || null;
    },
    async putState(state) {
      await ddb.send(new PutCommand({ TableName: table, Item: { pk: 'state', sk: 'watch', state } }));
    },
    async claim(id, holdUntil) {
      try {
        await ddb.send(new PutCommand({
          TableName: table,
          Item: { pk: `seen#${id}`, sk: '-', holdUntil, expiresAt: Math.floor(holdUntil / 1000) },
          ConditionExpression: 'attribute_not_exists(pk) OR holdUntil < :now',
          ExpressionAttributeValues: { ':now': Date.now() },
        }));
        return true;
      } catch (err) {
        if (err.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },
    async save(alert) {
      await ddb.send(new PutCommand({ TableName: table, Item: { pk: 'alert', sk: `${alert.at}#${alert.id}`, ...alert, expiresAt: keepUntil(Date.parse(alert.at)) } }));
    },
    async getConfig() {
      return (await ddb.send(new GetCommand({ TableName: table, Key: { pk: 'config', sk: 'watch' } }))).Item?.config || null;
    },
    async putConfig(config) {
      await ddb.send(new PutCommand({ TableName: table, Item: { pk: 'config', sk: 'watch', config } }));
    },
    // When each staff member last opened the alerts, for the unread count on the bell.
    async getRead(userId) {
      return (await ddb.send(new GetCommand({ TableName: table, Key: { pk: `reader#${userId}`, sk: '-' } }))).Item?.at || null;
    },
    async putRead(userId, at) {
      await ddb.send(new PutCommand({ TableName: table, Item: { pk: `reader#${userId}`, sk: '-', at } }));
    },
    async list(limit = 100) {
      const { Items = [] } = await ddb.send(new QueryCommand({
        TableName: table, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': 'alert' }, ScanIndexForward: false, Limit: limit,
      }));
      return Items.map(({ pk, sk, expiresAt, ...alert }) => alert);
    },
  };
}
