// OpenSRS (Tucows, https://domains.opensrs.guide/llms.txt): Lyrcloud's second registrar, next to DNA. XML
// ("OPS envelopes") posted over HTTPS, signed with MD5(MD5(xml + key) + key). This file has the client and the
// pure translations between OpenSRS's shapes and ours; index.mjs decides which registrar handles what.
//
// Live calls are only accepted from IP addresses added in the reseller panel (Account Settings -> IP Access
// Rules); the test system, Horizon, takes calls from anywhere and is free.
import { createHash, randomBytes } from 'node:crypto';
import { cleanContact } from './rules.mjs';

export const OPENSRS_LIVE = 'https://rr-n1-tor.opensrs.net:55443';
export const OPENSRS_TEST = 'https://horizon.opensrs.net:55443';

export class OpenSrsError extends Error {
  constructor(message, { status = 502, code = null, data = null, sent = true } = {}) {
    super(message);
    this.name = 'OpenSrsError';
    this.status = status;
    this.code = code; // OpenSRS's response_code (a number), or a Lyrcloud:… string
    this.data = data;
    this.sent = sent; // false when the request never reached OpenSRS, so nothing can have happened
  }
}

// ------------------------------------------------------------------ XML

const escapeXml = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

// A JavaScript value -> OPS data: objects are dt_assoc, arrays dt_array, everything else a scalar.
export function toOps(value) {
  if (Array.isArray(value)) return `<dt_array>${value.map((item, i) => `<item key="${i}">${toOps(item)}</item>`).join('')}</dt_array>`;
  if (value && typeof value === 'object') {
    return `<dt_assoc>${Object.entries(value).filter(([, v]) => v !== undefined && v !== null)
      .map(([key, v]) => `<item key="${escapeXml(key)}">${toOps(v)}</item>`).join('')}</dt_assoc>`;
  }
  return escapeXml(value ?? '');
}

export function envelope(body) {
  return `<?xml version='1.0' encoding='UTF-8' standalone='no' ?><!DOCTYPE OPS_envelope SYSTEM 'ops.dtd'><OPS_envelope><header><version>0.9</version></header><body><data_block>${toOps(body)}</data_block></body></OPS_envelope>`;
}

const unescapeXml = (text) => text
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&(lt|gt|quot|apos|amp|#\d+|#x[\da-f]+);/gi, (_, name) => {
    const lower = name.toLowerCase();
    if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16));
    if (lower.startsWith('#')) return String.fromCodePoint(Number(lower.slice(1)));
    return { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[lower];
  });

// OPS XML -> JavaScript: dt_assoc becomes an object, dt_array an array (by key), text a string.
export function fromOps(xml) {
  const tokens = String(xml).replace(/<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<!--[\s\S]*?-->/g, '')
    .match(/<!\[CDATA\[[\s\S]*?\]\]>|<[^>]+>|[^<]+/g) || [];
  let i = 0;
  const attr = (tag, name) => tag.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`))?.slice(1).find((v) => v !== undefined);
  // Reads the content of an element up to its closing tag; returns a container or text.
  function content(closing) {
    let text = '';
    let value;
    while (i < tokens.length) {
      const token = tokens[i++];
      if (token.startsWith('</')) {
        if (token.slice(2, -1).trim() === closing) break;
        continue;
      }
      if (token.startsWith('<![CDATA[')) { text += unescapeXml(token); continue; }
      if (!token.startsWith('<')) { text += unescapeXml(token); continue; }
      const name = token.slice(1).replace(/\/?>$/, '').trim().split(/\s/)[0];
      const selfClosing = token.endsWith('/>');
      if (name === 'dt_assoc' || name === 'dt_array') {
        value = selfClosing ? (name === 'dt_assoc' ? {} : []) : container(name);
      } else if (!selfClosing) {
        const inner = content(name);
        if (inner !== '' && value === undefined) value = inner;
      }
    }
    return value !== undefined ? value : text.trim();
  }
  function container(name) {
    const out = name === 'dt_assoc' ? {} : [];
    while (i < tokens.length) {
      const token = tokens[i++];
      if (token === `</${name}>`) break;
      if (!token.startsWith('<item')) continue;
      const key = attr(token, 'key') ?? '';
      const value = token.endsWith('/>') ? '' : content('item');
      if (Array.isArray(out)) out[Number(key)] = value;
      else out[key] = value;
    }
    return Array.isArray(out) ? out.filter((v) => v !== undefined) : out;
  }
  while (i < tokens.length) {
    const token = tokens[i++];
    if (token.startsWith('<data_block')) return content('data_block');
  }
  return null;
}

export const signature = (xml, apiKey) => {
  const md5 = (text) => createHash('md5').update(text, 'utf8').digest('hex');
  return md5(md5(xml + apiKey) + apiKey);
};

// ------------------------------------------------------------------ client

// Codes that mean OpenSRS couldn't act for Lyrcloud's own account reasons: nothing happened to the domain.
const ACCOUNT_CODES = [410, 440];

// One OpenSRS command. Resolves to { code, text, attributes } when is_success is 1 (a lookup's "taken" is a
// success too); otherwise throws OpenSrsError with OpenSRS's response_code and text.
export async function opensrsCall({ base, username, apiKey }, action, attributes = {}, { object = 'DOMAIN', domain, timeoutMs = 30_000, fetchImpl = fetch } = {}) {
  const body = { protocol: 'XCP', action: action.toUpperCase(), object, ...(domain ? { domain } : {}), attributes };
  const xml = envelope(body);
  let res;
  try {
    res = await fetchImpl(base, {
      method: 'POST',
      headers: { 'content-type': 'text/xml', 'X-Username': username, 'X-Signature': signature(xml, apiKey) },
      body: xml,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // A timeout may have reached OpenSRS; a refused connection or unknown host never did.
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    throw new OpenSrsError(timedOut ? 'The registrar took too long to answer.' : 'Couldn’t reach the registrar.', { status: 504, code: timedOut ? 'Lyrcloud:Timeout' : 'Lyrcloud:Unreachable', sent: timedOut });
  }
  const text = await res.text();
  if (res.status === 401 || res.status === 403) throw new OpenSrsError('The registrar refused Lyrcloud’s API key.', { status: 401, code: 410, sent: false });
  if (!res.ok) throw new OpenSrsError(`The registrar answered ${res.status}.`, { status: 502, code: `Lyrcloud:Http${res.status}` });
  const reply = fromOps(text);
  if (!reply || typeof reply !== 'object') throw new OpenSrsError('The registrar sent an answer Lyrcloud couldn’t read.', { status: 502, code: 'Lyrcloud:BadReply' });
  const code = Number(reply.response_code);
  const message = String(reply.response_text || '').trim();
  const out = { code, text: message, attributes: reply.attributes && typeof reply.attributes === 'object' ? reply.attributes : {} };
  if (String(reply.is_success) === '1') return out;
  // 400 covers both refused IPs and unknown usernames ("Could not get credentials for reseller …", seen on Horizon).
  const accessDenied = code === 400 && /invalid ip|access denied/i.test(message);
  const badLogin = code === 400 && /credentials|authenticat/i.test(message);
  const account = ACCOUNT_CODES.includes(code) || accessDenied || badLogin;
  throw new OpenSrsError(message || `The registrar refused the request (${code}).`, {
    // 7xx is the registry or OpenSRS being unreachable, except 701: "TLD not serviced", a plain refusal.
    status: account || (code >= 700 && code !== 701) ? 503 : 409,
    code: accessDenied ? 'Lyrcloud:IpNotAllowed' : badLogin ? 410 : code,
    data: out.attributes,
    sent: !account,
  });
}

// OpenSRS couldn't act because of Lyrcloud's account (key, IP, funds) or couldn't be reached at all.
// Nothing was bought, so the other registrar may take the order.
export function opensrsAccountProblem(err) {
  return err instanceof OpenSrsError && (err.sent === false || ACCOUNT_CODES.includes(err.code) || err.code === 'Lyrcloud:IpNotAllowed');
}

// A request that may have gone through even though no answer came back: never refund or retry it blindly.
export const opensrsMaybeDone = (err) => err instanceof OpenSrsError && err.code === 'Lyrcloud:Timeout';

// ------------------------------------------------------------------ translations

// OpenSRS dates are "YYYY-MM-DD HH:MM:SS" with no zone; read as UTC (a few hours off at most).
export function opensrsDate(value) {
  const match = String(value || '').match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
  if (!match) return null;
  const date = new Date(`${match[1]}T${match[2]}Z`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// A LOOKUP answer -> our availability words (as dnaAvailability).
export function opensrsAvailability(reply) {
  if (!reply) return 'DONT_KNOW';
  if (/premium/i.test(String(reply.attributes?.reason || ''))) return 'PREMIUM';
  if (reply.code === 210 || reply.attributes?.status === 'available') return 'AVAILABLE';
  if ([211, 221].includes(reply.code) || reply.attributes?.status === 'taken') return 'UNAVAILABLE';
  return 'DONT_KNOW';
}

// Registries that need extra registrant data (tld_data, languages, IDs, local presence) the checkout doesn't
// collect. They stay with DNA, or aren't sold.
export const OPENSRS_SPECIAL_TLDS = [
  'abogado', 'aero', 'ar', 'asia', 'au', 'be', 'br', 'ca', 'cl', 'coop', 'de', 'dk', 'es', 'eu', 'fi', 'fr', 'hk', 'hu', 'it', 'jobs',
  'law', 'lv', 'mx', 'my', 'name', 'nl', 'no', 'nu', 'nyc', 'pm', 'pro', 'pt', 're', 'ro', 'ru', 'se', 'sg', 'tel', 'tf', 'uk', 'us', 'wf', 'yt', 'za',
];

// The GET_PRICE answers for one TLD -> a price-table entry shaped like dnaPriceTable's, in USD a year.
export function opensrsPriceEntry(tld, { register, renew, transfer }) {
  const price = (reply) => {
    const value = Number(reply?.attributes?.price);
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  const years = (reply) => Object.keys(reply?.attributes?.prices || {}).map(Number).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
  const registerPrice = price(register);
  if (!Number.isFinite(registerPrice) || String(register?.attributes?.is_registry_premium) === '1') return null;
  return {
    register: registerPrice,
    renew: price(renew),
    transfer: price(transfer),
    registerYears: years(register),
    renewYears: years(renew),
    privacy: true,
    transferable: Number.isFinite(price(transfer)),
    transferCheck: true,
    plain: !OPENSRS_SPECIAL_TLDS.includes(tld),
  };
}

// Our contact -> an OpenSRS contact. Phones are "+CC.NUMBER"; a state is sent as the city where there is none.
export function opensrsContact(contact) {
  const c = cleanContact(contact);
  const digits = (value) => String(value || '').replace(/\D/g, '');
  return {
    first_name: c.firstName,
    last_name: c.lastName,
    org_name: c.organization || `${c.firstName} ${c.lastName}`,
    email: c.email,
    phone: `+${digits(c.phoneCountry)}.${digits(c.phone)}`,
    address1: c.address1,
    ...(c.address2 ? { address2: c.address2 } : {}),
    city: c.city,
    state: c.state || c.city,
    country: c.country,
    postal_code: c.zip,
  };
}

// The same contact in all four roles.
export const opensrsContactSet = (contact) => {
  const one = opensrsContact(contact);
  return { owner: one, admin: one, billing: one, tech: one };
};

export const nameserverList = (names) => names.map((name, index) => ({ name, sortorder: String(index + 1) }));

// Every domain gets its own OpenSRS end-user profile; Lyrcloud never uses these credentials again
// (reseller-level commands act on the domain directly), so they're random and not stored.
export function profileCredentials() {
  const alnum = (bytes) => randomBytes(bytes).toString('base64').replace(/[^A-Za-z0-9]/g, '');
  return { reg_username: `lc${alnum(24).slice(0, 16)}`, reg_password: `${alnum(24).slice(0, 16)}Aa1!` };
}

// check_transfer's status -> what to do: done, waiting (with words), or failed (with words).
export function opensrsTransferState(attributes) {
  const status = String(attributes?.status || '');
  if (status === 'completed') return { state: 'done' };
  if (status === 'cancelled') return { state: 'failed', reason: attributes?.reason ? `The transfer was cancelled: ${attributes.reason}` : 'The transfer was cancelled.' };
  const waiting = {
    pending_owner: 'Waiting for the domain owner to approve the transfer by e-mail.',
    pending_admin: 'Waiting for the registrar’s staff to approve the transfer.',
    pending_registry: 'Waiting for the registry. Transfers finish within 7 days unless the current registrar declines.',
  };
  return { state: 'waiting', message: waiting[status] || null };
}

// Customer-facing words for a refused transfer, by response code or reason.
export function opensrsTransferRefusal(attributes) {
  if (String(attributes?.transferrable ?? attributes?.transferable) !== '0') return null;
  const reason = String(attributes?.reason || '');
  if (/belongs to current reseller|already exists in/i.test(reason) || attributes?.reason_code === 'domain_already_belongs_to_current_reseller') return 'This domain is already with Lyrcloud’s registrar.';
  if (/60 days/i.test(reason)) return 'Domains can’t move within 60 days of being registered or transferred.';
  if (/lock/i.test(reason)) return 'This domain is locked. Unlock it at your current registrar, then try again.';
  if (/not registered|available/i.test(reason)) return 'This domain isn’t registered yet. Register it instead.';
  if (/in progress/i.test(reason)) return 'A transfer for this domain is already in progress. Wait for it to finish.';
  return reason || 'This domain can’t be transferred right now.';
}

// get_registrant_verification_status -> what the dashboard shows (as verificationFor does for DNA).
export function opensrsVerification(attributes, email) {
  const status = String(attributes?.registrant_verification_status || '');
  if (!status || status === 'verified' || status === 'admin_reviewing') return { pending: false };
  return {
    pending: true,
    email: email || null,
    deadline: opensrsDate(attributes?.verification_deadline) || (attributes?.verification_deadline ? `${attributes.verification_deadline}T00:00:00.000Z` : null),
    expired: status === 'suspended',
  };
}
