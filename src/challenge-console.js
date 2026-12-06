// Lyrcloud Challenge in the dashboard: #/challenge. Bot-check sites (sitekey + secret), this month's verifications
// against the plan, the snippet to paste into a form, and editing, secret rotation and deleting.
// Talks to the functions API's /challenge routes (api/functions/challenge-service.mjs).

const SCRIPT = 'https://www.lyrcloud.com/challenge.js';
const LEVELS = { low: 'Low: fastest for visitors', normal: 'Normal (recommended)', high: 'High: slower, harder for bots' };

export function createChallengeConsole(deps) {
  const { api, base, esc, pageHead, render, toast, confirmed, formatDate, route } = deps;
  const c = { data: null, error: '', loading: false, busy: false, creating: false, editing: null, fresh: null, open: null };
  const call = (path, options = {}) => api(path, options, base);
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

  async function load() {
    c.loading = true;
    try {
      c.data = await call('/challenge');
      c.error = '';
    } catch (error) {
      c.error = error.message;
    }
    c.loading = false;
    if (route().view === 'challenge') render();
  }

  const meter = (label, used, total, text) => {
    const pct = total ? Math.min(100, (used / total) * 100) : 0;
    return `<div class="stat db-meter"><span>${label}</span><strong>${text}</strong>
      <div class="db-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(0)}" aria-label="${esc(label)}"><i style="width:${pct.toFixed(1)}%" class="${pct >= 100 ? 'over' : pct >= 80 ? 'warn' : ''}"></i></div></div>`;
  };

  const snippet = (sitekey) => `<script src="${SCRIPT}" async defer></script>
<form method="post" action="/signup">
  <!-- your fields -->
  <div class="lyr-challenge" data-sitekey="${sitekey}"></div>
  <button type="submit">Sign up</button>
</form>`;

  const serverCode = (endpoint) => `// In a Lyrcloud function (lyrcloud.json: "challenge": "CHALLENGE"):
const form = await request.formData();
const check = await env.CHALLENGE.verify(form.get('lyr-challenge-response'));
if (!check.success) return new Response('Please try again', { status: 400 });

// From any other server, with the site's secret:
const res = await fetch('${endpoint || 'https://d2h5lrq5vx7ndf.cloudfront.net'}/v1/verify', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ secret: process.env.CHALLENGE_SECRET, response: token }),
});
const { success } = await res.json();`;

  const copyButton = (text, label = 'Copy') => `<button class="btn small" type="button" data-action="ch-copy" data-text="${esc(text)}">${label}</button>`;
  const levelSelect = (current) => `<select name="difficulty">${Object.entries(LEVELS).map(([k, v]) => `<option value="${k}"${current === k ? ' selected' : ''}>${v}</option>`).join('')}</select>`;

  function freshSecret() {
    const f = c.fresh;
    if (!f) return '';
    return `<section class="panel ch-secret" role="status">
      <h2>${f.rotated ? 'New secret' : 'Your site is ready'}</h2>
      <p>Copy the secret now: it is shown only once. Keep it on your server and never in a page.${f.rotated ? ' The old secret no longer works.' : ''}</p>
      <div class="ch-key"><code>${esc(f.secret)}</code>${copyButton(f.secret, 'Copy secret')}</div>
      ${f.rotated ? '' : `<p class="muted small">Sitekey (public, goes in the page): <code>${esc(f.sitekey)}</code>. A new site answers puzzles within a couple of minutes.</p>`}
      <button class="btn small" data-action="ch-dismiss">I saved it</button>
    </section>`;
  }

  function siteCard(s) {
    const editing = c.editing === s.sitekey;
    const open = c.open === s.sitekey;
    const hosts = s.hosts.length ? s.hosts.map((h) => `<span class="pill">${esc(h)}</span>`).join(' ') : '<span class="muted small">Any host</span>';
    const edit = editing
      ? `<form data-form="ch-update" data-sitekey="${esc(s.sitekey)}" class="ch-form">
          <div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">
            <label class="field">Name<input name="name" value="${esc(s.name)}" maxlength="60" required /></label>
            <label class="field">Difficulty${levelSelect(s.difficulty)}</label>
            <label class="field" style="flex:1;min-width:220px">Hosts (comma separated, empty for any)<input name="hosts" value="${esc(s.hosts.join(', '))}" placeholder="shop.example.com, localhost" /></label>
          </div>
          <div class="row" style="gap:8px"><button class="btn primary small" type="submit"${c.busy ? ' disabled' : ''}>Save</button><button class="btn small" type="button" data-action="ch-edit" data-sitekey="">Cancel</button></div>
        </form>`
      : '';
    return `<article class="ch-site">
      <div class="ch-site-head">
        <div>
          <h3>${esc(s.name)}</h3>
          <div class="ch-key"><code>${esc(s.sitekey)}</code>${copyButton(s.sitekey)}</div>
        </div>
        <div class="row" style="gap:6px;flex-wrap:wrap">
          <button class="btn small" data-action="ch-snippet" data-sitekey="${esc(s.sitekey)}" aria-expanded="${open}">${open ? 'Hide snippet' : 'Get snippet'}</button>
          <button class="btn small" data-action="ch-edit" data-sitekey="${esc(s.sitekey)}">Edit</button>
          <button class="btn small" data-action="ch-rotate" data-sitekey="${esc(s.sitekey)}">Rotate secret</button>
          <button class="btn small danger" data-action="ch-delete" data-sitekey="${esc(s.sitekey)}">Delete</button>
        </div>
      </div>
      <p class="muted small ch-meta"><span class="ch-level ch-${esc(s.difficulty)}">${esc(s.difficulty)}</span> ${hosts} · made ${esc(formatDate(s.createdAt))}</p>
      ${edit}
      ${open ? `<div class="ch-snippet"><div class="row" style="justify-content:space-between;align-items:center"><strong>Paste into your form</strong>${copyButton(snippet(s.sitekey))}</div><pre class="fx-logs"><code>${esc(snippet(s.sitekey))}</code></pre></div>` : ''}
    </article>`;
  }

  function createForm(limitReached) {
    if (!c.creating) return `<button class="btn primary" data-action="ch-new"${limitReached ? ' disabled title="Your plan’s site limit is reached"' : ''}>New site</button>`;
    return `<form data-form="ch-create" class="ch-form" autocomplete="off">
      <div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">
        <label class="field">Name<input name="name" placeholder="My shop" maxlength="60" required /></label>
        <label class="field">Difficulty${levelSelect('normal')}</label>
        <label class="field" style="flex:1;min-width:220px">Hosts (comma separated, empty for any)<input name="hosts" placeholder="shop.example.com, localhost" /></label>
      </div>
      <div class="row" style="gap:8px"><button class="btn primary" type="submit"${c.busy ? ' disabled' : ''}>${c.busy ? 'Making…' : 'Make site'}</button><button class="btn" type="button" data-action="ch-cancel">Cancel</button></div>
      <p class="muted small">Hosts limit which websites may show the widget; subdomains are included. Leave it empty while you test.</p>
    </form>`;
  }

  function view() {
    const head = pageHead('Bot challenge', 'A privacy-first “I’m human” check for your forms. No picture puzzles, no cookies, no tracking.', '<a class="btn" href="/developers/#challenge" target="_blank" rel="noopener">Docs</a>');
    if (c.error) return `${head}<section class="panel"><p class="form-error">${esc(c.error)}</p><button class="btn" data-action="ch-refresh">Try again</button></section>`;
    if (!c.data) return `${head}<section class="panel"><p class="muted">Loading…</p></section>`;
    const { sites, usage, endpoint } = c.data;
    const l = usage.limits;
    const limitReached = sites.length >= l.sites;
    return `${head}
      <div class="stat-grid">
        ${meter(`Verifications (${esc(usage.month)})`, usage.verifications, l.verifications, `${compact.format(usage.verifications)} <small>of ${compact.format(l.verifications)}</small>`)}
        <div class="stat"><span>Failed checks</span><strong>${compact.format(usage.failed)}</strong></div>
        ${meter('Sites', sites.length, l.sites, `${sites.length} <small>of ${l.sites}</small>`)}
      </div>
      ${freshSecret()}
      <section class="panel">
        <div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><h2 style="margin:0">Sites</h2>${c.creating ? '' : createForm(limitReached)}</div>
        ${c.creating ? createForm(limitReached) : ''}
        ${sites.length ? `<div class="ch-sites">${sites.map(siteCard).join('')}</div>` : `<div class="ch-empty"><p><strong>No sites yet.</strong> Make one to get a sitekey for the page and a secret for your server.</p></div>`}
      </section>
      <section class="panel">
        <h2>How it works</h2>
        <ol class="ch-steps">
          <li><strong>The widget</strong> asks the edge for a signed puzzle and the visitor’s browser solves it in the background (about a second on a phone). Automated browsers get harder puzzles.</li>
          <li><strong>The form</strong> posts the answer as <code>lyr-challenge-response</code>.</li>
          <li><strong>Your server</strong> checks it once, within 10 minutes, before trusting the form.</li>
        </ol>
        <pre class="fx-logs"><code>${esc(serverCode(endpoint))}</code></pre>
        <p class="muted small">Your plan includes ${l.sites} sites and ${compact.format(l.verifications)} verifications a month. Past that, $0.05 per 1,000 from credit.${usage.chargedCents ? ` $${(usage.chargedCents / 100).toFixed(2)} from credit this month.` : ''}</p>
      </section>`;
  }

  const hostsOf = (value) => String(value || '').split(',').map((h) => h.trim()).filter(Boolean);
  async function run(work) {
    c.busy = true;
    render();
    try {
      await work();
    } catch (error) {
      toast(error.message);
    }
    c.busy = false;
    await load();
  }

  const formActions = {
    'ch-create': (form, data) => run(async () => {
      const out = await call('/challenge/sites', { method: 'POST', body: JSON.stringify({ name: String(data.get('name') || '').trim(), difficulty: data.get('difficulty'), hosts: hostsOf(data.get('hosts')) }) });
      c.fresh = { secret: out.secret, sitekey: out.site.sitekey };
      c.creating = false;
      c.open = out.site.sitekey;
    }),
    'ch-update': (form, data) => run(async () => {
      const sitekey = form.dataset.sitekey;
      await call(`/challenge/sites/${encodeURIComponent(sitekey)}`, { method: 'POST', body: JSON.stringify({ name: String(data.get('name') || '').trim(), difficulty: data.get('difficulty'), hosts: hostsOf(data.get('hosts')) }) });
      c.editing = null;
      toast('Saved. Puzzles follow the change within a couple of minutes.');
    }),
  };

  const clickActions = {
    'ch-refresh': () => {
      c.data = null;
      c.error = '';
      render();
      load();
    },
    'ch-new': () => {
      c.creating = true;
      render();
    },
    'ch-cancel': () => {
      c.creating = false;
      render();
    },
    'ch-dismiss': () => {
      c.fresh = null;
      render();
    },
    'ch-edit': (t) => {
      c.editing = t.dataset.sitekey || null;
      render();
    },
    'ch-snippet': (t) => {
      c.open = c.open === t.dataset.sitekey ? null : t.dataset.sitekey;
      render();
    },
    'ch-copy': async (t) => {
      try {
        await navigator.clipboard.writeText(t.dataset.text);
        toast('Copied to clipboard');
      } catch {
        toast('Couldn’t copy. Select the text and copy it instead.');
      }
    },
    'ch-rotate': (t) => {
      if (!confirmed(t, 'Rotate? The old secret stops working at once.')) return;
      const sitekey = t.dataset.sitekey;
      run(async () => {
        const out = await call(`/challenge/sites/${encodeURIComponent(sitekey)}/rotate-secret`, { method: 'POST' });
        c.fresh = { secret: out.secret, sitekey, rotated: true };
      });
    },
    'ch-delete': (t) => {
      if (!confirmed(t, `Delete ${t.dataset.sitekey}? Forms using it stop passing.`)) return;
      const sitekey = t.dataset.sitekey;
      run(async () => {
        await call(`/challenge/sites/${encodeURIComponent(sitekey)}`, { method: 'DELETE' });
        toast('Deleted.');
      });
    },
  };

  function afterRender(r) {
    if (r.view === 'challenge' && !c.data && !c.loading && !c.error) load();
  }

  return { view, afterRender, clickActions, formActions, state: c };
}
