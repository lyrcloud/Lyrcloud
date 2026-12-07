// Email security check for any domain (the free tool at lyrcloud.com/tools/email-check/, and each site's DMARC
// tab): MX, SPF (one record, a strict ending, at most 10 DNS lookups), DMARC (policy, reports), DKIM on common
// selectors, MTA-STS, TLS reporting and BIMI. DNS lookups only; graded A–F with a fix for every problem.
import { promises as dnsPromises } from 'node:dns';
import { DMARC_ADDRESS, dmarcTags } from './dmarc.mjs';

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const DKIM_SELECTORS = ['google', 'selector1', 'selector2', 'default', 'k1', 'k2', 's1', 's2', 'dkim', 'mail', 'smtp', 'mandrill', 'mxvault', 'zoho', 'protonmail', 'fm1', 'sig1'];
const SPF_LOOKUP_TERMS = /^(?:[+~?-])?(include:|a\b|a:|a\/|mx\b|mx:|mx\/|ptr\b|ptr:|exists:|redirect=)/i;

export const cleanCheckDomain = (value) => {
  const d = String(value || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^.*@/, '').replace(/[/?#].*$/, '').replace(/\.$/, '');
  return DOMAIN_RE.test(d) ? d : null;
};

// A resolver that answers [] for names that don't exist, and gives up after `timeoutMs`.
export function dnsResolver({ timeoutMs = 2500 } = {}) {
  const resolver = new dnsPromises.Resolver({ timeout: timeoutMs, tries: 2 });
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  const soft = (p) => p.catch((err) => {
    if (['ENOTFOUND', 'ENODATA', 'ENONAME', 'NXDOMAIN'].includes(err.code)) return [];
    throw err;
  });
  return {
    txt: async (name) => (await soft(resolver.resolveTxt(name))).map((parts) => parts.join('')),
    mx: (name) => soft(resolver.resolveMx(name)),
  };
}

// Counts the DNS lookups an SPF record makes, following include: and redirect= (RFC 7208 allows 10).
export async function spfLookups(record, txt, depth = 0, seen = new Set()) {
  let count = 0;
  const problems = [];
  for (const term of record.split(/\s+/).slice(1)) {
    if (!SPF_LOOKUP_TERMS.test(term)) continue;
    count += 1;
    const target = term.match(/^(?:[+~?-])?(?:include:|redirect=)(.+)$/i)?.[1];
    if (!target || depth >= 5 || seen.has(target)) continue;
    seen.add(target);
    const inner = (await txt(target)).filter((t) => /^v=spf1\b/i.test(t));
    if (!inner.length) {
      problems.push(`${target} has no SPF record`);
      continue;
    }
    const nested = await spfLookups(inner[0], txt, depth + 1, seen);
    count += nested.count;
    problems.push(...nested.problems);
  }
  return { count, problems };
}

const GRADE_POINTS = { pass: 1, info: 1, warn: 0.5, fail: 0 };

export async function checkEmail(domain, { txt, mx } = dnsResolver()) {
  const checks = [];
  const add = (id, label, status, detail, fix = null, record = null) => checks.push({ id, label, status, detail, fix, record });
  const [mxRecords, rootTxt, dmarcTxt, stsTxt, tlsTxt, bimiTxt] = await Promise.all([
    mx(domain), txt(domain), txt(`_dmarc.${domain}`), txt(`_mta-sts.${domain}`), txt(`_smtp._tls.${domain}`), txt(`default._bimi.${domain}`),
  ]);

  // MX
  const nullMx = mxRecords.length === 1 && (mxRecords[0].exchange === '' || mxRecords[0].exchange === '.');
  if (nullMx) add('mx', 'Mail servers (MX)', 'pass', 'A null MX says this domain never receives mail.');
  else if (mxRecords.length) add('mx', 'Mail servers (MX)', 'pass', mxRecords.sort((a, b) => a.priority - b.priority).map((r) => `${r.priority} ${r.exchange}`).join(', '));
  else add('mx', 'Mail servers (MX)', 'warn', 'No MX record: mail to this domain bounces.', 'If the domain gets email, add the MX records your mail provider gives you. If it never does, add a null MX (priority 0, value ".").');

  // SPF
  const spf = rootTxt.filter((t) => /^v=spf1\b/i.test(t));
  if (!spf.length) {
    add('spf', 'SPF', 'fail', 'No SPF record, so anyone can claim to send mail from this domain.', `Add a TXT record at ${domain}: list your senders and end with -all, for example "v=spf1 include:_spf.google.com -all". If the domain sends no mail: "v=spf1 -all".`);
  } else if (spf.length > 1) {
    add('spf', 'SPF', 'fail', `${spf.length} SPF records. Receivers treat this as an error and ignore SPF.`, 'Merge them into one TXT record that starts with v=spf1.', spf.join(' | '));
  } else {
    const record = spf[0];
    const all = record.match(/\s([+~?-]?)all\b/i);
    const { count, problems } = await spfLookups(record, txt);
    const issues = [];
    let status = 'pass';
    if (!all) { issues.push('it doesn’t end with -all or ~all'); status = 'warn'; }
    else if (all[1] === '+' || all[1] === '') { issues.push('it ends with +all, which lets anyone send as you'); status = 'fail'; }
    else if (all[1] === '?') { issues.push('it ends with ?all, which protects nothing'); status = 'warn'; }
    if (count > 10) { issues.push(`it needs ${count} DNS lookups, over the limit of 10, so receivers fail it`); status = 'fail'; }
    if (problems.length) { issues.push(problems.join('; ')); if (status === 'pass') status = 'warn'; }
    add('spf', 'SPF', status,
      issues.length ? `The record has problems: ${issues.join('; ')}.` : `One record, ending with ${all[1] || '+'}all, ${count} of 10 DNS lookups.`,
      issues.length ? (count > 10 ? 'Remove senders you no longer use, or replace include: entries with ip4:/ip6: ranges.' : 'End the record with -all (or ~all while testing) and fix the includes listed.') : null,
      record);
  }

  // DMARC
  const dmarc = dmarcTxt.filter((t) => /^v=DMARC1\b/i.test(t));
  if (!dmarc.length) {
    add('dmarc', 'DMARC', 'fail', 'No DMARC record: receivers don’t know what to do with mail that fails SPF and DKIM, and you never hear about it.', `Add a TXT record at _dmarc.${domain}: "v=DMARC1; p=none; rua=mailto:${DMARC_ADDRESS}", read the reports, then move to p=quarantine and p=reject.`);
  } else if (dmarc.length > 1) {
    add('dmarc', 'DMARC', 'fail', 'More than one DMARC record: receivers ignore all of them.', 'Keep exactly one TXT record at _dmarc.', dmarc.join(' | '));
  } else {
    const t = dmarcTags(dmarc[0]);
    const p = (t.p || '').toLowerCase();
    const pct = t.pct ? Number(t.pct) : 100;
    const status = p === 'reject' && pct === 100 ? 'pass' : p === 'quarantine' || p === 'reject' ? 'pass' : 'warn';
    const notes = [`policy ${p || 'missing'}${pct < 100 ? ` on ${pct}% of mail` : ''}`];
    if (!t.rua) notes.push('no report address, so you can’t see who sends as you');
    add('dmarc', 'DMARC', !t.rua && status === 'pass' ? 'warn' : status, `${notes.join('; ')}.`,
      !t.rua ? `Add rua=mailto:${DMARC_ADDRESS} to see who sends mail as ${domain}${p === 'none' ? ', then move from p=none to p=quarantine and p=reject once your own mail passes' : ''}.` : p === 'none' ? 'p=none only monitors. Once your reports show your own mail passing, move to p=quarantine, then p=reject.' : null,
      dmarc[0]);
  }

  // DKIM: only common selectors can be checked from outside.
  const found = [];
  await Promise.all(DKIM_SELECTORS.map(async (selector) => {
    const records = (await txt(`${selector}._domainkey.${domain}`).catch(() => [])).filter((r) => /(^|;)\s*(v=DKIM1|k=|p=)/i.test(r));
    if (records.length) found.push(selector);
  }));
  if (found.length) add('dkim', 'DKIM', 'pass', `Signing keys found for selector${found.length === 1 ? '' : 's'} ${found.sort().join(', ')}.`);
  else add('dkim', 'DKIM', 'info', 'No key on the common selectors. Your provider may use its own selector name, so this isn’t always a problem.', 'Turn on DKIM signing with your mail provider (Google Workspace, Microsoft 365, Amazon SES…) and publish the record it gives you.');

  // Transport security and brand
  const sts = stsTxt.some((t) => /^v=STSv1/i.test(t));
  add('mta-sts', 'MTA-STS', sts ? 'pass' : 'info', sts ? 'Senders must use TLS when delivering to you.' : 'Not set up: mail to you can be delivered without encryption.', sts ? null : `Publish _mta-sts.${domain} TXT "v=STSv1; id=1" and a policy file at https://mta-sts.${domain}/.well-known/mta-sts.txt.`);
  const tls = tlsTxt.some((t) => /^v=TLSRPTv1/i.test(t));
  add('tls-rpt', 'TLS reporting', tls ? 'pass' : 'info', tls ? 'You get reports when delivery over TLS fails.' : 'Not set up.', tls ? null : `Add _smtp._tls.${domain} TXT "v=TLSRPTv1; rua=mailto:you@${domain}".`);
  const bimi = bimiTxt.some((t) => /^v=BIMI1/i.test(t));
  add('bimi', 'BIMI (logo in inboxes)', bimi ? 'pass' : 'info', bimi ? 'Your logo can show next to your mail in supporting inboxes.' : 'Not set up. Needs DMARC at quarantine or reject first.', null);

  // Grade: SPF and DMARC weigh most.
  const weight = { mx: 1, spf: 3, dmarc: 4, dkim: 1, 'mta-sts': 0.5, 'tls-rpt': 0.25, bimi: 0.25 };
  const total = checks.reduce((sum, c) => sum + weight[c.id], 0);
  let score = checks.reduce((sum, c) => sum + weight[c.id] * GRADE_POINTS[c.status], 0) / total;
  if (checks.some((c) => c.status === 'fail' && ['spf', 'dmarc'].includes(c.id))) score = Math.min(score, 0.59);
  const grade = score >= 0.9 ? 'A' : score >= 0.8 ? 'B' : score >= 0.7 ? 'C' : score >= 0.6 ? 'D' : 'F';
  return { domain, grade, score: Math.round(score * 100), checks, checkedAt: new Date().toISOString() };
}
