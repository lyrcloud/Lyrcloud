// Cognito pre sign-up trigger for lyrcloud-users (stack lyrcloud-auth-guard, infra/aws/auth-guard.yml).
// Bots were calling Cognito's SignUp API directly with other people's email addresses, so Cognito sent
// those strangers verification emails. A sign-up must now carry a proof of work, made by the browser
// (src/pow.js) and passed as ValidationData: a nonce "<email>|<time>" and an answer whose
// SHA-256("<nonce>:<answer>") starts with POW_BITS zero bits. It costs a browser about a second per sign-up.
//
// ENFORCE=false only logs sign-ups without a valid proof; true refuses them. Every app that signs people
// up with this pool must send the proof before it's turned on (lyrsoft.com's sign-up form uses this pool).
// Only PreSignUp_SignUp is checked: Google/GitHub sign-ins and admin-created users pass straight through.
import { createHash } from 'node:crypto';

export const POW_BITS = Number(process.env.POW_BITS || 18);
const MAX_AGE_MS = 30 * 60 * 1000;
const MAX_SKEW_MS = 2 * 60 * 1000;
const ENFORCE = process.env.ENFORCE === 'true';
export const REFUSED = 'We couldn’t verify this sign-up. Reload the page and try again.';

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

// Why a proof doesn't hold, or null when it does.
export function checkProof(email, data = {}, now = Date.now(), bits = POW_BITS) {
  const nonce = data.powNonce;
  const answer = data.powAnswer;
  if (typeof nonce !== 'string' || typeof answer !== 'string') return 'missing';
  if (nonce.length > 400 || answer.length > 20 || !/^\d+$/.test(answer)) return 'malformed';
  const cut = nonce.lastIndexOf('|');
  if (cut < 0 || nonce.slice(0, cut) !== String(email || '').trim().toLowerCase()) return 'other-email';
  const time = Number(nonce.slice(cut + 1));
  if (!Number.isFinite(time) || time > now + MAX_SKEW_MS || now - time > MAX_AGE_MS) return 'expired';
  if (leadingZeroBits(createHash('sha256').update(`${nonce}:${answer}`).digest()) < bits) return 'wrong-answer';
  return null;
}

export async function handler(event) {
  if (event.triggerSource !== 'PreSignUp_SignUp') return event;
  const email = event.request?.userAttributes?.email || '';
  const reason = checkProof(email, event.request?.validationData || {});
  if (!reason) return event;
  console.log(JSON.stringify({
    event: ENFORCE ? 'sign-up refused' : 'sign-up without proof (log only)',
    reason,
    clientId: event.callerContext?.clientId,
    emailDomain: email.split('@')[1] || '',
  }));
  if (ENFORCE) throw new Error(REFUSED);
  return event;
}
