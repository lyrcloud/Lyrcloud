// Account roles: "superadmin", "admin" or "user" (same model as Lyrshop).
//
// The super admin is never stored: it is derived on every request from the
// profile Cognito returns. Google sign-ins arrive with email_verified=false
// (the attribute isn't mapped) and the GitHub bridge passes through whatever
// email GitHub reports, so the email alone isn't proof of ownership. Google
// only issues @gmail.com identities to the mailbox owner, so the super admin
// must also have signed in through Google.
import { maskPhone } from './phone.mjs';

export const SUPER_ADMIN_PROVIDER = 'GoogleOIDC';
export const ASSIGNABLE_ROLES = ['admin', 'user'];

// "Cognito" is an email-and-password account made on Lyrcloud's own sign-up form.
export const EMAIL_PROVIDER = 'Cognito';
const KNOWN_PROVIDERS = ['GoogleOIDC', 'GitHubBridge', EMAIL_PROVIDER];

// Cognito builds federated usernames as "<provider>_<id>" but may lowercase the provider part
// ("googleoidc_123…"), so an exact match on "GoogleOIDC" never recognised the super admin.
// Map any casing back to the provider's configured name.
export function normalizeProvider(provider) {
  const raw = String(provider || '');
  return KNOWN_PROVIDERS.find((name) => name.toLowerCase() === raw.toLowerCase()) || raw || null;
}

// The provider behind a Cognito username: federated ones are "<provider>_<id>"; anything else (the
// email an account signed up with) is an email-and-password account.
export function providerFromUsername(username) {
  const prefix = String(username || '').split('_')[0];
  const known = normalizeProvider(prefix);
  return KNOWN_PROVIDERS.includes(known) && known !== EMAIL_PROVIDER ? known : EMAIL_PROVIDER;
}

// The provider for a signed-in user. Accounts moved between user pools are ordinary users with the
// Google or GitHub identity linked to them, so the username no longer says which provider it is; the
// linked identities do. A link is only made to the mailbox that provider proved, so Google wins.
export function providerFor(username, identities) {
  const fromName = providerFromUsername(username);
  if (fromName !== EMAIL_PROVIDER) return fromName;
  let linked = identities;
  if (typeof linked === 'string') {
    try { linked = JSON.parse(linked); } catch { linked = []; }
  }
  const names = (Array.isArray(linked) ? linked : []).map((identity) => normalizeProvider(identity?.providerName));
  return ['GoogleOIDC', 'GitHubBridge'].find((name) => names.includes(name)) || EMAIL_PROVIDER;
}

export function roleFor(profile, superAdminEmail) {
  const email = String(profile?.email || '').toLowerCase();
  if (normalizeProvider(profile?.provider) === SUPER_ADMIN_PROVIDER && email && email === String(superAdminEmail).toLowerCase()) {
    return 'superadmin';
  }
  return profile?.role === 'admin' ? 'admin' : 'user';
}

export const isStaff = (role) => role === 'admin' || role === 'superadmin';

export const PLANS = ['launch', 'scale', 'enterprise'];
export const DEFAULT_PLAN = 'launch';
// A plan with an end date (bought with Lyrpay, or granted by staff for some months) counts until that date;
// the domains API's sweep then writes Launch back. Plans staff set without months have no end.
export const planEnded = (profile, now = Date.now()) =>
  ['lyrpay', 'grant'].includes(profile?.planSource) && Boolean(profile.planPaidThrough) && Date.parse(profile.planPaidThrough) <= now;
export const planFor = (profile) => (PLANS.includes(profile?.plan) && !planEnded(profile) ? profile.plan : DEFAULT_PLAN);
export const MAX_GRANT_MONTHS = 36;

// The end of a grant of `months` from `from` (same day of the month, or the month's last day).
export function grantUntil(months, from = new Date()) {
  const day = from.getUTCDate();
  const next = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + months, 1, from.getUTCHours(), from.getUTCMinutes(), from.getUTCSeconds()));
  next.setUTCDate(Math.min(day, new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate()));
  return next.toISOString();
}

// Who manages whom (same rule as Lyrtrip): admins manage regular users; only the super admin
// manages admins; nobody manages the super admin through the admin API.
export function canManage(actorRole, targetRole) {
  if (targetRole === 'user') return isStaff(actorRole);
  if (targetRole === 'admin') return actorRole === 'superadmin';
  return false;
}

const EDITABLE_FIELDS = ['role', 'plan', 'planMonths', 'disabled', 'name'];

// Returns [statusCode, message] when `actorRole` may not apply `changes` to an account whose role is
// `targetRole`, else null. `changes` may hold role, plan, disabled and name.
export function userUpdateError(actorRole, targetRole, changes) {
  if (!isStaff(actorRole)) return [403, 'Admins only.'];
  const keys = Object.keys(changes || {});
  if (!keys.length) return [400, 'Nothing to change.'];
  const unknown = keys.find((key) => !EDITABLE_FIELDS.includes(key));
  if (unknown) return [400, `Unknown field "${unknown}".`];
  if (targetRole === 'superadmin') return [400, "The super admin's account can't be changed here."];
  if (!canManage(actorRole, targetRole)) return [403, 'Only the super admin can manage admins.'];
  if ('role' in changes) {
    const refused = roleChangeError(actorRole, targetRole, changes.role);
    if (refused) return refused;
  }
  if ('plan' in changes && !PLANS.includes(changes.plan)) return [400, `Plan must be one of ${PLANS.join(', ')}.`];
  if ('planMonths' in changes) {
    if (!('plan' in changes) || changes.plan === DEFAULT_PLAN) return [400, 'planMonths goes with a paid plan (scale or enterprise).'];
    if (!Number.isInteger(changes.planMonths) || changes.planMonths < 1 || changes.planMonths > MAX_GRANT_MONTHS) return [400, `planMonths must be a whole number from 1 to ${MAX_GRANT_MONTHS}.`];
  }
  if ('disabled' in changes && typeof changes.disabled !== 'boolean') return [400, '"disabled" must be true or false.'];
  if ('name' in changes && (typeof changes.name !== 'string' || changes.name.length > 120)) return [400, 'Name must be text of at most 120 characters.'];
  return null;
}

// Profile photos: a small image the browser has already resized, stored on the profile row as a
// data URL. "initials" means the user chose no photo; unset means use the sign-in provider's photo.
export const AVATAR_MAX_LENGTH = 60_000;
const AVATAR_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const SELF_FIELDS = ['plan', 'name', 'avatar', 'emailUpdates'];

// Returns [statusCode, message] when the signed-in user may not make `changes` to their own profile.
export function selfUpdateError(changes) {
  const keys = Object.keys(changes || {});
  if (!keys.length) return [400, 'Nothing to change.'];
  const unknown = keys.find((key) => !SELF_FIELDS.includes(key));
  if (unknown) return [400, `Unknown field "${unknown}".`];
  if ('plan' in changes && !PLANS.includes(changes.plan)) return [400, `Plan must be one of ${PLANS.join(', ')}.`];
  // Paid plans are bought with Lyrpay (domains API, plans.mjs) or set by staff; anyone can go back to Launch.
  if ('plan' in changes && changes.plan !== DEFAULT_PLAN) return [402, 'Upgrade on the Plans page: Scale is paid with Lyrpay, Enterprise through Contact sales.'];
  if ('name' in changes) {
    const name = typeof changes.name === 'string' ? changes.name.trim() : '';
    if (!name || name.length > 120) return [400, 'Name must be 1 to 120 characters.'];
  }
  if ('avatar' in changes) {
    const { avatar } = changes;
    const ok = avatar === null || avatar === 'initials' || (typeof avatar === 'string' && avatar.length <= AVATAR_MAX_LENGTH && AVATAR_RE.test(avatar));
    if (!ok) return [400, 'Photo must be a JPEG, PNG or WebP image under 45 KB.'];
  }
  if ('emailUpdates' in changes && typeof changes.emailUpdates !== 'boolean') return [400, '"emailUpdates" must be true or false.'];
  return null;
}

// The picture to show for an account: an uploaded photo, none (initials), or the provider's photo.
export function avatarFor(profile) {
  if (profile?.avatar === 'initials') return null;
  if (typeof profile?.avatar === 'string' && AVATAR_RE.test(profile.avatar)) return profile.avatar;
  return profile?.picture ?? null;
}

const avatarSourceFor = (profile) =>
  profile?.avatar === 'initials' ? 'initials' : typeof profile?.avatar === 'string' && AVATAR_RE.test(profile.avatar) ? 'upload' : 'provider';

// Deleting an account: super admin only, never the super admin.
// Deleting your own account (Settings → Delete account in Lyr Chat): anyone but the super admin.
export function selfDeleteError(role) {
  if (role === 'superadmin') return [400, "The super admin's account can't be deleted."];
  return null;
}

export function deleteUserError(actorRole, targetRole) {
  if (actorRole !== 'superadmin') return [403, 'Only the super admin can delete accounts.'];
  if (targetRole === 'superadmin') return [400, "The super admin's account can't be deleted."];
  return null;
}

// Returns [statusCode, message] when `actorRole` may not give `target` the role `newRole`, else null.
// Admins can see every account; only the super admin grants or removes admin.
export function roleChangeError(actorRole, targetRole, newRole) {
  if (actorRole !== 'superadmin') return [403, 'Only the super admin can change roles.'];
  if (!ASSIGNABLE_ROLES.includes(newRole)) return [400, 'Role must be "admin" or "user".'];
  if (targetRole === 'superadmin') return [400, "The super admin's role can't be changed."];
  return null;
}

// The account shape returned to the browser. The full mobile number is only shown to its owner.
export function publicProfile(profile, superAdminEmail, { self = false } = {}) {
  const phone = profile.phoneVerified ? profile.phone ?? null : null;
  return {
    userId: profile.userId,
    email: profile.email ?? null,
    name: profile.name ?? null,
    picture: profile.picture ?? null,
    avatar: avatarFor(profile),
    avatarSource: avatarSourceFor(profile),
    provider: normalizeProvider(profile.provider),
    role: roleFor(profile, superAdminEmail),
    plan: planFor(profile),
    planUntil: planFor(profile) !== DEFAULT_PLAN && ['lyrpay', 'grant'].includes(profile.planSource) ? profile.planPaidThrough || null : null,
    planGranted: profile.planSource === 'grant' && planFor(profile) !== DEFAULT_PLAN,
    disabled: profile.disabled === true && roleFor(profile, superAdminEmail) !== 'superadmin',
    createdAt: profile.createdAt ?? null,
    lastLoginAt: profile.lastLoginAt ?? null,
    phoneVerified: Boolean(phone),
    ...(self ? { phone, phonePending: profile.phonePending?.phone ?? null } : { phone: maskPhone(phone) }),
    emailUpdates: profile.emailUpdates !== false,
  };
}
