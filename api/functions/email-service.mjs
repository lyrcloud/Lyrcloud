// Lyrcloud Email sending with Amazon SES (rules in email.mjs). Used by the API (/email routes, and SES
// bounce/complaint events from EventBridge) and by the platform function (env.EMAIL.send()).
//
// Data table rows:
//   emaildomain#<domain>     sk domain   { ownerId, status, tokens, dnsManaged, released? }  one account per domain
//   emaildomains#<owner>     sk <domain> the owner's list
//   emailusage#<owner>       sk <month>  { sent, bounced, complained, overCents }
//   emailday#<owner>         sk <day>    { sent } for the daily cap
//   emailpause#<owner>       sk pause    { reason } sending stopped for bounces or complaints
import { ChangeResourceRecordSetsCommand } from '@aws-sdk/client-route-53';
import { CreateEmailIdentityCommand, GetEmailIdentityCommand, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  cleanDomain, cleanMessage, dkimRecords, dmarcRecord, domainKey, emailDayKey, emailLimitsFor, emailMonthKey, formatMailbox,
  overageCents, OWNER_TAG, ownerDomainsPk, pauseKey, reputationProblem, sendsAs,
} from './email.mjs';
import { StorageError } from './storage.mjs';

const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);
const dayOf = (d = new Date()) => d.toISOString().slice(0, 10);

// deps: { ddb, ses, route53?, dataTable, domainsTable?, creditTable?, configSet?, planOf, isStaff? }
export function createEmailService(deps) {
  const T = () => deps.dataTable;
  const now = () => new Date().toISOString();
  const get = async (Key, TableName = T()) => (await deps.ddb.send(new GetCommand({ TableName, Key }))).Item;
  const put = (Item) => deps.ddb.send(new PutCommand({ TableName: T(), Item }));
  const add = (Key, fields, extra = {}) => {
    const names = Object.keys(fields);
    return deps.ddb.send(new UpdateCommand({
      TableName: T(), Key, ReturnValues: 'ALL_NEW', ...extra,
      UpdateExpression: `ADD ${names.map((n, i) => `${n} :v${i}`).join(', ')}`,
      ExpressionAttributeValues: { ...Object.fromEntries(names.map((n, i) => [`:v${i}`, fields[n]])), ...(extra.ExpressionAttributeValues || {}) },
    }));
  };

  async function spendCredit(owner, cents) {
    if (!deps.creditTable) return false;
    try {
      await deps.ddb.send(new UpdateCommand({
        TableName: deps.creditTable, Key: { pk: `credit#${owner}`, sk: 'credit' }, UpdateExpression: 'ADD cents :neg SET updatedAt = :t', ConditionExpression: 'cents >= :c',
        ExpressionAttributeValues: { ':neg': -cents, ':c': cents, ':t': now() },
      }));
      return true;
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  }

  // ---------------------------------------------------------------- domains

  const publicDomain = (row) => ({
    domain: row.domain, status: row.status, dnsManaged: row.dnsManaged === true, createdAt: row.createdAt, verifiedAt: row.verifiedAt || null,
    records: [...dkimRecords(row.domain, row.tokens || []), dmarcRecord(row.domain)],
  });

  async function domainsOf(owner) {
    const { Items = [] } = await deps.ddb.send(new QueryCommand({ TableName: T(), KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': ownerDomainsPk(owner) } }));
    const rows = [];
    for (const item of Items) {
      const row = await get(domainKey(item.sk));
      if (row && row.ownerId === owner && !row.released) rows.push(row);
    }
    return rows.sort((a, b) => a.domain.localeCompare(b.domain));
  }

  // Asks SES whether the DKIM records are in place yet.
  async function refresh(row) {
    if (row.status === 'verified') return row;
    const identity = await deps.ses.send(new GetEmailIdentityCommand({ EmailIdentity: row.domain }));
    const dkim = identity.DkimAttributes?.Status;
    const status = identity.VerifiedForSendingStatus ? 'verified' : dkim === 'FAILED' ? 'failed' : 'pending';
    const tokens = identity.DkimAttributes?.Tokens || row.tokens || [];
    if (status === row.status && tokens.length === (row.tokens || []).length) return row;
    const saved = { ...row, status, tokens, ...(status === 'verified' ? { verifiedAt: now() } : {}) };
    await put(saved);
    return saved;
  }

  async function addDomain(owner, raw, plan) {
    const [domain, problem] = cleanDomain(raw);
    if (problem) throw new StorageError(400, problem);
    const claim = await get(domainKey(domain));
    if (claim && claim.ownerId !== owner && !claim.released) throw new StorageError(409, `${domain} is already used by another Lyrcloud account.`);
    if (claim && claim.ownerId === owner && !claim.released) return publicDomain(await refresh(claim));
    const site = deps.domainsTable ? await get({ pk: `site#${domain}`, sk: 'site' }, deps.domainsTable) : null;
    if (site && site.ownerId !== owner) throw new StorageError(409, `${domain} is on another Lyrcloud account.`);
    const limit = emailLimitsFor(plan).domains;
    if ((await domainsOf(owner)).length >= limit) throw new StorageError(403, `Your plan includes ${limit} sending domains. Remove one, or upgrade your plan.`);
    try {
      await deps.ses.send(new CreateEmailIdentityCommand({
        EmailIdentity: domain, ...(deps.configSet ? { ConfigurationSetName: deps.configSet } : {}),
        Tags: [{ Key: 'lyrcloud', Value: 'email' }, { Key: 'lyrcloud:owner', Value: owner }],
      }));
    } catch (err) {
      if (err.name !== 'AlreadyExistsException') throw err;
      // SES identities are account-wide, so an existing one is only handed to whoever already owns the
      // domain on Lyrcloud (its site, or their own earlier claim).
      const theirs = (site && site.ownerId === owner) || (claim && claim.ownerId === owner);
      if (!theirs) throw new StorageError(409, `${domain} is already in use on Lyrcloud. Contact support if it’s yours.`);
    }
    const identity = await deps.ses.send(new GetEmailIdentityCommand({ EmailIdentity: domain }));
    const tokens = identity.DkimAttributes?.Tokens || [];
    // On Lyrcloud DNS the DKIM records are added for the customer.
    let dnsManaged = false;
    if (site?.zoneId && deps.route53 && tokens.length) {
      await deps.route53.send(new ChangeResourceRecordSetsCommand({
        HostedZoneId: site.zoneId,
        ChangeBatch: {
          Comment: 'Lyrcloud email sending (DKIM)',
          Changes: dkimRecords(domain, tokens).map((r) => ({ Action: 'UPSERT', ResourceRecordSet: { Name: r.name, Type: 'CNAME', TTL: 1800, ResourceRecords: [{ Value: r.value }] } })),
        },
      }));
      dnsManaged = true;
    }
    const verified = identity.VerifiedForSendingStatus === true;
    const row = {
      ...domainKey(domain), domain, ownerId: owner, tokens, dnsManaged, status: verified ? 'verified' : 'pending', createdAt: now(),
      ...(verified ? { verifiedAt: now() } : {}),
    };
    await put(row);
    await put({ pk: ownerDomainsPk(owner), sk: domain, createdAt: row.createdAt });
    return publicDomain(row);
  }

  // The claim is let go (kept as "released" so the same owner can add it back); the SES identity stays,
  // since email forwarding may use it too.
  async function removeDomain(owner, raw) {
    const [domain, problem] = cleanDomain(raw);
    if (problem) throw new StorageError(400, problem);
    const row = await get(domainKey(domain));
    if (!row || row.ownerId !== owner || row.released) throw new StorageError(404, `You have no sending domain ${domain}.`);
    await put({ ...domainKey(domain), domain, ownerId: owner, released: true, releasedAt: now() });
    await deps.ddb.send(new DeleteCommand({ TableName: T(), Key: { pk: ownerDomainsPk(owner), sk: domain } }));
  }

  // The owner's claim covering `address`: its domain or a parent domain.
  async function claimFor(owner, address) {
    const parts = address.split('@')[1].split('.');
    for (let i = 0; i < parts.length - 1; i += 1) {
      const row = await get(domainKey(parts.slice(i).join('.')));
      if (row && row.ownerId === owner && !row.released && sendsAs(address, row.domain)) return row;
    }
    return null;
  }

  // ---------------------------------------------------------------- sending

  async function send(owner, raw) {
    const [message, problem] = cleanMessage(raw);
    if (problem) throw new StorageError(400, problem);
    let claim = await claimFor(owner, message.from.address);
    if (!claim) throw new StorageError(403, `${message.from.address.split('@')[1]} isn’t one of your sending domains. Add it with lyrcloud email add, or in the dashboard.`);
    const paused = await get(pauseKey(owner));
    if (paused) throw new StorageError(403, `Sending is paused for your account: ${paused.reason} Contact support to start again.`);
    claim = await refresh(claim);
    if (claim.status !== 'verified') throw new StorageError(409, `${claim.domain} isn’t verified yet. Add its DNS records (lyrcloud email status ${claim.domain}); SES usually sees them within minutes.`);

    const limits = emailLimitsFor(await deps.planOf(owner));
    const n = message.count;
    const day = emailDayKey(owner, dayOf());
    try {
      await add(day, { sent: n }, { ConditionExpression: 'attribute_not_exists(sent) OR sent <= :room', ExpressionAttributeValues: { ':room': limits.daily - n } });
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException' || limits.daily - n < 0) throw new StorageError(429, `Your plan can send ${limits.daily.toLocaleString('en-US')} emails a day, and today’s are used up. Upgrade for more.`);
      throw err;
    }
    const month = emailMonthKey(owner, monthOf());
    const { Attributes: usage } = await add(month, { sent: n });
    const cents = overageCents(usage.sent, limits.monthly, usage.overCents || 0);
    if (cents > 0) {
      if (!(await spendCredit(owner, cents))) {
        await add(month, { sent: -n });
        await add(day, { sent: -n });
        throw new StorageError(402, `This month’s ${limits.monthly.toLocaleString('en-US')} included emails are used up, and your Lyrcloud credit is too low for more ($1 per 1,000). Add credit to keep sending.`);
      }
      await add(month, { overCents: cents });
    }

    try {
      const out = await deps.ses.send(new SendEmailCommand({
        FromEmailAddress: formatMailbox(message.from),
        Destination: { ToAddresses: message.to, CcAddresses: message.cc.length ? message.cc : undefined, BccAddresses: message.bcc.length ? message.bcc : undefined },
        ReplyToAddresses: message.replyTo.length ? message.replyTo : undefined,
        Content: {
          Simple: {
            Subject: { Data: message.subject, Charset: 'UTF-8' },
            Body: { ...(message.text ? { Text: { Data: message.text, Charset: 'UTF-8' } } : {}), ...(message.html ? { Html: { Data: message.html, Charset: 'UTF-8' } } : {}) },
          },
        },
        EmailTags: [{ Name: OWNER_TAG, Value: owner }],
        ...(deps.configSet ? { ConfigurationSetName: deps.configSet } : {}),
      }));
      return { id: out.MessageId, recipients: n };
    } catch (err) {
      await add(month, { sent: -n });
      await add(day, { sent: -n });
      if (err.name === 'MessageRejected' || err.name === 'BadRequestException') throw new StorageError(400, `SES didn’t accept the message: ${err.message}`);
      throw err;
    }
  }

  // ---------------------------------------------------------------- bounces and complaints

  // An SES event from EventBridge (detail-type "Email Bounced" / "Email Complaint Received").
  async function onEvent(event) {
    const detail = event.detail || {};
    const owner = detail.mail?.tags?.[OWNER_TAG]?.[0];
    if (!owner) return { counted: false };
    const type = detail.eventType;
    const month = emailMonthKey(owner, monthOf(new Date(detail.mail?.timestamp || Date.now())));
    let usage;
    if (type === 'Bounce' && detail.bounce?.bounceType === 'Permanent') usage = (await add(month, { bounced: 1 })).Attributes;
    else if (type === 'Complaint') usage = (await add(month, { complained: 1 })).Attributes;
    else return { counted: false };
    const reason = reputationProblem(usage);
    if (reason && !(await get(pauseKey(owner)))) {
      await put({ ...pauseKey(owner), reason, at: now(), usage: { sent: usage.sent, bounced: usage.bounced || 0, complained: usage.complained || 0 } });
      console.warn('Email sending paused', owner, reason);
    }
    return { counted: true, paused: Boolean(reason) };
  }

  // ---------------------------------------------------------------- API routes

  async function overview(owner, plan) {
    const [domains, usage, today, paused] = await Promise.all([
      domainsOf(owner), get(emailMonthKey(owner, monthOf())), get(emailDayKey(owner, dayOf())), get(pauseKey(owner)),
    ]);
    const fresh = [];
    for (const row of domains) fresh.push(publicDomain(await refresh(row).catch(() => row)));
    return {
      domains: fresh,
      usage: { month: monthOf(), sent: usage?.sent || 0, today: today?.sent || 0, bounced: usage?.bounced || 0, complained: usage?.complained || 0, overCents: usage?.overCents || 0, limits: emailLimitsFor(plan) },
      paused: paused ? { reason: paused.reason, at: paused.at } : null,
      plan,
    };
  }

  async function routes(event, method, path, who, { json, error, parseJson }) {
    if (!T()) return error(503, 'Email sending isn’t switched on yet.');
    const owner = who.userId;
    if (path === '/email' && method === 'GET') return json(200, await overview(owner, who.plan));
    if (path === '/email/send' && method === 'POST') {
      const body = parseJson(event);
      if (!body) return error(400, 'Invalid JSON body.');
      return json(200, await send(owner, body));
    }
    if (path === '/email/pause' && method === 'DELETE') {
      if (!deps.isStaff?.(who.role)) return error(403, 'Only Lyrcloud staff can lift a sending pause.');
      const body = parseJson(event) || {};
      if (!body.userId) return error(400, 'Send the account as { userId }.');
      await deps.ddb.send(new DeleteCommand({ TableName: T(), Key: pauseKey(body.userId) }));
      return json(200, { unpaused: body.userId });
    }
    const match = path.match(/^\/email\/domains\/([^/]+)$/);
    if (!match) return error(404, 'not_found');
    const domain = decodeURIComponent(match[1]).toLowerCase();
    if (method === 'PUT') return json(200, { domain: await addDomain(owner, domain, who.plan) });
    if (method === 'GET') {
      const row = await get(domainKey(domain));
      if (!row || row.ownerId !== owner || row.released) return error(404, `You have no sending domain ${domain}.`);
      return json(200, { domain: publicDomain(await refresh(row)) });
    }
    if (method === 'DELETE') {
      await removeDomain(owner, domain);
      return json(200, { removed: domain });
    }
    return error(404, 'not_found');
  }

  return { addDomain, removeDomain, domainsOf, send, onEvent, overview, routes };
}
