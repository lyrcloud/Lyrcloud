// Lyrcloud Uptime Monitors in the dashboard: #/monitors. Every monitor with its status, 24 hours of hourly
// uptime and response time; add/edit/pause/test/delete; history and outages per monitor; public status pages.
// Talks to the functions API's /monitors routes (api/functions/monitor-service.mjs).

const INTERVALS = [1, 2, 5, 10, 15, 30, 60];
const STATUS_EDGE = 'https://d2h5lrq5vx7ndf.cloudfront.net';

export function createMonitorsConsole(deps) {
  const { api, base, esc, pageHead, render, toast, confirmed, formatDate, route } = deps;
  const s = { data: null, incidents: null, error: '', loading: false, busy: false, adding: false, editing: null, open: null, detail: {}, range: '24h', tests: {}, pageForm: false };
  const call = (path, options = {}) => api(path, options, base);

  async function load() {
    s.loading = true;
    try {
      const [data, incidents] = await Promise.all([call('/monitors'), call('/monitors/incidents')]);
      s.data = data;
      s.incidents = incidents.incidents;
      s.error = '';
    } catch (error) {
      s.error = error.message;
    }
    s.loading = false;
    if (route().view === 'monitors') render();
  }
  async function loadDetail(id) {
    try {
      s.detail[id] = await call(`/monitors/${encodeURIComponent(id)}?range=${s.range}`);
    } catch (error) {
      toast(error.message);
    }
    if (route().view === 'monitors') render();
  }

  const dot = (status) => `<span class="mo-dot mo-${esc(status)}" aria-hidden="true"></span>`;
  const label = { up: 'Up', down: 'Down', pending: 'Checking', paused: 'Paused' };
  const pct = (v) => (v === null || v === undefined ? '—' : `${v.toFixed(v === 100 ? 0 : 2)}%`);
  const bars = (points, valueOf, titleOf) => `<div class="mo-bars" role="img" aria-label="Hourly uptime">${points.map((p) => {
    const v = valueOf(p);
    const cls = v === null ? 'none' : v >= 100 ? 'ok' : v >= 99 ? 'warn' : 'bad';
    return `<i class="${cls}" title="${esc(titleOf(p))}"></i>`;
  }).join('')}</div>`;
  const hourLabel = (h) => `${h.slice(5, 10)} ${h.slice(11, 13)}:00`;
  const sparkOf = (m) => {
    const byHour = new Map((m.spark || []).map((p) => [p.hour, p]));
    const out = [];
    for (let i = 23; i >= 0; i -= 1) {
      const hour = new Date(Date.now() - i * 3600_000).toISOString().slice(0, 13);
      out.push(byHour.get(hour) || { hour, uptime: null, ms: null });
    }
    return out;
  };

  function fields(m = {}, limits) {
    const interval = m.interval || Math.max(5, limits.minInterval);
    return `
      <div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">
        <label class="field" style="flex:2;min-width:240px">URL<input name="url" type="url" required value="${esc(m.url || '')}" placeholder="https://example.com/health" /></label>
        <label class="field" style="flex:1;min-width:160px">Name<input name="name" maxlength="60" value="${esc(m.name || '')}" placeholder="Website" /></label>
        <label class="field">Every<select name="interval">${INTERVALS.map((n) => `<option value="${n}"${n === interval ? ' selected' : ''}${n < limits.minInterval ? ' disabled' : ''}>${n} min${n < limits.minInterval ? ' (Scale)' : ''}</option>`).join('')}</select></label>
      </div>
      <details class="mo-more"${m.keyword || m.webhook || (m.emails || []).length || (m.expect && m.expect !== '200-299') ? ' open' : ''}>
        <summary>Checks and alerts</summary>
        <div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">
          <label class="field">Expect status<input name="expect" value="${esc(m.expect || '200-299')}" size="10" /></label>
          <label class="field">Method<select name="method">${['GET', 'HEAD'].map((x) => `<option${(m.method || 'GET') === x ? ' selected' : ''}>${x}</option>`).join('')}</select></label>
          <label class="field">Timeout (s)<input name="timeout" type="number" min="1" max="15" value="${esc(m.timeout || 10)}" /></label>
          <label class="field" style="flex:1;min-width:160px">Keyword<input name="keyword" maxlength="100" value="${esc(m.keyword || '')}" placeholder="Add to cart" /></label>
          <label class="field">Keyword must<select name="keywordMode"><option value="contains"${m.keywordMode !== 'absent' ? ' selected' : ''}>appear</option><option value="absent"${m.keywordMode === 'absent' ? ' selected' : ''}>not appear</option></select></label>
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">
          <label class="field" style="flex:1;min-width:220px">Alert emails (empty: your account email)<input name="emails" value="${esc((m.emails || []).join(', '))}" placeholder="ops@example.com, me@example.com" /></label>
          <label class="field" style="flex:1;min-width:220px">Webhook (Slack, Discord or your own)<input name="webhook" type="url" value="${esc(m.webhook || '')}" placeholder="https://hooks.slack.com/services/…" /></label>
        </div>
      </details>`;
  }
  const bodyOf = (data) => ({
    url: String(data.get('url') || '').trim(), name: String(data.get('name') || '').trim() || undefined, interval: Number(data.get('interval')),
    expect: String(data.get('expect') || '200-299').trim(), method: data.get('method'), timeout: Number(data.get('timeout')) || 10,
    keyword: String(data.get('keyword') || '') || null, keywordMode: data.get('keywordMode'),
    emails: String(data.get('emails') || '').split(',').map((e) => e.trim()).filter(Boolean), webhook: String(data.get('webhook') || '').trim() || null,
  });

  // Fixed slots for a range: 24 hours, or 7, 30 or 90 days, so a new monitor's bars don't stretch.
  function slotsOf(hist, range) {
    const hourly = range === '24h';
    const count = hourly ? 24 : { '7d': 7, '30d': 30, '90d': 90 }[range];
    const step = hourly ? 3600_000 : 86400_000;
    const keyOf = (t) => new Date(t).toISOString().slice(0, hourly ? 13 : 10);
    const slots = new Map();
    for (let i = count - 1; i >= 0; i -= 1) {
      const key = keyOf(Date.now() - i * step);
      slots.set(key, { label: hourly ? hourLabel(key) : key, checks: 0, ups: 0, ms: 0 });
    }
    for (const h of hist) {
      const slot = slots.get(h.hour.slice(0, hourly ? 13 : 10));
      if (!slot) continue;
      slot.checks += h.checks || 0;
      slot.ups += h.ups || 0;
      slot.ms += (h.avgMs || 0) * (h.checks || 0);
    }
    return [...slots.values()];
  }

  function detailView(m) {
    const d = s.detail[m.id];
    if (!d) return '<div class="mo-detail"><p class="muted small">Loading history…</p></div>';
    const ranges = ['24h', '7d', '30d', '90d'].map((r) => `<button class="btn small${s.range === r ? ' primary' : ''}" data-action="mo-range" data-range="${r}" data-id="${esc(m.id)}">${r}</button>`).join('');
    const hist = d.history;
    const slots = slotsOf(hist, s.range);
    const avg = hist.filter((h) => h.avgMs !== null);
    const avgMs = avg.length ? Math.round(avg.reduce((n, h) => n + h.avgMs, 0) / avg.length) : null;
    return `<div class="mo-detail">
      <div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <div class="mo-facts"><span><b>${pct(d.uptime)}</b> uptime</span><span><b>${avgMs ?? '—'}</b> ms average</span><span><b>${d.incidents.length}</b> ${d.incidents.length === 1 ? 'outage' : 'outages'}</span></div>
        <div class="row" style="gap:4px">${ranges}</div>
      </div>
      ${hist.length ? `${bars(slots, (p) => (p.checks ? (p.ups / p.checks) * 100 : null), (p) => `${p.label} · ${p.checks ? `${p.ups}/${p.checks} up · ${Math.round(p.ms / p.checks)} ms` : 'no checks'}`)}<div class="mo-axis muted small"><span>${s.range === '24h' ? '24 hours ago' : `${slots.length} days ago`}</span><span>Now</span></div>` : '<p class="muted small">No checks in this range yet.</p>'}
      ${d.last ? `<p class="muted small">Last check ${esc(formatDate(d.last.at))}: ${d.last.ok ? `HTTP ${d.last.status} in ${d.last.ms} ms` : esc(d.last.error || 'failed')}</p>` : ''}
      ${d.incidents.length ? `<ul class="mo-incidents">${d.incidents.map((i) => `<li>${dot(i.end ? 'up' : 'down')} ${esc(formatDate(i.start))} → ${i.end ? esc(formatDate(i.end)) : '<b>ongoing</b>'} <span class="muted">${esc(i.error || '')}</span></li>`).join('')}</ul>` : ''}
    </div>`;
  }

  function monitorRow(m, limits) {
    const test = s.tests[m.id];
    if (s.editing === m.id) {
      return `<article class="mo-item"><form data-form="mo-update" data-id="${esc(m.id)}" class="mo-form">${fields(m, limits)}
        <div class="row" style="gap:8px"><button class="btn primary small" type="submit"${s.busy ? ' disabled' : ''}>Save</button><button class="btn small" type="button" data-action="mo-edit" data-id="">Cancel</button></div></form></article>`;
    }
    const spark = sparkOf(m);
    return `<article class="mo-item mo-is-${esc(m.status)}">
      <div class="mo-head">
        <button class="mo-name" data-action="mo-open" data-id="${esc(m.id)}" aria-expanded="${s.open === m.id}">
          ${dot(m.status)}<span><b>${esc(m.name)}</b><small>${esc(m.url)}</small></span>
        </button>
        <div class="mo-spark">${bars(spark, (p) => p.uptime, (p) => `${hourLabel(p.hour)} · ${p.uptime === null ? 'no checks' : `${p.uptime}% up · ${p.ms} ms`}`)}</div>
        <div class="mo-num"><b>${pct(m.uptime24h)}</b><small>24 h</small></div>
        <div class="mo-num"><b>${m.last?.ms ?? '—'}</b><small>ms</small></div>
        <div class="mo-actions">
          <button class="btn small" data-action="mo-test" data-id="${esc(m.id)}">Test</button>
          <button class="btn small" data-action="mo-pause" data-id="${esc(m.id)}" data-paused="${m.paused ? '1' : ''}">${m.paused ? 'Resume' : 'Pause'}</button>
          <button class="btn small" data-action="mo-edit" data-id="${esc(m.id)}">Edit</button>
          <button class="btn small danger" data-action="mo-delete" data-id="${esc(m.id)}">Delete</button>
        </div>
      </div>
      <p class="mo-sub muted small"><span class="mo-badge mo-${esc(m.status)}">${label[m.status] || m.status}</span> every ${m.interval} min · ${esc(m.method)} · expect ${esc(m.expect)}${m.keyword ? ` · ${m.keywordMode === 'absent' ? 'without' : 'with'} “${esc(m.keyword)}”` : ''}${m.status === 'down' && m.lastError ? ` · <span class="mo-err">${esc(m.lastError)}</span> since ${esc(formatDate(m.since))}` : ''}${test ? ` · Test: ${test.ok ? `<b class="mo-okt">up, HTTP ${test.status} in ${test.ms} ms</b>` : `<b class="mo-err">${esc(test.error)}</b>`}` : ''}</p>
      ${s.open === m.id ? detailView(m) : ''}
    </article>`;
  }

  function pagesView(monitors, pages, limits) {
    const list = pages.map((p) => `<li class="mo-page">
        <div><b>${esc(p.title)}</b> <a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.url.replace('https://', ''))}</a><small class="muted"> · ${p.monitors.length} monitors</small></div>
        <div class="row" style="gap:6px"><button class="btn small" data-action="mo-copy" data-text="${esc(`[![status](${STATUS_EDGE}/status/${p.slug}/badge.svg)](${p.url})`)}">Copy badge</button><button class="btn small danger" data-action="mo-page-delete" data-slug="${esc(p.slug)}">Delete</button></div>
      </li>`).join('');
    const form = s.pageForm
      ? `<form data-form="mo-page" class="mo-form">
          <div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">
            <label class="field">Address<span class="mo-slug">lyrcloud.com/status/?p=<input name="slug" required pattern="[a-z0-9][a-z0-9-]{1,38}[a-z0-9]" placeholder="acme" /></span></label>
            <label class="field" style="flex:1;min-width:200px">Title<input name="title" maxlength="80" placeholder="Acme status" /></label>
          </div>
          <fieldset class="mo-pick"><legend>Show these monitors (their URLs stay private)</legend>${monitors.map((m) => `<label class="check"><input type="checkbox" name="monitors" value="${esc(m.id)}" checked /> ${esc(m.name)}</label>`).join('') || '<span class="muted small">Add a monitor first.</span>'}</fieldset>
          <div class="row" style="gap:8px"><button class="btn primary" type="submit"${s.busy ? ' disabled' : ''}>Publish page</button><button class="btn" type="button" data-action="mo-page-cancel">Cancel</button></div>
        </form>`
      : `<button class="btn" data-action="mo-page-new"${pages.length >= limits.pages ? ' disabled title="Your plan’s status page limit is reached"' : ''}>New status page</button>`;
    return `<section class="panel">
      <div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><h2 style="margin:0">Status pages</h2><span class="muted small">${pages.length} of ${limits.pages}</span></div>
      <p class="muted small">A public page your customers can check during an outage, with 30 days of uptime and recent incidents.</p>
      ${pages.length ? `<ul class="mo-pages">${list}</ul>` : ''}
      ${form}
    </section>`;
  }

  function view() {
    const head = pageHead('Uptime monitors', 'Know when your site or API goes down before your customers do: checks every minute, email and webhook alerts, and public status pages.', '<a class="btn" href="/developers/#monitors" target="_blank" rel="noopener">Docs</a>');
    if (s.error) return `${head}<section class="panel"><p class="form-error">${esc(s.error)}</p><button class="btn" data-action="mo-refresh">Try again</button></section>`;
    if (!s.data) return `${head}<section class="panel"><p class="muted">Loading…</p></section>`;
    const { monitors, pages, limits } = s.data;
    const counts = { up: 0, down: 0 };
    for (const m of monitors) if (counts[m.status] !== undefined) counts[m.status] += 1;
    const ups = monitors.map((m) => m.uptime24h).filter((v) => v !== null);
    const avg = ups.length ? ups.reduce((a, b) => a + b, 0) / ups.length : null;
    const banner = counts.down ? `<div class="mo-alert" role="alert">${dot('down')}<span><b>${counts.down} ${counts.down === 1 ? 'monitor is' : 'monitors are'} down.</b> Alerts have been sent.</span></div>` : '';
    return `${head}
      ${banner}
      <div class="stat-grid">
        <div class="stat"><span>Monitors</span><strong>${monitors.length} <small>of ${limits.monitors}</small></strong></div>
        <div class="stat"><span>Up</span><strong class="mo-okt">${counts.up}</strong></div>
        <div class="stat"><span>Down</span><strong class="${counts.down ? 'mo-err' : ''}">${counts.down}</strong></div>
        <div class="stat"><span>Uptime, last 24 h</span><strong>${pct(avg)}</strong></div>
      </div>
      <section class="panel">
        <div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><h2 style="margin:0">Monitors</h2>${s.adding ? '' : `<button class="btn primary" data-action="mo-new"${monitors.length >= limits.monitors ? ' disabled title="Your plan’s monitor limit is reached"' : ''}>Add monitor</button>`}</div>
        ${s.adding ? `<form data-form="mo-create" class="mo-form" autocomplete="off">${fields({}, limits)}
          <div class="row" style="gap:8px"><button class="btn primary" type="submit"${s.busy ? ' disabled' : ''}>${s.busy ? 'Adding…' : 'Start monitoring'}</button><button class="btn" type="button" data-action="mo-cancel">Cancel</button></div>
          <p class="muted small">A monitor goes down after 2 failed checks in a row, so one blip doesn’t wake you up. You get one alert when it goes down and one when it’s back.</p></form>` : ''}
        ${monitors.length ? `<div class="mo-list">${monitors.map((m) => monitorRow(m, limits)).join('')}</div>` : s.adding ? '' : '<div class="ch-empty"><p><strong>No monitors yet.</strong> Add your website, API health check or checkout page.</p></div>'}
        ${limits.minInterval > 1 ? '<p class="muted small">Your plan checks every 5 minutes or more. Scale checks every minute.</p>' : ''}
      </section>
      ${pagesView(monitors, pages, limits)}
      <section class="panel">
        <h2>Recent outages</h2>
        ${s.incidents?.length ? `<ul class="mo-incidents">${s.incidents.slice(0, 15).map((i) => `<li>${dot(i.end ? 'up' : 'down')} <b>${esc(i.name)}</b> ${esc(formatDate(i.start))} → ${i.end ? esc(formatDate(i.end)) : '<b>ongoing</b>'} <span class="muted">${esc(i.error || '')}</span></li>`).join('')}</ul>` : '<p class="muted">No outages in the last 90 days.</p>'}
      </section>`;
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

  const formActions = {
    'mo-create': (form, data) => run(async () => {
      await call('/monitors', { method: 'POST', body: JSON.stringify(bodyOf(data)) });
      s.adding = false;
      toast('Monitoring started. The first check runs within a few minutes.');
    }),
    'mo-update': (form, data) => run(async () => {
      await call(`/monitors/${encodeURIComponent(form.dataset.id)}`, { method: 'POST', body: JSON.stringify(bodyOf(data)) });
      s.editing = null;
      delete s.detail[form.dataset.id];
      toast('Saved.');
    }),
    'mo-page': (form, data) => run(async () => {
      const { page } = await call('/monitors/pages', { method: 'POST', body: JSON.stringify({ slug: String(data.get('slug') || '').toLowerCase(), title: String(data.get('title') || '').trim(), monitors: data.getAll('monitors') }) });
      s.pageForm = false;
      toast(`Your status page is live at ${page.url}`);
    }),
  };

  const clickActions = {
    'mo-refresh': () => {
      s.data = null;
      s.error = '';
      render();
      load();
    },
    'mo-new': () => ((s.adding = true), render()),
    'mo-cancel': () => ((s.adding = false), render()),
    'mo-edit': (t) => ((s.editing = t.dataset.id || null), render()),
    'mo-page-new': () => ((s.pageForm = true), render()),
    'mo-page-cancel': () => ((s.pageForm = false), render()),
    'mo-open': (t) => {
      const id = t.dataset.id;
      s.open = s.open === id ? null : id;
      render();
      if (s.open && !s.detail[id]) loadDetail(id);
    },
    'mo-range': (t) => {
      s.range = t.dataset.range;
      delete s.detail[t.dataset.id];
      render();
      loadDetail(t.dataset.id);
    },
    'mo-test': async (t) => {
      const id = t.dataset.id;
      t.disabled = true;
      t.textContent = 'Testing…';
      try {
        s.tests[id] = (await call(`/monitors/${encodeURIComponent(id)}/test`, { method: 'POST' })).result;
      } catch (error) {
        toast(error.message);
      }
      render();
    },
    'mo-pause': (t) => run(async () => {
      await call(`/monitors/${encodeURIComponent(t.dataset.id)}`, { method: 'POST', body: JSON.stringify({ paused: !t.dataset.paused }) });
    }),
    'mo-delete': (t) => {
      if (!confirmed(t, 'Delete this monitor and its history?')) return;
      run(async () => {
        await call(`/monitors/${encodeURIComponent(t.dataset.id)}`, { method: 'DELETE' });
        toast('Deleted.');
      });
    },
    'mo-page-delete': (t) => {
      if (!confirmed(t, `Delete the status page ${t.dataset.slug}?`)) return;
      run(async () => {
        await call(`/monitors/pages/${encodeURIComponent(t.dataset.slug)}`, { method: 'DELETE' });
        toast('Deleted.');
      });
    },
    'mo-copy': async (t) => {
      try {
        await navigator.clipboard.writeText(t.dataset.text);
        toast('Copied to clipboard');
      } catch {
        toast('Couldn’t copy.');
      }
    },
  };

  function afterRender(r) {
    if (r.view === 'monitors' && !s.data && !s.loading && !s.error) load();
  }

  return { view, afterRender, clickActions, formActions, state: s };
}
