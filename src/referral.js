// Lyr affiliate links: ?ref=CODE on any page is remembered in this browser for 30 days, and claimed for the
// account right after sign-in (POST /affiliate/claim on the account API). lyrsoft.com does the same with its
// own copy, so a link to either site works.
const KEY = 'lyr.ref';
const DAYS = 30;

export function rememberReferral(search = location.search) {
  try {
    const code = new URLSearchParams(search).get('ref');
    if (code && /^[A-Za-z0-9-]{4,20}$/.test(code)) localStorage.setItem(KEY, JSON.stringify({ code: code.toUpperCase(), at: Date.now() }));
  } catch {
    // private mode: the link just won't count
  }
}

export function pendingReferral() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (saved?.code && Date.now() - saved.at < DAYS * 86_400_000) return saved.code;
    localStorage.removeItem(KEY);
  } catch {
    // ignore
  }
  return null;
}

// Claims a remembered code once. authFetch is src/auth.js's (it adds the access token).
// Resolves to the API's answer, or null when there was nothing to claim.
export async function claimReferral(authFetch, site = 'lyrcloud') {
  const code = pendingReferral();
  if (!code) return null;
  try {
    const res = await authFetch('/affiliate/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, site }) });
    // Claimed, refused for good (old account, own code, already referred) or unknown: forget it either way.
    if (res.status < 500) localStorage.removeItem(KEY);
    return res.ok ? res.json() : null;
  } catch {
    return null;
  }
}

rememberReferral();
