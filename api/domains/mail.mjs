// Email forwarding for a site on Lyrcloud DNS, like Cloudflare Email Routing: mail to hello@example.com (or
// any address, with a catch-all) is forwarded to an inbox the owner has confirmed.
//
// Setting it up: the domain becomes an SES identity (its DKIM CNAMEs go into the zone), its MX points at SES
// inbound in us-east-1, and it joins the "lyrcloud-forwarding" receipt rule in the account's active rule
// set. That rule stores each message in the mail bucket and calls this Lambda, which sends it on with SES:
// From becomes "<sender> via example.com" <forwarding@example.com> (so DKIM and DMARC pass), Reply-To keeps
// the real sender. Spam and viruses SES flags are dropped, and a message never loops back through us.
//
// Destinations are per account and must be confirmed from a link we e-mail first, so nobody can use
// Lyrcloud to send mail to an inbox that didn't ask for it.
import { randomBytes } from 'node:crypto';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import {
  CreateReceiptRuleCommand, CreateReceiptRuleSetCommand, DeleteReceiptRuleCommand, DescribeActiveReceiptRuleSetCommand,
  SetActiveReceiptRuleSetCommand, UpdateReceiptRuleCommand,
} from '@aws-sdk/client-ses';
import { CreateEmailIdentityCommand, GetEmailIdentityCommand, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';

export const INBOUND_MX = '10 inbound-smtp.us-east-1.amazonaws.com';
export const RULE_NAME = 'lyrcloud-forwarding';
const LOCAL_RE = /^(\*|[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?)$/;
const EMAIL_RE = /^[^\s@]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const MAX_ROUTES = 50;
const TOKEN_TTL_S = 3 * 86400;
const now = () => new Date().toISOString();

export class MailError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const destKey = (ownerId, address) => ({ pk: `maildest#${ownerId}`, sk: address });
const tokenKey = (token) => ({ pk: `mailtoken#${token}`, sk: 'token' });

// Validates { local, to } routes against the owner's confirmed destinations.
export function cleanRoutes(routes, confirmed) {
  if (!Array.isArray(routes) || routes.length > MAX_ROUTES) throw new MailError(400, `Add up to ${MAX_ROUTES} addresses.`);
  const seen = new Set();
  return routes.map((route) => {
    const local = String(route?.local ?? '').trim().toLowerCase();
    const to = String(route?.to ?? '').trim().toLowerCase();
    if (!LOCAL_RE.test(local)) throw new MailError(400, `“${local}” isn’t a valid address name. Use letters, digits, dots, dashes or * for every other address.`);
    if (seen.has(local)) throw new MailError(400, `${local === '*' ? 'The catch-all' : local} is listed twice.`);
    seen.add(local);
    if (!confirmed.includes(to)) throw new MailError(400, `Confirm ${to || 'the destination'} first: add it as a destination and click the link we e-mail.`);
    return { local, to };
  });
}

// Rewrites a received message so we can send it on: our From, the sender as Reply-To, no headers that
// would fail or confuse checks after forwarding, and a marker that stops loops. Returns null for a loop.
export function forwardable(raw, domain) {
  const text = Buffer.isBuffer(raw) ? raw.toString('latin1') : String(raw);
  const split = text.search(/\r?\n\r?\n/);
  const headerText = split === -1 ? text : text.slice(0, split);
  const body = split === -1 ? '' : text.slice(split);
  const lines = headerText.split(/\r?\n/);
  const headers = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && headers.length) headers[headers.length - 1] += `\r\n${line}`;
    else headers.push(line);
  }
  const name = (header) => header.slice(0, header.indexOf(':')).trim().toLowerCase();
  const value = (header) => header.slice(header.indexOf(':') + 1).trim();
  if (headers.some((h) => name(h) === 'x-lyrcloud-forwarded' && value(h).toLowerCase() === domain)) return null;
  const from = headers.find((h) => name(h) === 'from');
  const fromValue = from ? value(from).replace(/\r\n[ \t]+/g, ' ') : '';
  const display = (fromValue.match(/^"?([^"<]*?)"?\s*</)?.[1] || fromValue.replace(/[<>]/g, '')).replace(/["\\\r\n]/g, '').trim().slice(0, 60);
  const drop = ['from', 'return-path', 'sender', 'dkim-signature', 'domainkey-signature', 'x-ses-dkim-signature'];
  const kept = headers.filter((h) => h.includes(':') && !drop.includes(name(h)));
  const hasReplyTo = kept.some((h) => name(h) === 'reply-to');
  const out = [
    `From: "${display || 'Sender'} via ${domain}" <forwarding@${domain}>`,
    ...(hasReplyTo || !fromValue ? [] : [`Reply-To: ${fromValue}`]),
    `X-Lyrcloud-Forwarded: ${domain}`,
    ...kept,
  ];
  return Buffer.from(out.join('\r\n') + body, 'latin1');
}

export function createMail({ ddb, TABLE, ses, sesRules, s3, MAIL_BUCKET, FUNCTION_ARN, MAIL_FROM, getSite, save, zoneRecords, change, itemsOf }) {
  const on = () => Boolean(MAIL_BUCKET && FUNCTION_ARN);
  const getItem = async (key) => (await ddb.send(new GetCommand({ TableName: TABLE, Key: key }))).Item;

  async function destinations(ownerId) {
    return (await itemsOf(ownerId)).filter((item) => item.kind === 'maildest')
      .map((item) => ({ address: item.address, confirmed: item.confirmed === true, sentAt: item.sentAt || null }));
  }

  // Adds a destination and e-mails it a confirmation link (again, if it isn't confirmed yet).
  async function addDestination(ownerId, rawAddress, verifyBase) {
    const address = String(rawAddress || '').trim().toLowerCase();
    if (!EMAIL_RE.test(address)) throw new MailError(400, 'Enter an e-mail address like you@gmail.com.');
    const existing = await getItem(destKey(ownerId, address));
    if (existing?.confirmed) return { address, confirmed: true };
    if (existing?.sentAt && Date.now() - Date.parse(existing.sentAt) < 60_000) throw new MailError(429, 'We just sent that link. Wait a minute before asking again.');
    if ((await destinations(ownerId)).length >= 20 && !existing) throw new MailError(409, 'You can have up to 20 destinations.');
    const token = randomBytes(24).toString('hex');
    await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...tokenKey(token), ownerId, address, expiresAt: Math.floor(Date.now() / 1000) + TOKEN_TTL_S } }));
    await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...destKey(ownerId, address), kind: 'maildest', ownerId, address, confirmed: false, sentAt: now(), createdAt: existing?.createdAt || now() } }));
    const link = `${verifyBase}?token=${token}`;
    await ses.send(new SendEmailCommand({
      FromEmailAddress: MAIL_FROM,
      Destination: { ToAddresses: [address] },
      Content: {
        Simple: {
          Subject: { Data: 'Confirm forwarding to this address', Charset: 'UTF-8' },
          Body: {
            Text: { Data: `Someone with a Lyrcloud account asked to forward e-mail to ${address}.\n\nIf that was you, confirm here (the link works for 3 days):\n${link}\n\nIf it wasn't, ignore this message and nothing will be sent to you.`, Charset: 'UTF-8' },
          },
        },
      },
    }));
    return { address, confirmed: false };
  }

  async function confirm(token) {
    if (!/^[0-9a-f]{48}$/.test(String(token || ''))) return null;
    const entry = await getItem(tokenKey(token));
    if (!entry || entry.expiresAt < Date.now() / 1000) return null;
    await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...destKey(entry.ownerId, entry.address), kind: 'maildest', ownerId: entry.ownerId, address: entry.address, confirmed: true, confirmedAt: now() } }));
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: tokenKey(token) }));
    return entry.address;
  }

  async function removeDestination(ownerId, address) {
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: destKey(ownerId, String(address || '').toLowerCase()) }));
  }

  // The account's active receipt rule set, made if there's none. Other rules in it are never touched.
  async function ruleSet() {
    const active = await sesRules.send(new DescribeActiveReceiptRuleSetCommand({}));
    if (active.Metadata?.Name) return { name: active.Metadata.Name, rules: active.Rules || [] };
    await sesRules.send(new CreateReceiptRuleSetCommand({ RuleSetName: 'lyrcloud-inbound' })).catch((err) => {
      if (err.name !== 'AlreadyExistsException') throw err;
    });
    await sesRules.send(new SetActiveReceiptRuleSetCommand({ RuleSetName: 'lyrcloud-inbound' }));
    return { name: 'lyrcloud-inbound', rules: [] };
  }

  // Which other receipt rule already takes mail for `domain` (another product's mailboxes), if any.
  async function receivedElsewhere(domain) {
    const { rules } = await ruleSet();
    return rules.find((rule) => rule.Name !== RULE_NAME && (rule.Recipients || []).some((r) => r.toLowerCase() === domain || r.toLowerCase().endsWith(`@${domain}`))) || null;
  }

  // Makes our rule's recipients exactly `domains`.
  async function syncRule(domains) {
    const { name, rules } = await ruleSet();
    const exists = rules.some((rule) => rule.Name === RULE_NAME);
    if (!domains.length) {
      if (exists) await sesRules.send(new DeleteReceiptRuleCommand({ RuleSetName: name, RuleName: RULE_NAME }));
      return;
    }
    if (domains.length > 100) throw new MailError(503, 'Email forwarding is full right now. Contact support.');
    const Rule = {
      Name: RULE_NAME, Enabled: true, TlsPolicy: 'Optional', ScanEnabled: true, Recipients: [...domains].sort(),
      Actions: [{ S3Action: { BucketName: MAIL_BUCKET, ObjectKeyPrefix: 'in/' } }, { LambdaAction: { FunctionArn: FUNCTION_ARN, InvocationType: 'Event' } }],
    };
    await sesRules.send(exists ? new UpdateReceiptRuleCommand({ RuleSetName: name, Rule }) : new CreateReceiptRuleCommand({ RuleSetName: name, Rule }));
  }

  async function forwardingDomains(extra, removed) {
    const set = new Set(extra ? [extra] : []);
    const { rules } = await ruleSet();
    for (const domain of rules.find((rule) => rule.Name === RULE_NAME)?.Recipients || []) set.add(domain);
    if (removed) set.delete(removed);
    return [...set];
  }

  // Turns forwarding on (or updates its routes) for a site.
  async function enable(site, routes, { replaceMx = false } = {}) {
    if (!on()) throw new MailError(503, 'Email forwarding isn’t switched on for Lyrcloud yet.');
    if (site.status !== 'active') throw new MailError(409, 'Point the domain at Lyrcloud’s name servers first.');
    const elsewhere = await receivedElsewhere(site.domain);
    if (elsewhere) throw new MailError(409, `${site.domain} already receives mail through another Lyrcloud service (${elsewhere.Name}). Turn that off first.`);
    const confirmed = (await destinations(site.ownerId)).filter((d) => d.confirmed).map((d) => d.address);
    const clean = cleanRoutes(routes, confirmed);
    if (!clean.length) throw new MailError(400, 'Add at least one address to forward.');

    const sets = await zoneRecords(site.zoneId);
    const mx = sets.find((set) => set.Type === 'MX' && String(set.Name).replace(/\.$/, '') === site.domain);
    const mxValues = (mx?.ResourceRecords || []).map((r) => r.Value.replace(/\.$/, '').toLowerCase());
    const alreadyOurs = mxValues.length === 1 && mxValues[0] === INBOUND_MX;
    if (mx && !alreadyOurs && !replaceMx) {
      throw new MailError(409, `${site.domain} already has mail servers (${mxValues.join(', ')}). Forwarding replaces them, so mail stops going there. Confirm to replace them.`);
    }
    // The domain as an SES identity, for sending forwarded mail as it (Easy DKIM, 2048-bit).
    let identity;
    try {
      await ses.send(new CreateEmailIdentityCommand({ EmailIdentity: site.domain }));
    } catch (err) {
      if (err.name !== 'AlreadyExistsException') throw err;
    }
    identity = await ses.send(new GetEmailIdentityCommand({ EmailIdentity: site.domain }));
    const tokens = identity.DkimAttributes?.Tokens || [];
    await change(site.zoneId, [
      { Action: 'UPSERT', ResourceRecordSet: { Name: site.domain, Type: 'MX', TTL: 300, ResourceRecords: [{ Value: INBOUND_MX }] } },
      ...tokens.map((token) => ({ Action: 'UPSERT', ResourceRecordSet: { Name: `${token}._domainkey.${site.domain}`, Type: 'CNAME', TTL: 1800, ResourceRecords: [{ Value: `${token}.dkim.amazonses.com` }] } })),
    ], 'Lyrcloud email forwarding');
    await syncRule(await forwardingDomains(site.domain));
    const verified = identity.VerifiedForSendingStatus === true;
    return save(site, {
      email: {
        status: verified ? 'on' : 'setting-up', routes: clean, since: site.email?.since || now(), previousMx: site.email?.previousMx ?? (alreadyOurs ? null : mx || null),
        message: verified ? null : 'Waiting for SES to see the domain’s DKIM records (usually a few minutes).',
      },
    });
  }

  // Turns forwarding off: leaves the rule and puts back the mail servers that were there before.
  async function disable(site) {
    if (!site.email) return site;
    await syncRule(await forwardingDomains(null, site.domain));
    const changes = [];
    const sets = await zoneRecords(site.zoneId);
    const mx = sets.find((set) => set.Type === 'MX' && String(set.Name).replace(/\.$/, '') === site.domain);
    if (mx) changes.push({ Action: 'DELETE', ResourceRecordSet: mx });
    if (site.email.previousMx) changes.push({ Action: 'CREATE', ResourceRecordSet: site.email.previousMx });
    await change(site.zoneId, changes, 'Lyrcloud email forwarding off');
    return save(site, {}, ['email']);
  }

  async function advance(site) {
    if (site.email?.status !== 'setting-up') return site;
    try {
      const identity = await ses.send(new GetEmailIdentityCommand({ EmailIdentity: site.domain }));
      if (identity.VerifiedForSendingStatus) return save(site, { email: { ...site.email, status: 'on', message: null } });
    } catch (err) {
      console.error('mail identity check failed', site.domain, err.name);
    }
    return site;
  }

  // One SES receipt (the Lambda event): forward each message to its routes' destinations.
  async function inbound(event) {
    let forwarded = 0;
    for (const record of event.Records || []) {
      const { mail, receipt } = record.ses || {};
      if (!mail?.messageId) continue;
      if (receipt?.virusVerdict?.status === 'FAIL' || receipt?.spamVerdict?.status === 'FAIL') {
        console.log('mail dropped as spam or virus', mail.messageId);
        continue;
      }
      const byDomain = new Map();
      for (const recipient of receipt?.recipients || []) {
        const [local, domain] = String(recipient).toLowerCase().split('@');
        if (!domain) continue;
        const site = await getSite(domain);
        if (!site?.email || site.email.status === 'off') continue;
        const confirmed = (await destinations(site.ownerId)).filter((d) => d.confirmed).map((d) => d.address);
        const route = site.email.routes.find((r) => r.local === local) || site.email.routes.find((r) => r.local === '*');
        if (!route || !confirmed.includes(route.to)) continue;
        if (!byDomain.has(domain)) byDomain.set(domain, new Set());
        byDomain.get(domain).add(route.to);
      }
      if (!byDomain.size) continue;
      const object = await s3.send(new GetObjectCommand({ Bucket: MAIL_BUCKET, Key: `in/${mail.messageId}` }));
      const raw = Buffer.from(await object.Body.transformToByteArray());
      for (const [domain, targets] of byDomain) {
        const message = forwardable(raw, domain);
        if (!message) continue;
        try {
          await ses.send(new SendEmailCommand({ FromEmailAddress: `forwarding@${domain}`, Destination: { ToAddresses: [...targets] }, Content: { Raw: { Data: message } } }));
          forwarded += 1;
        } catch (err) {
          console.error('forward failed', mail.messageId, domain, err.name, err.message);
        }
      }
    }
    return { forwarded };
  }

  const publicState = (site) => (site.email ? { status: site.email.status, routes: site.email.routes, message: site.email.message || null } : { status: 'off', routes: [] });

  return { on, destinations, addDestination, removeDestination, confirm, enable, disable, advance, inbound, publicState, receivedElsewhere };
}
