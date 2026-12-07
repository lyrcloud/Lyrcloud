// The weekly site report: every Monday each site owner gets one email about all their sites on Lyrcloud: traffic,
// attacks blocked, DMARC pass rate and email security grade, and anything that needs their attention.
//
// The "WeeklyReportRule" (infra/aws/domains.yml) calls the domains function hourly on Monday mornings with
// { task: "weekly-report" }; owners already sent this week ("reportsent#<owner>" / "<week>") are skipped, so a run
// that runs out of time is finished by the next one. Every email carries a signed one-click unsubscribe link
// (GET /public/reports/unsubscribe?u=<owner>&t=<signature>), which sets "reportpref#<owner>" / "pref".
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const num = (n) => Number(n || 0).toLocaleString('en-US');

// ISO week label, e.g. "2026-W50" (Monday-based), so a week is sent once whatever hour the run lands on.
export function weekOf(ms) {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((d - firstThursday) / 86_400_000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

// What an owner should look at for one site. Each item: [level, text].
export function attention(site, { check, security } = {}) {
  const out = [];
  if (site.status !== 'active') out.push(['bad', 'Name servers aren’t pointed at Lyrcloud yet, so nothing else works for this site.']);
  if (site.cdn?.status === 'error') out.push(['bad', `The CDN needs attention${site.cdn.message ? `: ${site.cdn.message}` : ''}.`]);
  if (site.protect?.attack === 'on') out.push(['warn', 'Under Attack mode is on. Turn it off once the attack is over, since API clients and feeds can’t get through.']);
  if (site.cdn?.status === 'live' && site.protect?.firewall !== 'on') out.push(['warn', 'The Lyr Shield firewall is off. It’s free: switch it on under Security & rules.']);
  if (security?.blocked >= 500 && site.protect?.attack !== 'on') out.push(['warn', `Lyr Shield blocked ${num(security.blocked)} attacks this week. Check Security events for addresses worth blocking.`]);
  if (check && ['D', 'F'].includes(check.grade)) {
    const failing = check.checks.filter((c) => c.status === 'fail').map((c) => c.label);
    out.push(['bad', `Email security grade ${check.grade}${failing.length ? ` (${failing.join(', ')} failing)` : ''}: others can send mail as this domain.`]);
  }
  return out;
}

const pct = (n, of) => (of ? `${Math.round((n / of) * 100)}%` : '—');

// One email for an owner: rows is [{ site, stats, security, dmarc, check }].
export function reportEmail(rows, { dashboard = 'https://www.lyrcloud.com/dash/', unsubscribeUrl, week }) {
  const issues = rows.reduce((n, r) => n + attention(r.site, r).length, 0);
  const blocked = rows.reduce((n, r) => n + (r.security?.blocked || 0), 0);
  const requests = rows.reduce((n, r) => n + (r.stats?.requests || 0), 0);
  const subject = issues
    ? `Your Lyrcloud week: ${issues} thing${issues === 1 ? '' : 's'} to look at`
    : `Your Lyrcloud week: ${num(requests)} requests, ${num(blocked)} attacks blocked`;
  const lines = [];
  const blocks = [];
  for (const r of rows) {
    const { site, stats, security, dmarc, check } = r;
    const link = `${dashboard}#/zones/${encodeURIComponent(site.domain)}/overview`;
    const facts = [
      stats ? `${num(stats.requests)} requests` : null,
      stats && stats.cacheHitRate !== null && stats.cacheHitRate !== undefined ? `${Math.round(stats.cacheHitRate * 100)}% from cache` : null,
      security ? `${num(security.blocked)} attacks blocked` : null,
      dmarc?.messages ? `${pct(dmarc.pass, dmarc.messages)} of ${num(dmarc.messages)} emails passed DMARC` : null,
      check ? `email grade ${check.grade}` : null,
    ].filter(Boolean);
    const todo = attention(site, r);
    lines.push(`${site.domain}\n  ${facts.join(' · ') || 'No traffic data yet'}${todo.map(([, t]) => `\n  ! ${t}`).join('')}\n  ${link}`);
    blocks.push(`<div style="border:1px solid #e3e6ea;border-radius:12px;padding:14px 16px;margin:0 0 12px">
<div style="font-weight:700;font-size:16px"><a href="${esc(link)}" style="color:#1d1f23;text-decoration:none">${esc(site.domain)}</a></div>
<div style="color:#555;margin:4px 0 0">${esc(facts.join(' · ') || 'No traffic data yet')}</div>
${todo.map(([level, t]) => `<div style="margin:8px 0 0;padding:8px 10px;border-radius:8px;background:${level === 'bad' ? '#fdecea' : '#fff4e5'};color:${level === 'bad' ? '#b71c1c' : '#8a4b00'}">${esc(t)}</div>`).join('')}
</div>`);
  }
  const intro = issues ? `${issues} thing${issues === 1 ? '' : 's'} on your sites could use a look this week.` : 'All quiet on your sites this week.';
  const text = [`Your Lyrcloud week (${week})`, '', intro, '', ...lines, '', `Dashboard: ${dashboard}`, `Stop these weekly emails: ${unsubscribeUrl}`].join('\n');
  const html = `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1d1f23;line-height:1.5;max-width:600px;margin:24px auto;padding:0 16px">
<h2 style="margin:0 0 4px">Your Lyrcloud week</h2><p style="color:#666;margin:0 0 16px">${esc(week)} · ${esc(intro)}</p>
${blocks.join('\n')}
<p><a href="${esc(dashboard)}" style="display:inline-block;background:#1f6feb;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Open the dashboard</a></p>
<p style="color:#888;font-size:12px">You get this because you have sites on Lyrcloud. <a href="${esc(unsubscribeUrl)}" style="color:#888">Stop these weekly emails</a>.</p>
</body></html>`;
  return { subject, text, html };
}

// deps:
//   ddb, TABLE, commands { GetCommand, PutCommand }
//   listSites() -> site items; facts(site) -> { stats, security, dmarc, check } (each may be null)
//   send({ to, subject, text, html, unsubscribeUrl }); apiBase (for the unsubscribe link); now
export function createReports({ ddb, TABLE, commands, listSites, facts, send, apiBase, now = Date.now }) {
  const { GetCommand, PutCommand } = commands;
  const get = async (Key) => (await ddb.send(new GetCommand({ TableName: TABLE, Key }))).Item;

  let secret = null;
  async function key() {
    if (secret) return secret;
    const stored = await get({ pk: '#config', sk: 'report-secret' });
    if (stored?.value) return (secret = stored.value);
    const value = randomBytes(32).toString('hex');
    try {
      await ddb.send(new PutCommand({ TableName: TABLE, Item: { pk: '#config', sk: 'report-secret', value }, ConditionExpression: 'attribute_not_exists(pk)' }));
      return (secret = value);
    } catch (err) {
      if (err.name !== 'ConditionalCheckFailedException') throw err;
      return (secret = (await get({ pk: '#config', sk: 'report-secret' })).value);
    }
  }
  const sign = async (ownerId) => createHmac('sha256', await key()).update(`report-unsubscribe\n${ownerId}`).digest('hex').slice(0, 32);
  const unsubscribeUrl = async (ownerId) => `${apiBase}/public/reports/unsubscribe?u=${encodeURIComponent(ownerId)}&t=${await sign(ownerId)}`;

  // only: one site's owner (a preview from the console: { task: 'weekly-report', only: 'example.com' }).
  async function run({ deadlineMs = now() + 100_000, only = null } = {}) {
    const week = weekOf(now());
    const byOwner = new Map();
    const all = await listSites();
    const onlyOwner = only ? all.find((s) => s.domain === only)?.ownerId || '-' : null;
    for (const site of all) {
      if (!site.ownerId || !site.ownerEmail || (onlyOwner && site.ownerId !== onlyOwner)) continue;
      if (!byOwner.has(site.ownerId)) byOwner.set(site.ownerId, []);
      byOwner.get(site.ownerId).push(site);
    }
    const result = { week, owners: byOwner.size, sent: 0, skipped: 0, unfinished: 0 };
    for (const [ownerId, owned] of byOwner) {
      if (now() > deadlineMs) {
        result.unfinished += 1;
        continue;
      }
      if ((await get({ pk: `reportpref#${ownerId}`, sk: 'pref' }))?.weekly === false || await get({ pk: `reportsent#${ownerId}`, sk: week })) {
        result.skipped += 1;
        continue;
      }
      const rows = [];
      for (const site of owned.sort((a, b) => a.domain.localeCompare(b.domain)).slice(0, 25)) {
        rows.push({ site, ...(await facts(site).catch((err) => { console.error('report facts failed', site.domain, err.name, err.message); return {}; })) });
      }
      const url = await unsubscribeUrl(ownerId);
      await send({ to: owned[0].ownerEmail, ...reportEmail(rows, { unsubscribeUrl: url, week }), unsubscribeUrl: url });
      await ddb.send(new PutCommand({ TableName: TABLE, Item: { pk: `reportsent#${ownerId}`, sk: week, at: new Date(now()).toISOString(), expiresAt: Math.floor(now() / 1000) + 60 * 86400 } }));
      result.sent += 1;
    }
    console.log(JSON.stringify({ event: 'weekly report', ...result }));
    return result;
  }

  // The unsubscribe link (and ?on=1 to come back). Answers a small HTML page.
  async function unsubscribe(query = {}) {
    const ownerId = String(query.u || '');
    const given = Buffer.from(String(query.t || ''));
    const expected = Buffer.from(ownerId ? await sign(ownerId) : 'x');
    const page = (title, body) => ({
      statusCode: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      body: `<!doctype html><meta name=viewport content="width=device-width"><title>${esc(title)}</title><body style="font:16px system-ui;max-width:520px;margin:15vh auto;padding:0 16px;color:#1d1f23"><h2>${esc(title)}</h2><p>${body}</p></body>`,
    });
    if (!ownerId || given.length !== expected.length || !timingSafeEqual(given, expected)) return page('That link didn’t work', 'Use the link from your latest weekly email.');
    const on = query.on === '1';
    await ddb.send(new PutCommand({ TableName: TABLE, Item: { pk: `reportpref#${ownerId}`, sk: 'pref', weekly: on, at: new Date(now()).toISOString() } }));
    const again = `?u=${encodeURIComponent(ownerId)}&t=${esc(query.t)}${on ? '' : '&on=1'}`;
    return on
      ? page('Weekly reports are back on', `You’ll get your next one on Monday. <a href="${again}">Stop them again</a>.`)
      : page('You won’t get weekly reports any more', `Attack emails and account emails still come. <a href="${again}">Changed your mind? Turn them back on</a>.`);
  }

  return { run, unsubscribe, unsubscribeUrl };
}
