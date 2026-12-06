// Deploy tokens: long-lived credentials for CI (GitHub Actions and the like), each limited to one function
// and to a few actions (deploy, status, releases, rollback, logs). They are shown once when made; only a
// SHA-256 hash is kept. Format: lyr_<id>_<secret>, id 12 hex characters, secret 32 random bytes.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const MAX_TOKENS = 10;
const TOKEN_RE = /^lyr_([a-f0-9]{12})_([A-Za-z0-9_-]{43})$/;

export const hashSecret = (secret) => createHash('sha256').update(secret).digest('hex');

export function newToken() {
  const id = randomBytes(6).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  return { id, token: `lyr_${id}_${secret}`, hash: hashSecret(secret) };
}

// "lyr_<id>_<secret>" -> { id, secret }, or null.
export function parseToken(value) {
  const match = TOKEN_RE.exec(String(value || '').trim());
  return match ? { id: match[1], secret: match[2] } : null;
}

export function secretMatches(secret, hash) {
  const given = Buffer.from(hashSecret(secret), 'hex');
  const expected = Buffer.from(String(hash || ''), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function labelError(label) {
  if (label === undefined || label === null || label === '') return null;
  if (typeof label !== 'string' || label.length > 60) return 'Give the token a label of at most 60 characters.';
  return null;
}

// What a deploy token may do, as [method, path suffix after /functions/<name>].
const ALLOWED = [['PUT', ''], ['GET', ''], ['GET', '/releases'], ['POST', '/rollback'], ['GET', '/logs']];
export const tokenMayCall = (method, suffix) => ALLOWED.some(([m, s]) => m === method && s === suffix);

// Data table keys: one row per token for the owner's list, one for lookup by id.
export const tokensPk = (owner, fn) => `dtoken#${owner}#${fn}`;
export const tokenKey = (id) => ({ pk: `dtokenid#${id}`, sk: 'token' });
