// Affiliate and partner program routes on the account API (rules in affiliate-rules.mjs, ledger in
// affiliate-ledger.mjs). One program for Lyrcloud and Lyrsoft: both sites sign in with the same pool and
// the same app client, so lyrsoft.com calls these routes too.
//
//   GET  /public/affiliate                      program terms for the /partners/ pages
//   GET  /affiliate                             my code, links, balances, commissions, payouts, partner status
//   POST /affiliate/claim                       { code } this new account was referred by that code
//   PUT  /affiliate/code                        { code } pick my own code (old links keep working)
//   PUT  /affiliate/payout-method               { method: lyrpay|paypal|bank, details }
//   POST /affiliate/payouts                     ask to be paid what's available
//   POST /affiliate/partner                     { company, website, country, type, audience, about } apply
//   GET  /admin/affiliates                      settings, every affiliate with balances, payout requests (staff)
//   PUT  /admin/affiliates/settings             program settings (super admin)
//   PUT  /admin/affiliates/{userId}             { status?, partnerStatus?, tier?, note? } (staff)
//   PUT  /admin/affiliates/{userId}/payouts/{id} { status: paid|rejected, reference? } (super admin)
import { randomUUID } from 'node:crypto';
import { GetCommand, PutCommand, QueryCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  balances,
  claimRefusal,
  cleanAffiliateUpdate,
  cleanApplication,
  cleanPayoutMethod,
  cleanSettings,
  effectiveSettings,
  maskEmail,
  newCode,
  normalizeCode,
  PARTNER_TYPES,
  PAYOUT_METHODS,
  payable,
  rateFor,
  SOURCES,
  TIERS,
} from './affiliate-rules.mjs';

const LINK_SITES = { lyrcloud: 'https://www.lyrcloud.com/', lyrsoft: 'https://lyrsoft.com/' };
const PAYOUT_MAX_ITEMS = 95; // one transaction holds 100 writes: the payout plus its commissions

export function affiliateRoutes({ ddb, table, json, error, parseBody, isStaff, accountCreatedAt, notify = async () => {}, superAdminEmail }) {
  const get = async (pk, sk) => (await ddb.send(new GetCommand({ TableName: table, Key: { pk, sk } }))).Item;
  const settingsNow = async () => effectiveSettings(await get('#settings', 'SETTINGS'));
  const condFail = (err) => err?.name === 'ConditionalCheckFailedException' || err?.name === 'TransactionCanceledException';

  async function itemsOf(pk) {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(new QueryCommand({ TableName: table, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk }, ExclusiveStartKey }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }

  // The caller's affiliate profile, made with a fresh code the first time.
  async function ensureAffiliate(caller) {
    const existing = await get(`AFF#${caller.userId}`, 'PROFILE');
    if (existing) {
      if (caller.email && existing.email !== caller.email) {
        await ddb.send(new UpdateCommand({ TableName: table, Key: { pk: existing.pk, sk: 'PROFILE' }, UpdateExpression: 'SET email = :e, #n = :n', ExpressionAttributeNames: { '#n': 'name' }, ExpressionAttributeValues: { ':e': caller.email, ':n': caller.name || existing.name || null } }));
        existing.email = caller.email;
      }
      return existing;
    }
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const code = newCode();
      const at = new Date().toISOString();
      const profile = { pk: `AFF#${caller.userId}`, sk: 'PROFILE', kind: 'affiliate', userId: caller.userId, email: caller.email || null, name: caller.name || null, code, status: 'active', createdAt: at };
      try {
        await ddb.send(new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName: table, Item: { pk: `CODE#${code}`, sk: 'CODE', userId: caller.userId, createdAt: at }, ConditionExpression: 'attribute_not_exists(pk)' } },
            { Put: { TableName: table, Item: profile, ConditionExpression: 'attribute_not_exists(pk)' } },
          ],
        }));
        return profile;
      } catch (err) {
        if (!condFail(err)) throw err;
        const raced = await get(`AFF#${caller.userId}`, 'PROFILE');
        if (raced) return raced;
      }
    }
    throw new Error('Couldn’t make an affiliate code');
  }

  const publicTerms = (settings) => ({
    enabled: settings.enabled,
    rates: settings.rates,
    tierBonus: settings.tierBonus,
    attributionDays: settings.attributionDays,
    recurringMonths: settings.recurringMonths,
    holdDays: settings.holdDays,
    minPayoutCents: settings.minPayoutCents,
    sources: Object.fromEntries(Object.entries(SOURCES).map(([k, v]) => [k, v.label])),
    tiers: Object.fromEntries(Object.entries(TIERS).map(([k, v]) => [k, v.name])),
    partnerTypes: PARTNER_TYPES,
    payoutMethods: PAYOUT_METHODS,
  });

  const commissionOut = ({ pk, sk, customerId, ...c }) => ({ id: sk.slice(2), ...c });
  const payoutOut = ({ pk, sk, commissionKeys, ...p }) => ({ ...p, count: commissionKeys?.length || 0 });

  async function summary(caller) {
    const [settings, affiliate] = await Promise.all([settingsNow(), ensureAffiliate(caller)]);
    const items = await itemsOf(`AFF#${caller.userId}`);
    const commissions = items.filter((i) => i.sk.startsWith('C#'));
    const referrals = items.filter((i) => i.sk.startsWith('R#'));
    const payouts = items.filter((i) => i.sk.startsWith('P#'));
    const newest = (a, b) => String(b.createdAt || b.at || b.requestedAt).localeCompare(String(a.createdAt || a.at || a.requestedAt));
    const referredBy = await get(`REF#${caller.userId}`, 'REF');
    return {
      ...publicTerms(settings),
      code: affiliate.code,
      status: affiliate.status,
      links: Object.fromEntries(Object.entries(LINK_SITES).map(([k, url]) => [k, `${url}?ref=${affiliate.code}`])),
      myRates: Object.fromEntries(Object.keys(SOURCES).map((s) => [s, rateFor(s, affiliate, settings)])),
      partner: affiliate.partner ? { ...affiliate.partner, note: undefined } : null,
      payoutMethod: affiliate.payoutMethod || null,
      balances: balances(commissions),
      referrals: { count: referrals.length, customers: referrals.filter((r) => commissions.some((c) => c.customerId === r.customerId && c.status !== 'reversed')).length,
        recent: referrals.sort(newest).slice(0, 20).map((r) => ({ who: r.who, at: r.at, site: r.site || null })) },
      commissions: commissions.sort(newest).slice(0, 100).map(commissionOut),
      payouts: payouts.sort(newest).slice(0, 30).map(payoutOut),
      referredBy: referredBy ? { at: referredBy.at } : null,
    };
  }

  async function claim(event, caller) {
    const body = parseBody(event);
    const code = normalizeCode(body?.code);
    if (!code) return error(400, 'That referral link isn’t valid.');
    const owner = await get(`CODE#${code}`, 'CODE');
    const [settings, affiliate, existingReferral, createdAt] = await Promise.all([
      settingsNow(), owner ? get(`AFF#${owner.userId}`, 'PROFILE') : null, get(`REF#${caller.userId}`, 'REF'), accountCreatedAt(caller),
    ]);
    const refused = claimRefusal({ customerId: caller.userId, accountCreatedAt: createdAt, affiliate, existingReferral, settings });
    if (refused) return error(existingReferral ? 409 : 400, refused);
    const at = new Date().toISOString();
    const site = ['lyrcloud', 'lyrsoft'].includes(body?.site) ? body.site : null;
    try {
      await ddb.send(new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: table, Item: { pk: `REF#${caller.userId}`, sk: 'REF', affiliateId: affiliate.userId, code, at, site }, ConditionExpression: 'attribute_not_exists(pk)' } },
          { Put: { TableName: table, Item: { pk: `AFF#${affiliate.userId}`, sk: `R#${caller.userId}`, kind: 'referral', customerId: caller.userId, who: maskEmail(caller.email), at, site } } },
        ],
      }));
    } catch (err) {
      if (condFail(err)) return error(409, 'Your account was already referred.');
      throw err;
    }
    return json(201, { referred: true, by: affiliate.name ? affiliate.name.split(' ')[0] : 'a Lyr partner' });
  }

  async function setCode(event, caller) {
    const code = normalizeCode(parseBody(event)?.code);
    if (!code) return error(400, 'Use 4–20 letters, digits or dashes.');
    const affiliate = await ensureAffiliate(caller);
    if (affiliate.code === code) return json(200, await summary(caller));
    const taken = await get(`CODE#${code}`, 'CODE');
    if (taken && taken.userId !== caller.userId) return error(409, 'That code is taken. Try another.');
    try {
      await ddb.send(new TransactWriteCommand({
        TransactItems: [
          ...(taken ? [] : [{ Put: { TableName: table, Item: { pk: `CODE#${code}`, sk: 'CODE', userId: caller.userId, createdAt: new Date().toISOString() }, ConditionExpression: 'attribute_not_exists(pk)' } }]),
          { Update: { TableName: table, Key: { pk: `AFF#${caller.userId}`, sk: 'PROFILE' }, UpdateExpression: 'SET code = :c', ExpressionAttributeValues: { ':c': code } } },
        ],
      }));
    } catch (err) {
      if (condFail(err)) return error(409, 'That code is taken. Try another.');
      throw err;
    }
    return json(200, await summary(caller));
  }

  async function setPayoutMethod(event, caller) {
    const [method, problem] = cleanPayoutMethod(parseBody(event));
    if (problem) return error(400, problem);
    await ensureAffiliate(caller);
    await ddb.send(new UpdateCommand({ TableName: table, Key: { pk: `AFF#${caller.userId}`, sk: 'PROFILE' }, UpdateExpression: 'SET payoutMethod = :m', ExpressionAttributeValues: { ':m': { ...method, updatedAt: new Date().toISOString() } } }));
    return json(200, await summary(caller));
  }

  async function requestPayout(caller) {
    const [settings, affiliate] = await Promise.all([settingsNow(), ensureAffiliate(caller)]);
    if (affiliate.status === 'suspended') return error(403, 'Your affiliate account is on hold. Contact support@lyrcloud.com.');
    if (!affiliate.payoutMethod) return error(400, 'Choose how you’d like to be paid first.');
    const items = await itemsOf(`AFF#${caller.userId}`);
    if (items.some((i) => i.sk.startsWith('P#') && i.status === 'requested')) return error(409, 'You already have a payout waiting. We’ll pay it soon.');
    const chosen = payable(items.filter((i) => i.sk.startsWith('C#')))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .slice(0, PAYOUT_MAX_ITEMS);
    const amountCents = chosen.reduce((t, c) => t + c.commissionCents, 0);
    if (amountCents < settings.minPayoutCents) return error(400, `Payouts start at $${(settings.minPayoutCents / 100).toFixed(2)}. You have $${(Math.max(0, amountCents) / 100).toFixed(2)} ready.`);
    const payoutId = randomUUID();
    const at = new Date().toISOString();
    const payout = {
      pk: `AFF#${caller.userId}`, sk: `P#${payoutId}`, kind: 'payout', payoutId, affiliateId: caller.userId, email: caller.email || null,
      amountCents, method: affiliate.payoutMethod, status: 'requested', requestedAt: at, commissionKeys: chosen.map((c) => c.sk),
    };
    try {
      await ddb.send(new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: table, Item: payout, ConditionExpression: 'attribute_not_exists(pk)' } },
          ...chosen.map((c) => ({ Update: {
            TableName: table, Key: { pk: c.pk, sk: c.sk },
            UpdateExpression: 'SET payoutId = :id',
            ConditionExpression: '#s = :p AND attribute_not_exists(payoutId)',
            ExpressionAttributeNames: { '#s': 'status' },
            ExpressionAttributeValues: { ':id': payoutId, ':p': 'pending' },
          } })),
        ],
      }));
    } catch (err) {
      if (condFail(err)) return error(409, 'Your balance just changed. Please try again.');
      throw err;
    }
    await notify(superAdminEmail, `Affiliate payout requested: $${(amountCents / 100).toFixed(2)}`,
      `${caller.email || caller.userId} asked to be paid $${(amountCents / 100).toFixed(2)} by ${PAYOUT_METHODS[affiliate.payoutMethod.method]}.\n\nPay it, then mark it paid in the admin console: https://www.lyrcloud.com/dash/#/admin?tab=affiliates`);
    return json(201, await summary(caller));
  }

  async function applyPartner(event, caller) {
    const [fields, problem] = cleanApplication(parseBody(event));
    if (problem) return error(400, problem);
    const affiliate = await ensureAffiliate(caller);
    const current = affiliate.partner || {};
    const at = new Date().toISOString();
    // An approved partner updates their details without a new review.
    const partner = ['approved', 'suspended'].includes(current.status)
      ? { ...current, ...fields, updatedAt: at }
      : { ...fields, status: 'pending', tier: current.tier || 'registered', appliedAt: at };
    await ddb.send(new UpdateCommand({ TableName: table, Key: { pk: `AFF#${caller.userId}`, sk: 'PROFILE' }, UpdateExpression: 'SET partner = :p', ExpressionAttributeValues: { ':p': partner } }));
    if (partner.status === 'pending') {
      await notify(superAdminEmail, `New partner application: ${fields.company}`,
        `${caller.email || caller.userId} applied to be a ${PARTNER_TYPES[fields.type]}.\n\nCompany: ${fields.company}\nWebsite: ${fields.website}\nCountry: ${fields.country}\nAudience: ${fields.audience}\n\n${fields.about}\n\nReview it: https://www.lyrcloud.com/dash/#/admin?tab=affiliates`);
    }
    return json(200, await summary(caller));
  }

  // ---------------------------------------------------------------- staff

  async function adminList() {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(new ScanCommand({ TableName: table, ExclusiveStartKey }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    const byAff = new Map();
    for (const item of items) {
      if (!item.pk.startsWith('AFF#')) continue;
      const entry = byAff.get(item.pk) || { profile: null, commissions: [], referrals: 0, payouts: [] };
      if (item.sk === 'PROFILE') entry.profile = item;
      else if (item.sk.startsWith('C#')) entry.commissions.push(item);
      else if (item.sk.startsWith('R#')) entry.referrals += 1;
      else if (item.sk.startsWith('P#')) entry.payouts.push(item);
      byAff.set(item.pk, entry);
    }
    const stored = items.find((i) => i.pk === '#settings');
    const affiliates = [...byAff.values()].filter((e) => e.profile).map(({ profile, commissions, referrals, payouts }) => ({
      userId: profile.userId, email: profile.email, name: profile.name, code: profile.code, status: profile.status, createdAt: profile.createdAt,
      partner: profile.partner || null, payoutMethod: profile.payoutMethod || null, referrals,
      sales: commissions.filter((c) => c.status !== 'reversed' && c.commissionCents > 0).length,
      salesCents: commissions.filter((c) => c.status !== 'reversed').reduce((t, c) => t + (c.saleCents || 0), 0),
      balances: balances(commissions),
      payoutRequested: payouts.some((p) => p.status === 'requested'),
    }));
    const payouts = [...byAff.values()].flatMap((e) => e.payouts.map((p) => ({ ...payoutOut(p), affiliateEmail: e.profile?.email || null })))
      .sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt))).slice(0, 100);
    const recent = [...byAff.values()].flatMap((e) => e.commissions.map((c) => ({ ...commissionOut(c), affiliateEmail: e.profile?.email || null })))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 50);
    return { settings: effectiveSettings(stored), terms: publicTerms(effectiveSettings(stored)), affiliates, payouts, recent };
  }

  async function adminUpdate(event, userId, caller) {
    const [changes, problem] = cleanAffiliateUpdate(parseBody(event));
    if (problem) return error(400, problem);
    const affiliate = await get(`AFF#${userId}`, 'PROFILE');
    if (!affiliate) return error(404, 'No such affiliate.');
    const at = new Date().toISOString();
    const next = { ...affiliate };
    if (changes.status) next.status = changes.status;
    if (changes.partnerStatus || changes.tier || 'note' in changes) {
      next.partner = { ...(affiliate.partner || { appliedAt: at }), ...(changes.partnerStatus ? { status: changes.partnerStatus } : {}),
        ...(changes.tier ? { tier: changes.tier } : {}), ...('note' in changes ? { note: changes.note } : {}),
        reviewedAt: at, reviewedBy: caller.email || caller.userId };
      if (!next.partner.tier) next.partner.tier = 'registered';
      if (!next.partner.status) next.partner.status = 'approved';
    }
    await ddb.send(new PutCommand({ TableName: table, Item: next }));
    const approvedNow = next.partner?.status === 'approved' && affiliate.partner?.status !== 'approved';
    if (approvedNow && next.email) {
      await notify(next.email, 'You’re a Lyr partner',
        `Your application was approved: you're a ${TIERS[next.partner.tier].name}.\n\nYour partner dashboard, links and commissions: https://www.lyrcloud.com/dash/#/affiliate\n\nThanks for working with Lyrcloud and Lyrsoft.`);
    }
    return json(200, { ok: true });
  }

  async function adminPayout(event, userId, payoutId, caller) {
    const body = parseBody(event);
    if (!['paid', 'rejected'].includes(body?.status)) return error(400, 'status is paid or rejected.');
    const pk = `AFF#${userId}`;
    const payout = await get(pk, `P#${payoutId}`);
    if (!payout) return error(404, 'No such payout.');
    if (payout.status !== 'requested') return error(409, `That payout is already ${payout.status}.`);
    const at = new Date().toISOString();
    const reference = String(body.reference ?? '').trim().slice(0, 200);
    try {
      await ddb.send(new UpdateCommand({
        TableName: table, Key: { pk, sk: `P#${payoutId}` },
        UpdateExpression: 'SET #s = :s, decidedAt = :at, decidedBy = :by, #r = :ref',
        ConditionExpression: '#s = :requested',
        ExpressionAttributeNames: { '#s': 'status', '#r': 'reference' },
        ExpressionAttributeValues: { ':s': body.status, ':at': at, ':by': caller.email || caller.userId, ':ref': reference, ':requested': 'requested' },
      }));
    } catch (err) {
      if (condFail(err)) return error(409, 'That payout was just changed.');
      throw err;
    }
    for (const sk of payout.commissionKeys || []) {
      const update = body.status === 'paid'
        ? { UpdateExpression: 'SET #s = :paid, paidAt = :at', ExpressionAttributeValues: { ':paid': 'paid', ':at': at, ':p': 'pending', ':id': payoutId } }
        : { UpdateExpression: 'REMOVE payoutId', ExpressionAttributeValues: { ':p': 'pending', ':id': payoutId } };
      await ddb.send(new UpdateCommand({
        TableName: table, Key: { pk, sk }, ...update,
        ConditionExpression: '#s = :p AND payoutId = :id',
        ExpressionAttributeNames: { '#s': 'status' },
      })).catch((err) => { if (!condFail(err)) throw err; });
    }
    if (payout.email) {
      await notify(payout.email, body.status === 'paid' ? 'Your Lyr affiliate payout was sent' : 'About your Lyr affiliate payout',
        body.status === 'paid'
          ? `We sent your payout of $${(payout.amountCents / 100).toFixed(2)} by ${PAYOUT_METHODS[payout.method?.method] || 'your chosen method'}.${reference ? `\nReference: ${reference}` : ''}\n\nhttps://www.lyrcloud.com/dash/#/affiliate`
          : `We couldn't send your payout of $${(payout.amountCents / 100).toFixed(2)}${reference ? `: ${reference}` : ''}. The amount is back in your available balance; check your payout details and ask again.\n\nhttps://www.lyrcloud.com/dash/#/affiliate`);
    }
    return json(200, { ok: true });
  }

  // ---------------------------------------------------------------- dispatch

  return {
    publicRoute: async (method, path) => (method === 'GET' && path === '/public/affiliate' ? json(200, publicTerms(await settingsNow())) : null),

    async route(event, method, path, caller, callerRole) {
      if (!table) return error(503, 'The affiliate program isn’t set up yet.');
      if (path === '/affiliate' && method === 'GET') return json(200, await summary(caller));
      if (path === '/affiliate/claim' && method === 'POST') return claim(event, caller);
      if (path === '/affiliate/code' && method === 'PUT') return setCode(event, caller);
      if (path === '/affiliate/payout-method' && method === 'PUT') return setPayoutMethod(event, caller);
      if (path === '/affiliate/payouts' && method === 'POST') return requestPayout(caller);
      if (path === '/affiliate/partner' && method === 'POST') return applyPartner(event, caller);

      if (!path.startsWith('/admin/affiliates')) return null;
      if (!isStaff(callerRole)) return error(403, 'Admins only.');
      if (path === '/admin/affiliates' && method === 'GET') return json(200, await adminList());
      if (path === '/admin/affiliates/settings' && method === 'PUT') {
        if (callerRole !== 'superadmin') return error(403, 'Only the super admin can change the program.');
        const current = await get('#settings', 'SETTINGS');
        const [next, problem] = cleanSettings(parseBody(event), effectiveSettings(current));
        if (problem) return error(400, problem);
        await ddb.send(new PutCommand({ TableName: table, Item: { pk: '#settings', sk: 'SETTINGS', ...next, updatedAt: new Date().toISOString(), updatedBy: caller.email || caller.userId } }));
        return json(200, { settings: next });
      }
      const payoutMatch = path.match(/^\/admin\/affiliates\/([\w-]{1,64})\/payouts\/([a-f0-9-]{36})$/);
      if (payoutMatch && method === 'PUT') {
        if (callerRole !== 'superadmin') return error(403, 'Only the super admin can settle payouts.');
        return adminPayout(event, payoutMatch[1], payoutMatch[2], caller);
      }
      const userMatch = path.match(/^\/admin\/affiliates\/([\w-]{1,64})$/);
      if (userMatch && method === 'PUT') return adminUpdate(event, userMatch[1], caller);
      return error(404, 'not_found');
    },
  };
}
