// Lyr affiliate and partner program, shared by Lyrcloud and Lyrsoft: pure rules (tested in
// affiliate.test.mjs). The routes are in affiliates.mjs (account API); sales are recorded by
// affiliate-ledger.mjs from the domains API (Lyrcloud domains and plans) and from Lyrsoft's work API
// (Lyrsoft plans, which keeps a copy of this file and the ledger next to its billing.mjs).
//
// How it works:
//   - Every signed-in Lyr account is an affiliate with its own code; links are lyrcloud.com/?ref=CODE and
//     lyrsoft.com/?ref=CODE. The browser keeps the code and claims it right after sign-up.
//   - A claim only counts for accounts made within attributionDays, never for yourself, and only once.
//   - Each paid order by a referred customer, within recurringMonths of the referral, earns the affiliate
//     a commission: a percentage of the plan price, or of Lyrcloud's margin on a domain (price − registrar
//     cost), since domains are sold close to cost. Approved partners get their tier's bonus on top.
//   - Commissions are held for holdDays (refund window), then can be paid out once they add up to
//     minPayoutCents. Staff pay payouts by hand (Lyrpay balance, PayPal or bank) and mark them paid.
//   - Refunds reverse the commission; if it was already paid, a negative adjustment comes off the next payout.

export const SOURCES = {
  'lyrcloud-domain': { label: 'Lyrcloud domain', base: 'margin' },
  'lyrcloud-plan': { label: 'Lyrcloud plan', base: 'price' },
  'lyrsoft-plan': { label: 'Lyrsoft plan', base: 'price' },
};

export const TIERS = {
  registered: { name: 'Registered partner' },
  silver: { name: 'Silver partner' },
  gold: { name: 'Gold partner' },
};

export const PARTNER_TYPES = {
  referral: 'Referral partner (recommend Lyr products)',
  agency: 'Agency or freelancer (build for clients)',
  reseller: 'Reseller (sell domains and plans to your customers)',
  technology: 'Technology partner (integrations and apps)',
};

export const PAYOUT_METHODS = { lyrpay: 'Lyrpay balance', paypal: 'PayPal', bank: 'Bank transfer' };

export const DEFAULT_SETTINGS = {
  enabled: true,
  rates: { 'lyrcloud-domain': 20, 'lyrcloud-plan': 20, 'lyrsoft-plan': 20 },
  tierBonus: { registered: 0, silver: 5, gold: 10 },
  attributionDays: 30,
  recurringMonths: 12,
  holdDays: 30,
  minPayoutCents: 5000,
};

const LIMITS = { attributionDays: [1, 365], recurringMonths: [0, 120], holdDays: [0, 180], minPayoutCents: [100, 1_000_000] };

// Stored settings over the defaults (unknown or broken values fall back).
export function effectiveSettings(stored = {}) {
  const s = stored || {};
  const pick = (value, fallback, [lo, hi]) => (Number.isFinite(Number(value)) && Number(value) >= lo && Number(value) <= hi ? Number(value) : fallback);
  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : DEFAULT_SETTINGS.enabled,
    rates: Object.fromEntries(Object.keys(SOURCES).map((k) => [k, pick(s.rates?.[k], DEFAULT_SETTINGS.rates[k], [0, 90])])),
    tierBonus: Object.fromEntries(Object.keys(TIERS).map((k) => [k, pick(s.tierBonus?.[k], DEFAULT_SETTINGS.tierBonus[k], [0, 50])])),
    ...Object.fromEntries(Object.entries(LIMITS).map(([k, range]) => [k, pick(s[k], DEFAULT_SETTINGS[k], range)])),
  };
}

// Checks a settings change from the super admin. Returns [settings, null] or [null, message].
export function cleanSettings(body, current = DEFAULT_SETTINGS) {
  if (!body || typeof body !== 'object') return [null, 'Send the program settings.'];
  const next = effectiveSettings(current);
  if ('enabled' in body) {
    if (typeof body.enabled !== 'boolean') return [null, 'enabled is true or false.'];
    next.enabled = body.enabled;
  }
  for (const [group, keys, max] of [['rates', Object.keys(SOURCES), 90], ['tierBonus', Object.keys(TIERS), 50]]) {
    if (!(group in body)) continue;
    for (const key of keys) {
      if (!(key in (body[group] || {}))) continue;
      const n = Number(body[group][key]);
      if (!Number.isFinite(n) || n < 0 || n > max) return [null, `${key} must be 0–${max}%.`];
      next[group][key] = Math.round(n * 10) / 10;
    }
  }
  for (const [key, [lo, hi]] of Object.entries(LIMITS)) {
    if (!(key in body)) continue;
    const n = Number(body[key]);
    if (!Number.isInteger(n) || n < lo || n > hi) return [null, `${key} must be a whole number from ${lo} to ${hi}.`];
    next[key] = n;
  }
  return [next, null];
}

// Codes are 4–20 letters, digits or dashes, kept upper case.
export const normalizeCode = (code) => {
  const c = String(code ?? '').trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9-]{2,18}[A-Z0-9]$/.test(c) ? c : null;
};

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function newCode(random = Math.random) {
  let code = '';
  for (let i = 0; i < 8; i += 1) code += CODE_ALPHABET[Math.floor(random() * CODE_ALPHABET.length)];
  return code;
}

// Why a referral claim can't count, or null when it can.
export function claimRefusal({ customerId, accountCreatedAt, affiliate, existingReferral, settings, now = new Date() }) {
  if (!settings.enabled) return 'The affiliate program is paused.';
  if (!affiliate || affiliate.status === 'suspended') return 'That referral link isn’t valid.';
  if (affiliate.userId === customerId) return 'You can’t refer yourself.';
  if (existingReferral) return 'Your account was already referred.';
  const created = Date.parse(accountCreatedAt || '');
  if (!Number.isFinite(created) || now.getTime() - created > settings.attributionDays * 86_400_000) {
    return 'Referral links are for new Lyr accounts.';
  }
  return null;
}

export const partnerApproved = (affiliate) => affiliate?.partner?.status === 'approved' && TIERS[affiliate.partner.tier];

export function rateFor(source, affiliate, settings) {
  const base = settings.rates[source] ?? 0;
  const bonus = partnerApproved(affiliate) ? settings.tierBonus[affiliate.partner.tier] ?? 0 : 0;
  return Math.min(90, base + bonus);
}

// The commission for one paid order, or null when nothing is owed.
// sale: { source, saleCents, costCents?, paidAt }; referral: { at }.
export function commissionFor({ sale, referral, affiliate, settings }) {
  const kind = SOURCES[sale.source];
  if (!kind || !settings.enabled || !affiliate || affiliate.status === 'suspended' || !referral) return null;
  const paidAt = new Date(sale.paidAt || Date.now());
  const until = new Date(referral.at);
  until.setUTCMonth(until.getUTCMonth() + settings.recurringMonths);
  if (paidAt > until) return null;
  const saleCents = Math.max(0, Math.round(Number(sale.saleCents) || 0));
  const baseCents = kind.base === 'margin' ? Math.max(0, saleCents - Math.max(0, Math.round(Number(sale.costCents) || 0))) : saleCents;
  const rate = rateFor(sale.source, affiliate, settings);
  const commissionCents = Math.floor((baseCents * rate) / 100);
  if (commissionCents <= 0) return null;
  return {
    saleCents, baseCents, rate, commissionCents,
    availableAt: new Date(paidAt.getTime() + settings.holdDays * 86_400_000).toISOString(),
  };
}

// Commissions an affiliate can be paid now: held long enough, not reversed, not in a payout yet.
// Negative adjustments always count, so they come off the next payout.
export function payable(commissions, now = new Date()) {
  return commissions.filter((c) => c.status === 'pending' && !c.payoutId && (c.commissionCents < 0 || Date.parse(c.availableAt) <= now.getTime()));
}

export function balances(commissions, now = new Date()) {
  const sum = (list) => list.reduce((t, c) => t + (Number(c.commissionCents) || 0), 0);
  const live = commissions.filter((c) => c.status !== 'reversed');
  return {
    pendingCents: sum(live.filter((c) => c.status === 'pending' && !c.payoutId && Date.parse(c.availableAt) > now.getTime() && c.commissionCents > 0)),
    availableCents: sum(payable(commissions, now)),
    requestedCents: sum(live.filter((c) => c.status === 'pending' && c.payoutId)),
    paidCents: sum(live.filter((c) => c.status === 'paid')),
    lifetimeCents: sum(live.filter((c) => c.commissionCents > 0)),
  };
}

const text = (body, key, max) => String(body?.[key] ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// A partner application. Returns [fields, null] or [null, message].
export function cleanApplication(body) {
  if (!body || typeof body !== 'object') return [null, 'Send your application.'];
  const fields = {
    company: text(body, 'company', 100),
    website: text(body, 'website', 200),
    country: text(body, 'country', 2).toUpperCase(),
    type: text(body, 'type', 20),
    audience: text(body, 'audience', 200),
    about: text(body, 'about', 800),
  };
  if (fields.company.length < 2) return [null, 'Enter your company or your name.'];
  if (!fields.website) return [null, 'Enter your website or profile link.'];
  if (!/^https?:\/\//i.test(fields.website)) fields.website = `https://${fields.website}`;
  if (!/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(fields.website)) return [null, 'That website address doesn’t look right.'];
  if (!/^[A-Z]{2}$/.test(fields.country)) return [null, 'Choose your country.'];
  if (!PARTNER_TYPES[fields.type]) return [null, 'Choose the kind of partner you are.'];
  if (fields.about.length < 20) return [null, 'Tell us a little more about how you’ll work with Lyr (20 characters or more).'];
  return [fields, null];
}

// Where to send payouts. Returns [method, null] or [null, message].
export function cleanPayoutMethod(body) {
  const method = String(body?.method || '');
  if (!PAYOUT_METHODS[method]) return [null, 'Choose Lyrpay, PayPal or bank transfer.'];
  const details = String(body?.details ?? '').trim().slice(0, 500);
  if (method === 'paypal' && !/^\S+@\S+\.\S+$/.test(details)) return [null, 'Enter the email address of your PayPal account.'];
  if (method === 'bank' && details.length < 10) return [null, 'Enter the account holder, bank, account number and SWIFT or routing number.'];
  if (method === 'lyrpay' && details && !/^\S+@\S+\.\S+$/.test(details)) return [null, 'Enter the email of your Lyrpay wallet, or leave it blank to use your sign-in email.'];
  return [{ method, details }, null];
}

// Staff changes to an affiliate. Returns [changes, null] or [null, message].
export function cleanAffiliateUpdate(body) {
  if (!body || typeof body !== 'object') return [null, 'Send the changes.'];
  const changes = {};
  if ('status' in body) {
    if (!['active', 'suspended'].includes(body.status)) return [null, 'status is active or suspended.'];
    changes.status = body.status;
  }
  if ('partnerStatus' in body) {
    if (!['pending', 'approved', 'rejected', 'suspended'].includes(body.partnerStatus)) return [null, 'partnerStatus is pending, approved, rejected or suspended.'];
    changes.partnerStatus = body.partnerStatus;
  }
  if ('tier' in body) {
    if (!TIERS[body.tier]) return [null, 'tier is registered, silver or gold.'];
    changes.tier = body.tier;
  }
  if ('note' in body) changes.note = String(body.note ?? '').trim().slice(0, 500);
  if (!Object.keys(changes).length) return [null, 'Nothing to change.'];
  return [changes, null];
}

export const maskEmail = (email) => {
  const [user, domain] = String(email || '').split('@');
  if (!domain) return 'a new customer';
  return `${user.slice(0, 2)}${'•'.repeat(Math.max(1, Math.min(6, user.length - 2)))}@${domain}`;
};
