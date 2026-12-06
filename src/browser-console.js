// Lyrcloud Browser Rendering in the dashboard: #/browser. This month's browser time against the plan, and a
// tester: screenshot, PDF, rendered HTML or scraped text for a URL or pasted HTML, with a preview and download.
// Talks to the functions API's /browser routes (api/functions/browser-service.mjs).

export function createBrowserConsole(deps) {
  const { api, base, esc, pageHead, render, toast, route } = deps;
  const b = { data: null, error: '', loading: false, busy: false, result: null, form: { kind: 'screenshot', source: 'url', url: 'https://example.com', html: '<h1>Invoice #42</h1>\n<p>Thanks for your order.</p>', width: '1280', height: '800', fullPage: false, type: 'png', format: 'A4', landscape: false, selectors: 'title=h1\nlinks=a' } };
  const call = (path, options = {}) => api(path, options, base);
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
  let objectUrl = null;

  async function load() {
    b.loading = true;
    try {
      b.data = await call('/browser');
      b.error = '';
    } catch (error) {
      b.error = error.message;
    }
    b.loading = false;
    if (route().view === 'browser') render();
  }

  const hours = (s) => (s / 3600).toFixed(s < 36_000 ? 2 : 0);
  const meter = (label, used, total, text) => {
    const pct = total ? Math.min(100, (used / total) * 100) : 0;
    return `<div class="stat db-meter"><span>${label}</span><strong>${text}</strong>
      <div class="db-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(0)}" aria-label="${esc(label)}"><i style="width:${pct.toFixed(1)}%" class="${pct >= 100 ? 'over' : pct >= 80 ? 'warn' : ''}"></i></div></div>`;
  };

  const example = `// lyrcloud.json: "browser": "BROWSER"
export default {
  async fetch(request, env) {
    const pdf = await env.BROWSER.pdf({
      html: '<h1>Invoice #42</h1><p>Total: $10</p>',
      format: 'A4',
    });
    return new Response(pdf, { headers: { 'content-type': 'application/pdf' } });
  },
};`;

  function resultView() {
    const r = b.result;
    if (!r) return '';
    if (r.error) return `<section class="panel"><p class="form-error">${esc(r.error)}</p></section>`;
    const facts = `<p class="muted small">${(r.durationMs / 1000).toFixed(1)} s · billed ${r.billedMs / 1000} s${r.status ? ` · HTTP ${r.status}` : ''}${r.title ? ` · ${esc(r.title)}` : ''}</p>`;
    let body;
    if (r.kind === 'screenshot') body = `<div class="br-preview"><img src="${objectUrl}" alt="Screenshot" /></div>`;
    else if (r.kind === 'pdf') body = `<iframe class="br-pdf" src="${objectUrl}" title="PDF preview"></iframe>`;
    else if (r.kind === 'content') body = `<pre class="fx-logs br-text"><code>${esc(r.text.slice(0, 20000))}${r.text.length > 20000 ? '\n…' : ''}</code></pre>`;
    else body = `<pre class="fx-logs br-text"><code>${esc(JSON.stringify(r.result, null, 2))}</code></pre>`;
    const download = objectUrl ? `<a class="btn small" href="${objectUrl}" download="${r.kind === 'pdf' ? 'page.pdf' : `screenshot.${b.form.type === 'jpeg' ? 'jpg' : b.form.type}`}">Download</a>` : '';
    return `<section class="panel"><div class="row" style="justify-content:space-between;align-items:center"><h2 style="margin:0">Result</h2>${download}</div>${facts}${body}</section>`;
  }

  function view() {
    const head = pageHead('Browser rendering', 'A headless Chrome for screenshots, PDFs, rendered HTML and scraping, billed by the second.', '<a class="btn" href="/developers/#browser" target="_blank" rel="noopener">Docs</a>');
    if (b.error) return `${head}<section class="panel"><p class="form-error">${esc(b.error)}</p><button class="btn" data-action="br-refresh">Try again</button></section>`;
    if (!b.data) return `${head}<section class="panel"><p class="muted">Loading…</p></section>`;
    const { usage } = b.data;
    const l = usage.limits;
    const f = b.form;
    const opt = (name, value, label, current) => `<option value="${value}"${current === value ? ' selected' : ''}>${label}</option>`;
    return `${head}
      <div class="stat-grid">
        ${meter(`Browser time (${esc(usage.month)})`, usage.seconds, l.seconds, `${hours(usage.seconds)} h <small>of ${hours(l.seconds)} h</small>`)}
        <div class="stat"><span>Renders</span><strong>${compact.format(usage.renders)}</strong></div>
        <div class="stat"><span>At a time</span><strong>${l.concurrent}</strong></div>
      </div>
      <section class="panel">
        <form data-form="br-run" class="br-form" autocomplete="off">
          <div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">
            <label class="field">Render<select name="kind">${opt('kind', 'screenshot', 'Screenshot', f.kind)}${opt('kind', 'pdf', 'PDF', f.kind)}${opt('kind', 'content', 'Rendered HTML', f.kind)}${opt('kind', 'scrape', 'Scrape', f.kind)}</select></label>
            <label class="field">From<select name="source">${opt('source', 'url', 'A URL', f.source)}${opt('source', 'html', 'HTML I paste', f.source)}</select></label>
            <label class="field" style="flex:1;min-width:240px">URL<input name="url" type="url" value="${esc(f.url)}" placeholder="https://example.com" /></label>
          </div>
          <label class="field">HTML (when rendering pasted HTML)<textarea name="html" rows="4" class="mono">${esc(f.html)}</textarea></label>
          <div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">
            <label class="field">Width<input name="width" type="number" min="100" max="3840" value="${esc(f.width)}" /></label>
            <label class="field">Height<input name="height" type="number" min="100" max="3840" value="${esc(f.height)}" /></label>
            <label class="field">Image type<select name="type">${opt('type', 'png', 'PNG', f.type)}${opt('type', 'jpeg', 'JPEG', f.type)}${opt('type', 'webp', 'WebP', f.type)}</select></label>
            <label class="check"><input type="checkbox" name="fullPage"${f.fullPage ? ' checked' : ''} /> Full page</label>
            <label class="field">Paper<select name="format">${['A4', 'Letter', 'Legal', 'A3', 'A5'].map((p) => opt('format', p, p, f.format)).join('')}</select></label>
            <label class="check"><input type="checkbox" name="landscape"${f.landscape ? ' checked' : ''} /> Landscape</label>
          </div>
          <label class="field">Selectors for scraping (one name=css per line)<textarea name="selectors" rows="2" class="mono">${esc(f.selectors)}</textarea></label>
          <button class="btn primary" type="submit"${b.busy ? ' disabled' : ''}>${b.busy ? 'Rendering…' : 'Render'}</button>
          <span class="muted small">Uses your browser time: at least one second per render.</span>
        </form>
      </section>
      ${resultView()}
      <section class="panel">
        <h2>From your function</h2>
        <pre class="fx-logs"><code>${esc(example)}</code></pre>
        <p class="muted small">Your plan includes ${hours(l.seconds)} browser hours a month. Past that, $0.30 an hour from credit.${usage.chargedCents ? ` $${(usage.chargedCents / 100).toFixed(2)} from credit this month.` : ''}</p>
      </section>`;
  }

  const formActions = {
    'br-run': async (form, data) => {
      const f = b.form;
      for (const k of ['kind', 'source', 'url', 'html', 'width', 'height', 'type', 'format', 'selectors']) f[k] = String(data.get(k) ?? '');
      f.fullPage = data.get('fullPage') === 'on';
      f.landscape = data.get('landscape') === 'on';
      const body = f.source === 'url' ? { url: f.url } : { html: f.html };
      body.viewport = { width: Number(f.width) || 1280, height: Number(f.height) || 800 };
      if (f.kind === 'screenshot') Object.assign(body, { type: f.type, ...(f.fullPage ? { fullPage: true } : {}) });
      if (f.kind === 'pdf') Object.assign(body, { format: f.format, ...(f.landscape ? { landscape: true } : {}) });
      if (f.kind === 'scrape') {
        body.selectors = Object.fromEntries(f.selectors.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
          const at = line.indexOf('=');
          return at > 0 ? [line.slice(0, at).trim(), line.slice(at + 1).trim()] : [line, line];
        }));
      }
      b.busy = true;
      render();
      try {
        const out = await call(`/browser/${f.kind}`, { method: 'POST', body: JSON.stringify(body) });
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = null;
        if (out.data) {
          const bytes = Uint8Array.from(atob(out.data), (c) => c.charCodeAt(0));
          objectUrl = URL.createObjectURL(new Blob([bytes], { type: out.contentType }));
        }
        b.result = { ...out, kind: f.kind };
      } catch (error) {
        b.result = { error: error.message };
        toast(error.message);
      }
      b.busy = false;
      load();
    },
  };
  const clickActions = {
    'br-refresh': () => {
      b.data = null;
      b.error = '';
      render();
      load();
    },
  };

  function afterRender(r) {
    if (r.view === 'browser' && !b.data && !b.loading && !b.error) load();
  }

  return { view, afterRender, clickActions, formActions, state: b };
}
