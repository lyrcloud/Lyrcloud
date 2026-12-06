// Sign-up rules for the lyrcloud-users pool, shared by the pre sign-up trigger (index.mjs) and the account
// API's POST /public/sign-up (api/account/signup.mjs). Each returns why a sign-up is refused, or null.
// They aim at what the bots actually sent (2026-12): throwaway inboxes, other people's Gmail addresses with
// dots sprinkled in (Gmail ignores dots, so each looks new to us but lands in a real person's inbox), and
// keyboard-mash names. They're kept narrow on purpose: a real person refused here can't sign up at all.

// Throwaway inbox services. Anything that receives mail through one of DISPOSABLE_MX is caught too (the API
// looks up MX records; the trigger can't wait on DNS).
export const DISPOSABLE_DOMAINS = new Set([
  '10minutemail.com', '10minutemail.net', '10mail.org', '1secmail.com', '1secmail.net', '1secmail.org', 'armyspy.com',
  'burnermail.io', 'byom.de', 'cuvox.de', 'dayrep.com', 'discard.email', 'dispostable.com', 'dropmail.me', 'einrot.com',
  'emailfake.com', 'emailondeck.com', 'emltmp.com', 'euploading.com', 'fakeinbox.com', 'fleckens.hu', 'getairmail.com',
  'getnada.com', 'grr.la', 'guerrillamail.biz', 'guerrillamail.com', 'guerrillamail.de', 'guerrillamail.net',
  'guerrillamail.org', 'guerrillamailblock.com', 'gustr.com', 'harakirimail.com', 'inboxkitten.com', 'jourrapide.com',
  'mail.gw', 'mail.tm', 'mailcatch.com', 'maildrop.cc', 'mailinator.com', 'mailinator.net', 'mailnesia.com', 'mailpoof.com',
  'minuteinbox.com', 'mintemail.com', 'moakt.com', 'mohmal.com', 'mytemp.email', 'nada.email', 'rhyta.com', 'sharklasers.com',
  'spam4.me', 'spamgourmet.com', 'superrito.com', 'teleworm.us', 'temp-mail.io', 'temp-mail.org', 'tempail.com',
  'tempinbox.com', 'tempmail.com', 'tempmailo.com', 'tempr.email', 'throwawaymail.com', 'tmail.ws', 'tmpmail.net',
  'tmpmail.org', 'trashmail.com', 'trashmail.de', 'trbvm.com', 'yopmail.com', 'yopmail.fr', 'yopmail.net',
]);
// Mail hosts that only serve throwaway inboxes (euploading.com's MX is mx.smtp.is).
export const DISPOSABLE_MX = ['smtp.is', 'mailinator.com', 'yopmail.com', 'guerrillamail.com'];

const GMAIL = new Set(['gmail.com', 'googlemail.com']);
// Runs along a keyboard row: nobody's name has these. Five-letter runs, plus four-letter ones no name contains.
const KEYBOARD_RUNS = /qwert|werty|ertyu|rtyui|tyuio|yuiop|asdf|sdfg|dfgh|fghj|ghjk|hjkl|qwer|zxcv|xcvb|cvbn|vbnm/;

export const MESSAGES = {
  'disposable-email': 'Use a permanent email address, not a temporary inbox.',
  'dotted-gmail': 'Enter your Gmail address the way you normally write it.',
  'mash-name': 'Enter your real name.',
  'bad-email': 'Enter a valid email address.',
};

export const domainOf = (email) => String(email || '').trim().toLowerCase().split('@')[1] || '';

export function emailProblem(email) {
  const clean = String(email || '').trim().toLowerCase();
  const at = clean.lastIndexOf('@');
  if (at < 1 || at === clean.length - 1) return 'bad-email';
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  if (DISPOSABLE_DOMAINS.has(domain) || [...DISPOSABLE_DOMAINS].some((d) => domain.endsWith(`.${d}`))) return 'disposable-email';
  if (GMAIL.has(domain)) {
    const parts = local.split('+')[0].split('.');
    // "first.last" and "a.b.smith" are normal; the bots sent "ber.ge.ma.n.n10.0.8" and "san.ic.h".
    if (parts.length >= 4 || (parts.length === 3 && parts[2].length === 1)) return 'dotted-gmail';
  }
  return null;
}

export const mxIsDisposable = (hosts) =>
  hosts.some((host) => DISPOSABLE_MX.some((bad) => String(host).toLowerCase().replace(/\.$/, '') === bad || String(host).toLowerCase().replace(/\.$/, '').endsWith(`.${bad}`)));

export function nameProblem(name) {
  const words = String(name || '').toLowerCase().split(/[\s.,'’-]+/).filter(Boolean);
  for (const word of words) {
    if (!/^[a-z]+$/.test(word)) continue; // only Latin letters are judged; other scripts pass
    if (word.length >= 5 && !/[aeiouy]/.test(word)) return 'mash-name';
    if (KEYBOARD_RUNS.test(word)) return 'mash-name';
  }
  return null;
}

// Both checks, email first.
export const signUpProblem = (email, name) => emailProblem(email) || nameProblem(name);
