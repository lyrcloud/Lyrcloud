// Lyrcloud Links in the dashboard: #/links. Short links on the shared domain or the customer's own, with a
// QR code each, clicks by day, country, device and referrer, and custom domains with the DNS records to add.
// Talks to the functions API's /links routes (api/functions/link-service.mjs).

const DOMAIN_LABEL = { certificate: 'Waiting for DNS', deploying: 'Setting up HTTPS', live: 'Live', failed: 'Failed', removing: 'Removing' };
const DEVICE_LABEL = { mobile: 'Mobile', desktop: 'Desktop', tablet: 'Tablet', bot: 'Bots', other: 'Other' };

export function createLinksConsole(deps) {
  const { api, base, esc, pageHead, render, toast, confirmed, formatDate, route } = deps;
  const s = { data: null, error: '', loading: false, busy: false, open: null, detail: {}, days: 30, editing: null, qr: {}, domainForm: false, filter: '', made: null };
  const call = (path, options = {}) => api(path, options, base);
  const here = () => route().view === 'links';

  async function load() {
    s.loading = true;
    try {
      s.data = await call('/links');
      s.error = '';
    } catch (error) {
      s.error = error.message;
    }
    s.loading = false;
    if (here()) render();
  }
  async function loadDetail(id) {
    try {
      s.detail[id] = await call(`/links/${encodeURIComponent(id)}?days=${s.days}`);
    } catch (error) {
      toast(error.message);
    }
    if (here()) render();
  }
  async function makeQr(url) {
    if (s.qr[url]) return;
    const { default: qrcode } = await import('./vendor/qrcode.mjs');
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    s.qr[url] = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    if (here()) render();
  }

  const short = (url) => url.replace(/^https?:\/\//, '');
  const n = (v) => Number(v || 0).toLocaleString();

  // Clicks per day: one series, thin rounded bars, a hover title on each.
  function dayChart(byDay) {
    const max = Math.max(1, ...byDay.map((d) => d.clicks));
    return `<div class="lk-chart" role="img" aria-label="Clicks per day">${byDay.map((d) => `<i style="--h:${d.clicks ? Math.max(4, (d.clicks / max) * 100) : 0}%" title="${esc(d.day)} · ${n(d.clicks)} clicks"></i>`).join('')}</div>
      <div class="lk-axis muted small"><span>${esc(byDay[0]?.day || '')}</span><span>Max ${n(max === 1 && !byDay.some((d) => d.clicks) ? 0 : max)} a day</span><span>Today</span></div>`;
  }
  function topList(title, items, nameOf = (x) => x) {
    if (!items.length) return `<div class="lk-top"><h4>${title}</h4><p class="muted small">No clicks yet.</p></div>`;
    const max = items[0].clicks;
    return `<div class="lk-top"><h4>${title}</h4><ul>${items.slice(0, 6).map((i) => `<li><span class="lk-top-name">${esc(nameOf(i.name))}</span><span class="lk-top-bar"><i style="width:${Math.max(2, (i.clicks / max) * 100)}%"></i></span><b>${n(i.clicks)}</b></li>`).join('')}</ul></div>`;
  }

  function detailView(l) {
    const d = s.detail[l.id];
    if (!d) return '<div class="lk-detail"><p class="muted small">Loading clicks…</p></div>';
    const st = d.stats;
    const ranges = [7, 30, 90].map((r) => `<button class="btn small${s.days === r ? ' primary' : ''}" data-action="lk-days" data-days="${r}" data-id="${esc(l.id)}">${r} days</button>`).join('');
    return `<div class="lk-detail">
      <div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <div class="lk-facts"><span><b>${n(st.clicks)}</b> clicks in ${s.days} days</span><span><b>${n(d.link.clicks)}</b> in all</span></div>
        <div class="row" style="gap:4px">${ranges}</div>
      </div>
      ${dayChart(st.byDay)}
      <div class="lk-tops">
        ${topList('Countries', st.countries)}
        ${topList('Devices', st.devices, (x) => DEVICE_LABEL[x] || x)}
        ${topList('Referrers', st.referrers, (x) => (x === 'direct' ? 'Direct / apps' : x))}
      </div>
      <p class="muted small">Clicks are counted from the CDN’s logs every 15 minutes. No cookies, no tracking scripts.</p>
    </div>`;
  }

  function linkRow(l) {
    if (s.editing === l.id) {
      return `<article class="lk-item"><form data-form="lk-update" data-id="${esc(l.id)}" class="lk-form">
        <div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">
          <label class="field" style="flex:2;min-width:240px">Goes to<input name="target" type="url" required value="${esc(l.target)}" /></label>
          <label class="field" style="flex:1;min-width:160px">Title<input name="title" maxlength="100" value="${esc(l.title || '')}" /></label>
        </div>
        <div class="row" style="gap:8px"><button class="btn primary small" type="submit"${s.busy ? ' disabled' : ''}>Save</button><button class="btn small" type="button" data-action="lk-edit" data-id="">Cancel</button></div>
        <p class="muted small">The short link stays the same; visitors go to the new address within a minute.</p>
      </form></article>`;
    }
    const qr = s.qr[l.url];
    return `<article class="lk-item${s.made === l.id ? ' lk-new' : ''}">
      <div class="lk-head">
        <button class="lk-name" data-action="lk-open" data-id="${esc(l.id)}" aria-expanded="${s.open === l.id}">
          <b>${esc(short(l.url))}</b>
          <small>${l.title ? `${esc(l.title)} · ` : ''}→ ${esc(l.target)}</small>
        </button>
        <div class="lk-num"><b>${n(l.clicks)}</b><small>clicks</small></div>
        <div class="lk-actions">
          <button class="btn small primary" data-action="lk-copy" data-text="${esc(l.url)}">Copy</button>
          <button class="btn small" data-action="lk-qr" data-url="${esc(l.url)}" aria-expanded="${Boolean(qr)}">QR</button>
          <button class="btn small" data-action="lk-edit" data-id="${esc(l.id)}">Edit</button>
          <button class="btn small danger" data-action="lk-delete" data-id="${esc(l.id)}">Delete</button>
        </div>
      </div>
      ${qr && s.qrOpen === l.url ? `<div class="lk-qr"><div class="lk-qr-img">${qr}</div><div><p class="small">Scan to open <b>${esc(short(l.url))}</b>. Print it on posters, menus and packaging; you can change where it goes later.</p><button class="btn small" data-action="lk-qr-download" data-url="${esc(l.url)}" data-slug="${esc(l.slug)}">Download SVG</button></div></div>` : ''}
      ${s.open === l.id ? detailView(l) : ''}
    </article>`;
  }

  function domainsView(domains, limits) {
    const list = domains.map((d) => `<li class="lk-domain">
      <div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <div><b>${esc(d.domain)}</b> <span class="lk-status lk-${esc(d.status)}">${esc(DOMAIN_LABEL[d.status] || d.status)}</span>${d.message ? ` <span class="muted small">${esc(d.message)}</span>` : ''}</div>
        <div class="row" style="gap:6px">
          ${d.status !== 'live' && d.status !== 'removing' ? `<button class="btn small" data-action="lk-domain-check" data-domain="${esc(d.domain)}">Check now</button>` : ''}
          ${d.status === 'live' ? `<button class="btn small" data-action="lk-domain-root" data-domain="${esc(d.domain)}">Home page redirect</button>` : ''}
          ${d.status !== 'removing' ? `<button class="btn small danger" data-action="lk-domain-delete" data-domain="${esc(d.domain)}">Remove</button>` : ''}
        </div>
      </div>
      ${d.records.length && d.status !== 'live' && d.status !== 'removing' ? `<p class="muted small">Add these records where ${esc(d.domain)}’s DNS is hosted. HTTPS is set up for you once they resolve, usually within minutes.</p>
        <table class="lk-records"><thead><tr><th>Type</th><th>Name</th><th>Value</th><th></th></tr></thead><tbody>${d.records.map((r) => `<tr><td>${esc(r.type)}</td><td><code>${esc(r.name)}</code></td><td><code>${esc(r.value)}</code></td><td><button class="btn small" data-action="lk-copy" data-text="${esc(r.value)}" title="${esc(r.purpose)}">Copy</button></td></tr>`).join('')}</tbody></table>` : ''}
    </li>`).join('');
    const form = s.domainForm
      ? `<form data-form="lk-domain" class="lk-form"><div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">
          <label class="field" style="flex:1;min-width:220px">Domain or subdomain<input name="domain" required placeholder="go.yourbrand.com" pattern="[A-Za-z0-9.-]+\\.[A-Za-z]{2,}" /></label>
          <button class="btn primary" type="submit"${s.busy ? ' disabled' : ''}>Add domain</button><button class="btn" type="button" data-action="lk-domain-cancel">Cancel</button>
        </div><p class="muted small">Use a subdomain you don’t use for anything else, such as go.yourbrand.com or links.yourbrand.com.</p></form>`
      : `<button class="btn" data-action="lk-domain-new"${domains.length >= limits.domains ? ' disabled title="Your plan’s domain limit is reached"' : ''}>Add your domain</button>`;
    return `<section class="panel">
      <div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><h2 style="margin:0">Your domains</h2><span class="muted small">${domains.length} of ${limits.domains}</span></div>
      <p class="muted small">Brand your links: go.yourbrand.com/spring instead of the shared domain. HTTPS certificates are included and renew themselves.</p>
      ${domains.length ? `<ul class="lk-domains">${list}</ul>` : ''}
      ${form}
    </section>`;
  }

  function createForm(domains, sharedDomain, full) {
    const live = domains.filter((d) => d.status === 'live');
    return `<form data-form="lk-create" class="lk-create" autocomplete="off">
      <label class="field lk-target">Long URL<input name="target" type="url" required placeholder="https://yourstore.com/collections/spring-sale?utm_source=instagram" /></label>
      <div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">
        <label class="field">Domain<select name="domain"><option value="">${esc(sharedDomain)}</option>${live.map((d) => `<option>${esc(d.domain)}</option>`).join('')}</select></label>
        <label class="field">Back-half (optional)<input name="slug" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9_-]*" placeholder="spring" /></label>
        <label class="field" style="flex:1;min-width:160px">Title (optional)<input name="title" maxlength="100" placeholder="Spring sale, Instagram" /></label>
        <button class="btn primary" type="submit"${s.busy || full ? ' disabled' : ''}>${s.busy ? 'Shortening…' : 'Shorten'}</button>
      </div>
    </form>`;
  }

  function view() {
    const head = pageHead('Links', 'Short links and redirects on our domain or yours, with QR codes and privacy-friendly click stats.', '<a class="btn" href="/developers/#links" target="_blank" rel="noopener">Docs</a>');
    if (s.error) return `${head}<section class="panel"><p class="form-error">${esc(s.error)}</p><button class="btn" data-action="lk-refresh">Try again</button></section>`;
    if (!s.data) return `${head}<section class="panel"><p class="muted">Loading…</p></section>`;
    const { links, domains, usage, sharedDomain, plan } = s.data;
    const { limits } = usage;
    const total = links.reduce((sum, l) => sum + (l.clicks || 0), 0);
    const q = s.filter.toLowerCase();
    const shown = q ? links.filter((l) => `${l.url} ${l.target} ${l.title || ''}`.toLowerCase().includes(q)) : links;
    const over = usage.clicks > limits.clicks;
    return `${head}
      <div class="stat-grid">
        <div class="stat"><span>Links</span><strong>${n(links.length)} <small>of ${n(limits.links)}</small></strong></div>
        <div class="stat"><span>Clicks this month</span><strong>${n(usage.clicks)} <small>of ${n(limits.clicks)}</small></strong></div>
        <div class="stat"><span>Clicks in all</span><strong>${n(total)}</strong></div>
        <div class="stat"><span>Domains</span><strong>${domains.filter((d) => d.status === 'live').length + 1} <small>live</small></strong></div>
      </div>
      ${over ? `<p class="lk-note small">You’re past your plan’s clicks this month. Links keep working; extra clicks are $1 per million from your credit${usage.chargedCents ? ` ($${(usage.chargedCents / 100).toFixed(2)} so far)` : ''}.</p>` : ''}
      <section class="panel">
        <h2>Shorten a link</h2>
        ${createForm(domains, sharedDomain, links.length >= limits.links)}
      </section>
      <section class="panel">
        <div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><h2 style="margin:0">Your links</h2>
          ${links.length > 5 ? `<input class="lk-filter" type="search" placeholder="Filter links" value="${esc(s.filter)}" data-input="lk-filter" aria-label="Filter links" />` : ''}</div>
        ${shown.length ? `<div class="lk-list">${shown.map(linkRow).join('')}</div>` : links.length ? '<p class="muted">No links match.</p>' : '<div class="ch-empty"><p><strong>No links yet.</strong> Paste a long URL above to make your first one.</p></div>'}
        <p class="muted small">The ${esc(plan)} plan includes ${n(limits.links)} links and ${n(limits.clicks)} clicks a month.</p>
      </section>
      ${domainsView(domains, limits)}`;
  }

  async function run(work) {
    s.busy = true;
    render();
    try {
      await work();
    } catch (error) {
      toast(error.message);
    }
    s.busy = false;
    await load();
  }
  const copy = async (text, message = 'Copied to clipboard') => {
    try {
      await navigator.clipboard.writeText(text);
      toast(message);
    } catch {
      toast('Couldn’t copy.');
    }
  };

  const formActions = {
    'lk-create': (form, data) => run(async () => {
      const body = { target: String(data.get('target') || '').trim(), domain: data.get('domain') || undefined, slug: String(data.get('slug') || '').trim() || undefined, title: String(data.get('title') || '').trim() || undefined };
      const { link } = await call('/links', { method: 'POST', body: JSON.stringify(body) });
      s.made = link.id;
      form.reset();
      copy(link.url, `${short(link.url)} is ready and copied`);
    }),
    'lk-update': (form, data) => run(async () => {
      await call(`/links/${encodeURIComponent(form.dataset.id)}`, { method: 'POST', body: JSON.stringify({ target: String(data.get('target') || '').trim(), title: String(data.get('title') || '').trim() }) });
      s.editing = null;
      toast('Saved. Visitors go to the new address within a minute.');
    }),
    'lk-domain': (form, data) => run(async () => {
      await call('/links/domains', { method: 'POST', body: JSON.stringify({ domain: String(data.get('domain') || '').trim().toLowerCase() }) });
      s.domainForm = false;
      toast('Added. Now add the DNS records shown.');
    }),
  };

  const clickActions = {
    'lk-refresh': () => {
      s.data = null;
      s.error = '';
      render();
      load();
    },
    'lk-copy': (t) => copy(t.dataset.text),
    'lk-edit': (t) => ((s.editing = t.dataset.id || null), render()),
    'lk-open': (t) => {
      const id = t.dataset.id;
      s.open = s.open === id ? null : id;
      render();
      if (s.open && !s.detail[id]) loadDetail(id);
    },
    'lk-days': (t) => {
      s.days = Number(t.dataset.days);
      s.detail = {};
      render();
      loadDetail(t.dataset.id);
    },
    'lk-qr': (t) => {
      const url = t.dataset.url;
      s.qrOpen = s.qrOpen === url ? null : url;
      if (s.qrOpen) makeQr(url).catch(() => toast('Couldn’t make the QR code.'));
      render();
    },
    'lk-qr-download': (t) => {
      const svg = s.qr[t.dataset.url];
      if (!svg) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
      a.download = `${t.dataset.slug}-qr.svg`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    },
    'lk-delete': (t) => {
      if (!confirmed(t, 'Delete this link? Anyone who opens it will see “link not found”.')) return;
      run(async () => {
        await call(`/links/${encodeURIComponent(t.dataset.id)}`, { method: 'DELETE' });
        toast('Deleted.');
      });
    },
    'lk-domain-new': () => ((s.domainForm = true), render()),
    'lk-domain-cancel': () => ((s.domainForm = false), render()),
    'lk-domain-check': (t) => run(async () => {
      const { domain } = await call(`/links/domains/${encodeURIComponent(t.dataset.domain)}`);
      toast(domain.status === 'live' ? `${domain.domain} is live.` : `${domain.domain}: ${DOMAIN_LABEL[domain.status] || domain.status}`);
    }),
    'lk-domain-root': (t) => {
      const target = window.prompt(`Where should https://${t.dataset.domain}/ go? Leave empty to turn it off.`, 'https://');
      if (target === null) return;
      run(async () => {
        const result = await call(`/links/domains/${encodeURIComponent(t.dataset.domain)}/root`, { method: 'POST', body: JSON.stringify({ target: target && target !== 'https://' ? target : null }) });
        toast(result.root ? `${t.dataset.domain} now goes to ${result.root}` : 'Home page redirect turned off.');
      });
    },
    'lk-domain-delete': (t) => {
      if (!confirmed(t, `Remove ${t.dataset.domain}? Delete its links first.`)) return;
      run(async () => {
        await call(`/links/domains/${encodeURIComponent(t.dataset.domain)}`, { method: 'DELETE' });
        toast('Removing. Its certificate and CDN setup go within a few minutes.');
      });
    },
  };

  const inputActions = {
    'lk-filter': (t) => {
      s.filter = t.value;
      const pos = t.selectionStart;
      render();
      const el = document.querySelector('[data-input="lk-filter"]');
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    },
  };

  function afterRender(r) {
    if (r.view === 'links' && !s.data && !s.loading && !s.error) load();
  }

  return { view, afterRender, clickActions, formActions, inputActions, state: s };
}
