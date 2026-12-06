// Lyrcloud Email sending: the pure rules (domains, addresses, messages, plan limits, reputation checks).
// email-service.mjs does the work with Amazon SES. A customer sends from a domain they've added and proved
// with DKIM records (added for them when the domain is on Lyrcloud DNS), from Edge Functions (env.EMAIL),
// the API, the CLI or the dashboard. SES costs $0.10 per 1,000; plans include some, then $1 per 1,000 from
// Lyrcloud credit. Bounces and complaints are counted, and sending pauses before they hurt deliverability.

export const EMAIL_LIMITS = {
  launch: { domains: 2, monthly: 3_000, daily: 200 },
  scale: { domains: 10, monthly: 50_000, daily: 10_000 },
  enterprise: { domains: 50, monthly: 500_000, daily: 100_000 },
};
export const emailLimitsFor = (plan) => EMAIL_LIMITS[plan] ?? EMAIL_LIMITS.launch;

// Past the monthly allowance: 0.1 cent an email ($1 per 1,000), charged in whole cents per 10.
export const OVERAGE_EMAILS_PER_CENT = 10;
export const MAX_RECIPIENTS = 50;
export const MAX_SUBJECT = 998;
export const MAX_BODY_BYTES = 512 * 1024;

// Reputation: after this many sends in a month, a permanent-bounce rate over 5% or a complaint rate over
// 0.3% pauses the account's sending (SES reviews accounts at 5% and 0.1%).
export const REPUTATION_MIN_SENT = 100;
export const MAX_BOUNCE_RATE = 0.05;
export const MAX_COMPLAINT_RATE = 0.003;

// Lyrcloud's own domains are never available to customers.
const RESERVED = ['lyrcloud.com', 'lyrsoft.com', 'lyrcloud.app', 'lyrpay.com', 'lyrtrip.com', 'lyrshop.com', 'dev.lyr', 'lyr', 'amazonaws.com', 'amazonses.com'];

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export function cleanDomain(raw) {
  const domain = String(raw || '').trim().toLowerCase().replace(/\.$/, '');
  if (!DOMAIN_RE.test(domain)) return [null, 'Enter a domain like example.com or mail.example.com.'];
  if (RESERVED.some((r) => domain === r || domain.endsWith(`.${r}`))) return [null, `${domain} can’t be used to send email.`];
  return [domain, null];
}

const ADDRESS_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
export const isAddress = (value) => typeof value === 'string' && value.length <= 254 && ADDRESS_RE.test(value);

// "Shop <hello@example.com>" or "hello@example.com" -> { name, address } or null.
export function parseMailbox(value) {
  if (typeof value === 'object' && value) {
    return isAddress(value.email) ? { name: cleanName(value.name), address: value.email.toLowerCase() } : null;
  }
  const text = String(value || '').trim();
  const angle = /^(.*)<([^<>]+)>$/.exec(text);
  const address = (angle ? angle[2] : text).trim();
  if (!isAddress(address)) return null;
  return { name: angle ? cleanName(angle[1]) : '', address: address.toLowerCase() };
}
const cleanName = (name) => String(name || '').replace(/^\s*"|"\s*$/g, '').replace(/["\\\r\n<>]/g, '').trim().slice(0, 80);
export const formatMailbox = ({ name, address }) => (name ? `"${name}" <${address}>` : address);

// The sending domain an address belongs to: the domain itself or one of its subdomains.
export const sendsAs = (address, domain) => {
  const host = address.split('@')[1];
  return host === domain || host.endsWith(`.${domain}`);
};

const list = (value) => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);

// A message from env.EMAIL.send() or POST /email/send -> [clean, null] or [null, problem].
// { from, to, cc?, bcc?, replyTo?, subject, text?, html? }
export function cleanMessage(message) {
  if (!message || typeof message !== 'object') return [null, 'Send an object like { from, to, subject, text }.'];
  const from = parseMailbox(message.from);
  if (!from) return [null, '"from" must be an address at one of your sending domains, such as "Shop <hello@example.com>".'];
  const recipients = {};
  for (const field of ['to', 'cc', 'bcc']) {
    const out = [];
    for (const raw of list(message[field])) {
      const box = parseMailbox(raw);
      if (!box) return [null, `“${typeof raw === 'string' ? raw : JSON.stringify(raw)}” in "${field}" isn’t an email address.`];
      out.push(formatMailbox(box));
    }
    recipients[field] = out;
  }
  const count = recipients.to.length + recipients.cc.length + recipients.bcc.length;
  if (!recipients.to.length) return [null, 'Add at least one address to "to".'];
  if (count > MAX_RECIPIENTS) return [null, `A message can go to at most ${MAX_RECIPIENTS} people. Send several messages instead.`];
  const replyTo = [];
  for (const raw of list(message.replyTo)) {
    const box = parseMailbox(raw);
    if (!box) return [null, '"replyTo" must be an email address.'];
    replyTo.push(formatMailbox(box));
  }
  const subject = typeof message.subject === 'string' ? message.subject.replace(/[\r\n]+/g, ' ').trim() : '';
  if (!subject) return [null, 'Add a "subject".'];
  if (subject.length > MAX_SUBJECT) return [null, `The subject can be at most ${MAX_SUBJECT} characters.`];
  const text = typeof message.text === 'string' ? message.text : '';
  const html = typeof message.html === 'string' ? message.html : '';
  if (!text && !html) return [null, 'Add the message as "text", "html" or both.'];
  if (Buffer.byteLength(text) + Buffer.byteLength(html) > MAX_BODY_BYTES) return [null, `The message can be at most ${MAX_BODY_BYTES / 1024} KB.`];
  return [{ from, ...recipients, replyTo, subject, text, html, count }, null];
}

// Cents to take from credit when `n` more emails go out and the month's count becomes `sentAfter`.
// `overCharged` is what's already been taken this month for emails past the allowance.
export function overageCents(sentAfter, monthly, overCharged = 0) {
  const over = Math.max(0, sentAfter - monthly);
  return Math.max(0, Math.ceil(over / OVERAGE_EMAILS_PER_CENT) - overCharged);
}

// Whether a month's numbers should pause sending: null, or the reason.
export function reputationProblem({ sent = 0, bounced = 0, complained = 0 }) {
  if (sent < REPUTATION_MIN_SENT) return null;
  if (bounced / sent > MAX_BOUNCE_RATE) return `${((bounced / sent) * 100).toFixed(1)}% of this month’s emails bounced (the limit is ${MAX_BOUNCE_RATE * 100}%).`;
  if (complained / sent > MAX_COMPLAINT_RATE) return `${((complained / sent) * 100).toFixed(2)}% of this month’s emails were marked as spam (the limit is ${MAX_COMPLAINT_RATE * 100}%).`;
  return null;
}

// The DNS records that prove a domain to SES (Easy DKIM), plus a DMARC record we recommend.
export const dkimRecords = (domain, tokens = []) => tokens.map((token) => ({ type: 'CNAME', name: `${token}._domainkey.${domain}`, value: `${token}.dkim.amazonses.com` }));
export const dmarcRecord = (domain) => ({ type: 'TXT', name: `_dmarc.${domain}`, value: '"v=DMARC1; p=none;"', optional: true });

// Data table keys.
export const domainKey = (domain) => ({ pk: `emaildomain#${domain}`, sk: 'domain' });
export const ownerDomainsPk = (owner) => `emaildomains#${owner}`;
export const emailMonthKey = (owner, month) => ({ pk: `emailusage#${owner}`, sk: month });
export const emailDayKey = (owner, day) => ({ pk: `emailday#${owner}`, sk: day });
export const pauseKey = (owner) => ({ pk: `emailpause#${owner}`, sk: 'pause' });
export const OWNER_TAG = 'lyr_owner';
