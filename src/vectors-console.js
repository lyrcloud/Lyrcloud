// Lyrcloud Vector search in the dashboard (#/vectors): indexes with this month's writes and queries against
// the plan, create (with an embedding model, or your own dimensions), a try-it search and add box per index,
// and delete. Talks to the functions API's /vectors routes (api/functions/vector-service.mjs).

export function createVectorsConsole(deps) {
  const { api, base, esc, pageHead, render, toast, confirmed, formatDate, route } = deps;
  const v = { data: null, error: '', loading: false, open: null, results: {} };
  const call = (path, options = {}) => api(path, options, base);
  const enc = encodeURIComponent;
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

  const meter = (label, used, total, text) => {
    const pct = total ? Math.min(100, (used / total) * 100) : 0;
    return `<div class="stat db-meter"><span>${label}</span><strong>${text}</strong>
      <div class="db-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(0)}" aria-label="${esc(label)}"><i style="width:${pct.toFixed(1)}%" class="${pct >= 100 ? 'over' : pct >= 80 ? 'warn' : ''}"></i></div></div>`;
  };

  async function load() {
    v.loading = true;
    try {
      v.data = await call('/vectors');
      v.error = '';
    } catch (error) {
      v.error = error.message;
    }
    v.loading = false;
    if (route().view === 'vectors') render();
  }

  const example = (name) => `// lyrcloud.json: "vectors": { "VECTORS": "${name}" }, "ai": "AI"
await env.VECTORS.upsert([{ id: 'faq-1', text: 'Refunds take 5 days', metadata: { lang: 'en' } }]);
const { matches } = await env.VECTORS.query(question, { topK: 3 });
const context = matches.map((m) => m.metadata.text).join('\\n');
const { response } = await env.AI.run('nova-lite', { system: context, prompt: question });`;

  function indexPanel(i) {
    const open = v.open === i.name;
    const res = v.results[i.name];
    const results = res ? (res.error ? `<p class="form-error">${esc(res.error)}</p>` : res.matches.length ? `
      <div class="table-scroll"><table class="table"><thead><tr><th>Score</th><th>ID</th><th>Content</th></tr></thead>
      <tbody>${res.matches.map((m) => {
        const meta = { ...(m.metadata || {}) };
        const text = meta.text;
        delete meta.text;
        return `<tr><td class="mono">${m.score.toFixed(4)}</td><td class="mono">${esc(m.id)}</td><td>${text ? esc(String(text).slice(0, 200)) : ''}${Object.keys(meta).length ? ` <span class="muted small mono">${esc(JSON.stringify(meta).slice(0, 120))}</span>` : ''}</td></tr>`;
      }).join('')}</tbody></table></div>` : '<p class="muted">No matches yet. Add something first.</p>') : '';
    const tryIt = i.model ? `
      <form data-form="vec-query" data-index="${esc(i.name)}" class="row" style="gap:8px;flex-wrap:wrap" autocomplete="off">
        <label class="field" style="flex:1;min-width:240px">Search by meaning<input name="q" required placeholder="how long do refunds take?" /></label>
        <button class="btn primary" type="submit">Search</button>
      </form>
      ${results}
      <form data-form="vec-add" data-index="${esc(i.name)}" class="stack" autocomplete="off" style="margin-top:16px">
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <label class="field">ID<input name="id" required placeholder="faq-1" /></label>
          <label class="field" style="flex:1;min-width:240px">Text<input name="text" required placeholder="Refunds are processed within 5 business days." /></label>
          <button class="btn" type="submit">Add</button>
        </div>
      </form>` : `<p class="muted small">This index stores your own ${i.dimensions}-number vectors. Add and search them with <code>env.VECTORS</code>, the API or <code>lyrcloud vectors</code>.</p>`;
    return `
      <section class="panel">
        <div class="row" style="justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
          <div><h2 style="margin:0">${esc(i.name)}</h2><p class="muted small" style="margin:4px 0 0">${i.dimensions} dimensions · ${esc(i.metric)} · ${i.model ? `embeds text with ${esc(i.model)}` : 'your own vectors'} · created ${formatDate(i.createdAt)}</p></div>
          <div class="row">
            <button class="btn small" data-action="vec-toggle" data-index="${esc(i.name)}">${open ? 'Close' : 'Try it'}</button>
            <button class="btn small danger" data-action="vec-delete" data-index="${esc(i.name)}">Delete</button>
          </div>
        </div>
        ${open ? `<div style="margin-top:12px">${tryIt}<details style="margin-top:12px"><summary>Use it in an Edge Function</summary><pre class="fx-logs"><code>${esc(example(i.name))}</code></pre></details></div>` : ''}
      </section>`;
  }

  function view() {
    const head = pageHead('Vectors', 'Semantic search and RAG: store text or embeddings and find the closest matches in milliseconds.', '<a class="btn" href="/developers/#vectors" target="_blank" rel="noopener">Docs</a>');
    if (v.error) return `${head}<section class="panel"><p class="form-error">${esc(v.error)}</p><button class="btn" data-action="vec-refresh">Try again</button></section>`;
    if (!v.data) return `${head}<section class="panel"><p class="muted">Loading…</p></section>`;
    const { indexes, usage } = v.data;
    const l = usage.limits;
    const create = `
      <form class="db-create" data-form="vec-create" autocomplete="off">
        <label class="field">New index<input name="name" required pattern="[a-z0-9][a-z0-9-]{1,61}[a-z0-9]" placeholder="docs" spellcheck="false" /></label>
        <label class="field">Stores<select name="kind"><option value="text">Text (embedded for you)</option><option value="own">My own vectors</option></select></label>
        <label class="field">Dimensions<input name="dimensions" type="number" min="1" max="4096" placeholder="1024" /></label>
        <button class="btn primary" type="submit">Create index</button>
      </form>`;
    if (!indexes.length) {
      return `${head}
        <section class="panel empty fx-hero">
          <span class="empty-icon" aria-hidden="true">⌖</span>
          <h2>Create your first vector index</h2>
          <p>Store documents, products or FAQs and search them by meaning, not keywords. Pair it with the AI Gateway to answer questions from your own content.</p>
          ${create}
          <p class="muted small">Your ${esc(v.data.plan || 'launch')} plan includes ${l.indexes} indexes, ${compact.format(l.writes)} writes and ${compact.format(l.queries)} queries a month.</p>
        </section>
        <section class="fx-features">
          ${[
            ['⌖', 'Search by meaning', '“money back” finds “refunds”, in any of 100+ languages.'],
            ['✍', 'Text in, text out', 'Indexes with a model embed text for you: no ML code needed.'],
            ['{}', 'Built for RAG', '<code>env.VECTORS.query()</code> then <code>env.AI.run()</code> with the matches.'],
            ['⏱', 'Nothing idle to pay for', 'Billed per write and query, with no servers to size.'],
          ].map(([icon, title, text]) => `<div class="panel fx-feature"><span aria-hidden="true">${icon}</span><h3>${title}</h3><p>${text}</p></div>`).join('')}
        </section>`;
    }
    return `${head}
      <div class="stat-grid">
        ${meter('Indexes', indexes.length, l.indexes, `${indexes.length} <small>of ${l.indexes}</small>`)}
        ${meter(`Writes this month (${esc(usage.month)})`, usage.writes, l.writes, `${compact.format(usage.writes)} <small>of ${compact.format(l.writes)}</small>`)}
        ${meter('Queries this month', usage.queries, l.queries, `${compact.format(usage.queries)} <small>of ${compact.format(l.queries)}</small>`)}
      </div>
      ${indexes.map(indexPanel).join('')}
      <section class="panel">${indexes.length < l.indexes ? create : `<p class="muted">Your plan includes ${l.indexes} indexes.</p>`}</section>`;
  }

  const clickActions = {
    'vec-refresh': () => {
      v.data = null;
      v.error = '';
      render();
      load();
    },
    'vec-toggle': (target) => {
      v.open = v.open === target.dataset.index ? null : target.dataset.index;
      render();
    },
    'vec-delete': async (target) => {
      const name = target.dataset.index;
      if (!confirmed(target, `Delete ${name} and everything in it?`)) return;
      target.disabled = true;
      try {
        await call(`/vectors/${enc(name)}`, { method: 'DELETE' });
        toast(`${name} deleted`);
      } catch (error) {
        toast(error.message);
      }
      await load();
    },
  };

  const formActions = {
    'vec-create': async (form, data) => {
      const name = String(data.get('name') || '').trim();
      const own = data.get('kind') === 'own';
      const dims = Number(data.get('dimensions') || 0);
      if (own && !dims) return toast('Enter how many dimensions your vectors have.');
      const body = own ? { dimensions: dims } : { model: 'titan-embed-v2', ...(dims ? { dimensions: dims } : {}) };
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        await call(`/vectors/${enc(name)}`, { method: 'PUT', body: JSON.stringify(body) });
        toast(`Created ${name}`);
        v.open = name;
        await load();
      } catch (error) {
        toast(error.message);
        button.disabled = false;
      }
    },
    'vec-query': async (form, data) => {
      const name = form.dataset.index;
      try {
        v.results[name] = await call(`/vectors/${enc(name)}/query`, { method: 'POST', body: JSON.stringify({ text: String(data.get('q') || ''), topK: 5 }) });
      } catch (error) {
        v.results[name] = { error: error.message };
      }
      render();
    },
    'vec-add': async (form, data) => {
      const name = form.dataset.index;
      try {
        await call(`/vectors/${enc(name)}/upsert`, { method: 'POST', body: JSON.stringify({ vectors: [{ id: String(data.get('id')), text: String(data.get('text')) }] }) });
        toast(`Added ${data.get('id')}`);
        form.reset();
      } catch (error) {
        toast(error.message);
      }
    },
  };

  function afterRender(r) {
    if (r.view === 'vectors' && !v.data && !v.loading && !v.error) load();
  }

  return { view, afterRender, clickActions, formActions, state: v };
}
