// Lyrcloud SQL databases in the dashboard (#/databases): serverless Postgres on Aurora DSQL, one cluster per
// database. List with this month's use against the plan, create, a SQL console, connection details for
// psql and apps, and delete. Talks to the functions API's /databases routes (api/functions/db-routes.mjs).

export function createDatabasesConsole(deps) {
  const { api, base, cloudApi, esc, pageHead, render, toast, go, confirmed, formatDate, formatBytes, route } = deps;
  const db = { list: null, usage: null, credit: 0, plan: null, error: '', loading: false, detail: null };
  const call = (path, options = {}) => api(path, options, base);
  const enc = encodeURIComponent;
  const money = (cents) => `$${(cents / 100).toFixed(2)}`;
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
  let poll = null;

  const STATUS = { active: ['ok', '● Ready'], creating: ['pending', '◌ Starting'], paused: ['error', '❚❚ Paused'], failed: ['error', '✕ Failed'] };
  const statusPill = (status) => {
    const [cls, label] = STATUS[status] || ['pending', esc(status)];
    return `<span class="status ${cls}">${label}</span>`;
  };
  const meter = (label, used, total, text) => {
    const pct = total ? Math.min(100, (used / total) * 100) : 0;
    return `<div class="stat db-meter"><span>${label}</span><strong>${text}</strong>
      <div class="db-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(0)}" aria-label="${esc(label)}"><i style="width:${pct.toFixed(1)}%" class="${pct >= 100 ? 'over' : pct >= 80 ? 'warn' : ''}"></i></div></div>`;
  };
  const copyCode = (text, shown = text) => `<button class="fx-cmd" data-action="fx-copy" data-text="${esc(text)}" title="Copy"><code>${esc(shown)}</code><span aria-hidden="true">⧉</span></button>`;

  // ---------------------------------------------------------------- loading

  async function loadList() {
    db.loading = true;
    try {
      if (route().params.get('credit')) {
        history.replaceState(null, '', '#/databases');
        const { credit } = await cloudApi('/cloud/credit/check', { method: 'POST' });
        toast(`Lyrcloud credit: ${money(credit)}`);
      }
      const data = await call('/databases');
      Object.assign(db, { list: data.databases, usage: data.usage, credit: data.credit, plan: data.plan, error: '' });
    } catch (error) {
      db.error = error.message;
    }
    db.loading = false;
    if (['databases', 'database'].includes(route().view)) render();
  }

  async function loadDetail(name) {
    const d = (db.detail = { name, info: null, error: '', sql: d0Sql, result: null, running: false, conn: null });
    try {
      d.info = (await call(`/databases/${enc(name)}`)).database;
    } catch (error) {
      d.error = error.message;
    }
    if (db.detail === d) render();
  }
  const d0Sql = `-- Try it: create a table, add a row, read it back.
CREATE TABLE IF NOT EXISTS notes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), body text, created_at timestamptz DEFAULT now());
INSERT INTO notes (body) VALUES ('Hello from Lyrcloud');
SELECT * FROM notes ORDER BY created_at DESC LIMIT 20;`;

  // While a database is starting, check every 5 seconds.
  function keepPolling() {
    const starting = (db.list || []).some((x) => x.status === 'creating') || db.detail?.info?.status === 'creating';
    if (starting && !poll) {
      poll = setTimeout(async () => {
        poll = null;
        if (route().view === 'database' && db.detail) await loadDetail(db.detail.name);
        else if (route().view === 'databases') await loadList();
      }, 5000);
    }
  }

  // ---------------------------------------------------------------- list

  function quotaPanel() {
    const u = db.usage;
    if (!u) return '';
    const q = u.quota;
    const gbMonths = u.storageGbHours / 730;
    return `
      <div class="stat-grid">
        ${meter('Databases', db.list.length, q.databases, `${db.list.length} <small>of ${q.databases}</small>`)}
        ${meter(`Work this month (${esc(u.month)})`, u.dpu, q.dpu, `${compact.format(u.dpu)} <small>of ${compact.format(q.dpu)} DPU</small>`)}
        ${meter('Storage this month', gbMonths, q.storageGb, `${gbMonths.toFixed(2)} <small>of ${q.storageGb} GB-months</small>`)}
        <div class="stat"><span>Lyrcloud credit</span><strong>${money(db.credit)}</strong><small>${u.owedCents ? `<b class="db-owed">${money(u.owedCents)} owed</b>` : u.chargedCents ? `${money(u.chargedCents)} used this month` : 'Used only past your plan'}</small></div>
      </div>`;
  }

  const creditButtons = () => [1000, 2500, 5000].map((c) => `<button class="btn small" data-action="db-credit" data-cents="${c}">+ ${money(c)}</button>`).join(' ');

  function listView() {
    const head = pageHead('Databases', 'Serverless Postgres: scales to zero, nothing to run or patch, billed only for what you use.', '<a class="btn" href="/products/databases/" target="_blank" rel="noopener">How it works</a>');
    if (db.error) return `${head}<section class="panel"><p class="form-error">${esc(db.error)}</p><button class="btn" data-action="db-refresh">Try again</button></section>`;
    if (!db.list) return `${head}<section class="panel"><p class="muted">Loading your databases…</p></section>`;
    const u = db.usage;
    const paused = db.list.some((x) => x.status === 'paused');
    const create = `
      <form class="db-create" data-form="db-create" autocomplete="off">
        <label class="field">New database<input name="name" required pattern="[a-z][a-z0-9-]{1,30}[a-z0-9]" placeholder="my-app-db" spellcheck="false" /></label>
        <button class="btn primary" type="submit">Create database</button>
      </form>`;
    const banner = paused ? `
      <div class="announcement fx-error" role="alert"><b>Paused</b> Your databases are paused because this month’s use past your plan (${money(u.owedCents)}) is more than your credit. Add credit to start them again.
        <div class="row" style="margin-top:8px">${creditButtons()} <button class="btn small primary" data-action="db-resume">Resume now</button></div></div>` : '';
    if (!db.list.length) {
      return `${head}${banner}
        <section class="panel empty fx-hero">
          <span class="empty-icon" aria-hidden="true">⛁</span>
          <h2>Create your first database</h2>
          <p>Postgres-compatible SQL that starts in about a minute and costs nothing while nobody uses it. Query it here, from <code>env.DB</code> in your Edge Functions, or with psql and any Postgres library.</p>
          ${create}
          <p class="muted small">Your ${esc(db.plan || 'Launch')} plan includes ${u.quota.databases} database${u.quota.databases === 1 ? '' : 's'}, ${u.quota.storageGb} GB and ${compact.format(u.quota.dpu)} DPU a month. Past that: ${money(u.prices.centsPerMillionDpu)} per million DPU and ${money(u.prices.centsPerGbMonth)} per GB-month from credit.</p>
        </section>
        ${dbFeatures()}`;
    }
    return `${head}${banner}${quotaPanel()}
      <section class="panel">
        <div class="table-scroll"><table class="table">
          <thead><tr><th>Name</th><th>Status</th><th>Size</th><th>Created</th></tr></thead>
          <tbody>${db.list.map((x) => `<tr>
            <td><a class="link" href="#/databases/${enc(x.name)}"><b>${esc(x.name)}</b></a><div class="muted mono">${esc(x.host || 'Starting…')}</div></td>
            <td>${statusPill(x.status)}</td>
            <td>${x.storageBytes === null ? '<span class="muted">—</span>' : formatBytes(x.storageBytes)}</td>
            <td>${formatDate(x.createdAt)}</td></tr>`).join('')}</tbody>
        </table></div>
      </section>
      <section class="panel">${create}
        <p class="muted small">Past your plan: ${money(u.prices.centsPerMillionDpu)} per million DPU and ${money(u.prices.centsPerGbMonth)} per GB-month, from Lyrcloud credit. A DPU is a small unit of database work; a simple query uses a few.</p></section>`;
  }

  const dbFeatures = () => `
    <section class="fx-features">
      ${[
        ['⚡', 'Scales to zero', 'No servers or sizes to pick. Idle databases cost nothing.'],
        ['🐘', 'Postgres-compatible', 'Standard SQL, psql and the Postgres libraries you already use.'],
        ['{}', 'Built into Edge Functions', '<code>"databases": { "DB": "my-db" }</code> and query <code>env.DB</code>.'],
        ['🛡', 'Isolated and encrypted', 'Every database is its own cluster, replicated across three zones.'],
      ].map(([icon, title, text]) => `<div class="panel fx-feature"><span aria-hidden="true">${icon}</span><h3>${title}</h3><p>${text}</p></div>`).join('')}
    </section>`;

  // ---------------------------------------------------------------- detail

  const TABS = [['query', 'SQL console'], ['connect', 'Connect'], ['settings', 'Settings']];

  function detailView(r) {
    const d = db.detail?.name === r.db ? db.detail : null;
    if (!d || (!d.info && !d.error)) return `${pageHead(esc(r.db))}<section class="panel"><p class="muted">Loading…</p></section>`;
    if (d.error) return `${pageHead(esc(r.db))}<section class="panel"><p class="form-error">${esc(d.error)}</p><a class="btn" href="#/databases">All databases</a></section>`;
    const x = d.info;
    const tab = TABS.some(([t]) => t === r.params.get('tab')) ? r.params.get('tab') : 'query';
    const tabs = `<nav class="segmented fx-tabs" aria-label="Database sections">${TABS.map(([t, label]) => `<a href="#/databases/${enc(x.name)}?tab=${t}" aria-current="${t === tab}">${label}</a>`).join('')}</nav>`;
    const starting = x.status === 'creating' ? '<div class="announcement" role="status"><b>Starting</b> New databases take about a minute. This page updates by itself.</div>' : '';
    const paused = x.status === 'paused' ? `<div class="announcement fx-error" role="alert"><b>Paused</b> Your Lyrcloud credit ran out. <a class="link" href="#/databases">Add credit</a> to start it again.</div>` : '';
    return `
      <p class="fx-crumb"><a class="link" href="#/databases">Databases</a> / ${esc(x.name)}</p>
      ${pageHead(`${esc(x.name)} ${statusPill(x.status)}`, `Serverless Postgres · ${esc(x.region)} · created ${formatDate(x.createdAt)}${x.storageBytes !== null ? ` · ${formatBytes(x.storageBytes)}` : ''}`)}
      ${starting}${paused}${tabs}
      ${{ query: queryTab, connect: connectTab, settings: settingsTab }[tab](d)}`;
  }

  function resultTable(res) {
    if (res.error) return `<p class="form-error db-error">${esc(res.error)}</p>`;
    const meta = `<p class="muted small">${esc(res.command || 'OK')} · ${res.rowCount ?? res.rows.length} row${res.rowCount === 1 ? '' : 's'} · ${res.ms} ms${res.truncated ? ' · first 1,000 rows shown' : ''}</p>`;
    if (!res.columns?.length) return meta;
    const cell = (v) => (v === null ? '<span class="muted">NULL</span>' : esc(typeof v === 'object' ? JSON.stringify(v) : String(v)));
    return `${meta}<div class="table-scroll db-results"><table class="table"><thead><tr>${res.columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead>
      <tbody>${res.rows.map((row) => `<tr>${row.map((v) => `<td class="mono">${cell(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  }

  function queryTab(d) {
    const ready = d.info.status === 'active';
    return `
      <section class="panel">
        <div class="panel-head"><h2>SQL</h2><span class="muted small">Ctrl+Enter runs the selection, or each statement in turn</span></div>
        <textarea class="code-editor db-sql" id="db-sql" spellcheck="false" aria-label="SQL">${esc(d.sql)}</textarea>
        <div class="row" style="margin-top:10px"><button class="btn primary" data-action="db-run"${ready && !d.running ? '' : ' disabled'}>${d.running ? 'Running…' : '▶ Run'}</button>
          <span class="muted small">Postgres-compatible (Aurora DSQL). A few Postgres features differ, such as no foreign keys or sequences: use <code>uuid</code> keys with <code>gen_random_uuid()</code>.</span></div>
      </section>
      ${d.result ? `<section class="panel"><div class="panel-head"><h2>Results</h2></div>${(Array.isArray(d.result) ? d.result : [d.result]).map((r, i, all) => `${all.length > 1 ? `<h3 class="db-stmt mono">${esc(r.sql.slice(0, 120))}</h3>` : ''}${resultTable(r)}`).join('')}</section>` : ''}`;
  }

  function connectTab(d) {
    const x = d.info;
    const c = d.conn;
    const binding = `// lyrcloud.json
"databases": { "DB": "${x.name}" }

// your function
const { results } = await env.DB
  .prepare('SELECT * FROM notes WHERE body ILIKE $1')
  .bind('%hello%')
  .all();`;
    return `
      <div class="fx-cols">
        <section class="panel">
          <div class="panel-head"><h2>From Edge Functions</h2></div>
          <p class="muted">No passwords to manage: bind the database and query <code>env.DB</code>.</p>
          <pre class="fx-logs">${esc(binding)}</pre>
        </section>
        <section class="panel">
          <div class="panel-head"><h2>psql and Postgres clients</h2></div>
          ${c ? `
            <dl class="fx-dl">
              <div class="fx-kv"><dt>Host</dt><dd class="mono">${esc(c.host)}</dd></div>
              <div class="fx-kv"><dt>Port / user / db</dt><dd class="mono">5432 · ${esc(c.user)} · ${esc(c.database)}</dd></div>
              <div class="fx-kv"><dt>SSL</dt><dd>Required</dd></div>
              <div class="fx-kv"><dt>Password</dt><dd>${copyCode(c.password, `${c.password.slice(0, 24)}…`)}<div class="muted small">A token that expires ${formatDate(c.expiresAt)}</div></dd></div>
            </dl>
            <p><b>psql</b></p>${copyCode(`PGPASSWORD='${c.password}' psql "host=${c.host} user=${c.user} dbname=${c.database} sslmode=require"`, `PGPASSWORD=… psql "host=${c.host} user=${c.user} dbname=${c.database} sslmode=require"`)}
            <p><b>Connection URL</b></p>${copyCode(c.url, `postgresql://admin:…@${c.host}:5432/postgres?sslmode=require`)}` : `
            <p class="muted">Get a password that works for an hour. It’s a signed token, so nothing long-lived can leak.</p>
            <button class="btn primary" data-action="db-connect"${x.status === 'active' ? '' : ' disabled'}>Show connection details</button>`}
          <p class="muted small">From a terminal: <code>lyrcloud db connect ${esc(x.name)}</code></p>
        </section>
      </div>`;
  }

  function settingsTab(d) {
    return `
      <section class="panel">
        <div class="setting-row"><div><h3>Delete database</h3><p>Deletes ${esc(d.info.name)} and every table and row in it. This can’t be undone.</p></div>
          <div class="setting-control"><button class="btn danger" data-action="db-delete">Delete</button></div></div>
      </section>`;
  }

  // ---------------------------------------------------------------- actions

  // Splits a script into statements on semicolons outside quotes and comments.
  function statements(sql) {
    const out = [];
    let cur = '';
    let quote = null;
    for (let i = 0; i < sql.length; i += 1) {
      const ch = sql[i];
      if (!quote && ch === '-' && sql[i + 1] === '-') {
        const end = sql.indexOf('\n', i);
        i = end === -1 ? sql.length : end;
        cur += '\n';
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === "'" || ch === '"') quote = ch;
      else if (ch === ';') {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  async function run() {
    const d = db.detail;
    const editor = document.getElementById('db-sql');
    d.sql = editor.value;
    const selected = editor.value.slice(editor.selectionStart, editor.selectionEnd);
    const list = statements(selected.trim() ? selected : editor.value);
    if (!list.length) return;
    d.running = true;
    render();
    const results = [];
    for (const sql of list) {
      try {
        results.push({ sql, ...(await call(`/databases/${enc(d.name)}/query`, { method: 'POST', body: JSON.stringify({ sql }) })) });
      } catch (error) {
        results.push({ sql, error: error.message });
        break;
      }
    }
    d.result = results.length === 1 ? results[0] : results;
    d.running = false;
    render();
  }

  const clickActions = {
    'db-refresh': () => {
      db.list = null;
      db.error = '';
      render();
      loadList();
    },
    'db-run': () => run(),
    'db-connect': async (target) => {
      target.disabled = true;
      try {
        db.detail.conn = await call(`/databases/${enc(db.detail.name)}/connect`, { method: 'POST', body: '{}' });
      } catch (error) {
        toast(error.message);
      }
      render();
    },
    'db-delete': async (target) => {
      const name = db.detail.name;
      const typed = prompt(`Type ${name} to delete it and all its data.`);
      if (typed !== name) return typed === null ? undefined : toast('The name didn’t match. Nothing was deleted.');
      target.disabled = true;
      try {
        await call(`/databases/${enc(name)}`, { method: 'DELETE' });
        toast(`${name} deleted`);
        db.detail = null;
        db.list = null;
        go('#/databases');
      } catch (error) {
        target.disabled = false;
        toast(error.message);
      }
    },
    'db-resume': async (target) => {
      target.disabled = true;
      try {
        const out = await call('/databases/resume', { method: 'POST' });
        toast(`Running again. Credit left: ${money(out.credit)}`);
        db.list = null;
        loadList();
      } catch (error) {
        target.disabled = false;
        toast(error.message);
      }
    },
    'db-credit': async (target) => {
      target.disabled = true;
      try {
        const { payUrl } = await cloudApi('/cloud/credit', { method: 'POST', body: JSON.stringify({ cents: Number(target.dataset.cents), back: 'databases' }) });
        location.href = payUrl;
      } catch (error) {
        target.disabled = false;
        toast(error.message);
      }
    },
  };

  const formActions = {
    'db-create': async (form, data) => {
      const name = String(data.get('name') || '').trim();
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        await call(`/databases/${enc(name)}`, { method: 'PUT' });
        toast(`Creating ${name}. It’s ready in about a minute.`);
        db.list = null;
        go(`#/databases/${enc(name)}`);
      } catch (error) {
        toast(error.message);
        button.disabled = false;
      }
    },
  };

  // Ctrl/Cmd+Enter in the SQL editor runs it.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && event.target.id === 'db-sql') {
      event.preventDefault();
      run();
    }
  });

  function afterRender(r) {
    if (r.view === 'databases' && !db.list && !db.loading && !db.error) loadList();
    if (r.view === 'database' && db.detail?.name !== r.db) loadDetail(r.db);
    keepPolling();
  }

  return { listView, detailView, afterRender, clickActions, formActions, state: db };
}
