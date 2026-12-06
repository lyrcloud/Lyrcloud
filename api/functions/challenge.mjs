// Lyrcloud Challenge: a CAPTCHA alternative for clients' forms. The rules: plans, sites, keys and tokens.
//
// 1. The widget (www.lyrcloud.com/challenge.js) asks the challenge CDN for a puzzle:
//      GET https://<challenge CDN>/v1/new?sitekey=lc_…   (a CloudFront Function, challenge-edge.js; no Lambda)
//    -> challenge "v1|<sitekey>|<bits>|<exp>|<host>|<salt>|<sig>", signed with the challenge key.
// 2. The browser finds an answer whose SHA-256("<challenge>:<answer>") starts with <bits> zero bits, and puts
//    "<challenge>~<answer>" in the form as lyr-challenge-response.
// 3. The client's server sends it with its secret to POST https://<challenge CDN>/v1/verify (or env.CHALLENGE
//    .verify()), which checks the signature, the answer, the site, the host and that it wasn't used before.
//
// Site settings live in the data table and are copied to the CDN's KeyValueStore ("s:<sitekey>" -> { b, h }),
// where the edge function reads them; the challenge key ("__key") is derived from the platform secret.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const CHALLENGE_LIMITS = {
  launch: { sites: 3, verifications: 100_000 },
  scale: { sites: 50, verifications: 2_000_000 },
  enterprise: { sites: 500, verifications: 20_000_000 },
};
export const challengeLimitsFor = (plan) => CHALLENGE_LIMITS[plan] || CHALLENGE_LIMITS.launch;
export const CENTS_PER_THOUSAND = 5; // $0.05 per 1,000 verifications past the plan
export const overageCents = (n, included) => Math.max(0, Math.ceil(((n - included) * CENTS_PER_THOUSAND) / 1000 - 1e-9));

export const DIFFICULTY = { low: 15, normal: 18, high: 20 };
export const WEBDRIVER_EXTRA_BITS = 3; // the edge adds these when the widget reports an automated browser
export const MAX_HOSTS = 10;

export const challengeKey = (platformSecret) => createHmac('sha256', platformSecret).update('lyrcloud-challenge-v1').digest('hex');
export const newSitekey = () => `lc_${randomBytes(15).toString('base64url')}`;
export const newSecret = () => `lcs_${randomBytes(24).toString('base64url')}`;
export const secretHash = (secret) => createHash('sha256').update(`lyrcloud-challenge-secret\n${secret}`).digest('hex');
export const SITEKEY_RE = /^lc_[A-Za-z0-9_-]{20}$/;
export const SECRET_RE = /^lcs_[A-Za-z0-9_-]{32}$/;

// Hostnames a site's widget may run on: exact names or their subdomains; "localhost" for development.
export function cleanHosts(hosts) {
  if (hosts === undefined || hosts === null) return [[], null];
  if (!Array.isArray(hosts)) return [null, 'hosts must be a list, such as ["example.com"].'];
  if (hosts.length > MAX_HOSTS) return [null, `A site can have at most ${MAX_HOSTS} hostnames.`];
  const out = [];
  for (const raw of hosts) {
    const host = String(raw).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/\.$/, '');
    if (host !== 'localhost' && !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) return [null, `${raw} isn’t a hostname, such as example.com.`];
    if (!out.includes(host)) out.push(host);
  }
  return [out, null];
}
export const hostAllowed = (host, hosts) => !hosts?.length || hosts.some((h) => host === h || host.endsWith(`.${h}`));

export function siteError({ name, difficulty } = {}) {
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 80)) return 'name must be 1–80 characters.';
  if (difficulty !== undefined && !DIFFICULTY[difficulty]) return 'difficulty must be low, normal or high.';
  return null;
}

// What the edge function needs to know about a site.
export const edgeValue = (site) => JSON.stringify({ b: DIFFICULTY[site.difficulty] || DIFFICULTY.normal, h: site.hosts || [] });

export function leadingZeroBits(buf) {
  let bits = 0;
  for (const byte of buf) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

const SIG_LENGTH = 32;
export const signChallenge = (key, payload) => createHmac('sha256', key).update(payload).digest('hex').slice(0, SIG_LENGTH);

// A response token -> [{ sitekey, bits, exp, host, hash }, error code]. Error codes follow the common CAPTCHA
// vocabulary: missing-input-response, invalid-input-response, timeout-or-duplicate.
export function checkToken(key, token, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof token !== 'string' || !token) return [null, 'missing-input-response'];
  if (token.length > 600) return [null, 'invalid-input-response'];
  const cut = token.lastIndexOf('~');
  if (cut < 0) return [null, 'invalid-input-response'];
  const challenge = token.slice(0, cut);
  const answer = token.slice(cut + 1);
  const parts = challenge.split('|');
  if (parts.length !== 7 || parts[0] !== 'v1' || !/^\d{1,12}$/.test(answer)) return [null, 'invalid-input-response'];
  const [, sitekey, bitsText, expText, host, , sig] = parts;
  const expected = Buffer.from(signChallenge(key, parts.slice(0, 6).join('|')));
  if (Buffer.from(sig).length !== expected.length || !timingSafeEqual(Buffer.from(sig), expected)) return [null, 'invalid-input-response'];
  const bits = Number(bitsText);
  const exp = Number(expText);
  if (exp < nowSeconds) return [null, 'timeout-or-duplicate'];
  if (leadingZeroBits(createHash('sha256').update(`${challenge}:${answer}`).digest()) < bits) return [null, 'invalid-input-response'];
  return [{ sitekey, bits, exp, host, hash: createHash('sha256').update(challenge).digest('hex') }, null];
}

// Data table keys.
export const sitesPk = (owner) => `chsite#${owner}`;
export const siteByKey = (sitekey) => ({ pk: `chkey#${sitekey}`, sk: 'k' });
export const secretKey = (hash) => ({ pk: `chsecret#${hash}`, sk: 's' });
export const usedKey = (hash) => ({ pk: `chused#${hash.slice(0, 2)}`, sk: hash });
export const usageKey = (owner, month) => ({ pk: `chusage#${owner}`, sk: month });
