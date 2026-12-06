// Edge Functions console in the dashboard: the functions you deployed with the lyrcloud CLI, with their
// status, metrics, releases (rollback), secrets, cron triggers and logs. Talks to the functions API
// (api/functions/index.mjs) with the signed-in user's token. dash.js wires it in with createFunctionsConsole().

export function createFunctionsConsole(deps) {
  const { api, base, esc, pageHead, render, toast, go, confirmed, formatDate, formatBytes, areaChart, route } = deps;
  const fx = { list: null, limit: 0, plan: null, error: '', loading: false, detail: null };
  const call = (path, options = {}) => api(path, options, base);
  const enc = encodeURIComponent;

  const ago = (iso) => {
    if (!iso) return '—';
    const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    if (s < 30 * 86400) return `${Math.floor(s / 86400)} d ago`;
    return formatDate(iso);
  };
  const STATUS = { live: ['ok', '● Live'], suspended: ['pending', '❚❚ Suspended'], deploying: ['pending', '◌ Deploying'], failed: ['error', '✕ Failed'] };
  const statusPill = (status) => {
    const [cls, label] = STATUS[status] || ['pending', esc(status)];
    return `<span class="status ${cls}">${label}</span>`;
  };
  const copyCode = (text) => `<button class="fx-cmd" data-action="fx-copy" data-text="${esc(text)}" title="Copy"><code>${esc(text)}</code><span aria-hidden="true">⧉</span></button>`;

  // ---------------------------------------------------------------- loading

  async function loadList() {
    fx.loading = true;
    try {
      const data = await call('/functions');
      Object.assign(fx, { list: data.functions, limit: data.limit, plan: data.plan, error: '' });
    } catch (error) {
      fx.error = error.message;
    }
    fx.loading = false;
    if (route().view === 'workers') render();
  }

  async function loadDetail(name) {
    const d = (fx.detail = { name, fn: null, limits: null, error: '', releases: null, secrets: null, metrics: null, range: '24h', logs: null, since: '1h' });
    try {
      const data = await call(`/functions/${enc(name)}`);
      d.fn = data.function;
      d.limits = data.limits;
    } catch (error) {
      d.error = error.message;
    }
    if (fx.detail === d) render();
    if (d.fn) loadTab(route().params.get('tab') || 'overview');
  }

  async function loadMetrics(range = fx.detail.range) {
    const d = fx.detail;
    if (d.metricsLoading === range) return;
    d.range = range;
    d.metrics = null;
    d.metricsLoading = range;
    render();
    let result;
    try {
      result = await call(`/functions/${enc(d.name)}/metrics?range=${range}`);
    } catch (error) {
      result = { error: error.message };
    }
    if (d.metricsLoading !== range) return; // another range was picked meanwhile
    d.metrics = result;
    d.metricsLoading = null;
    if (fx.detail === d) render();
  }

  async function loadTab(tab) {
    const d = fx.detail;
    if (!d?.fn) return;
    d.pending ??= new Set();
    const get = async (key, path, pick) => {
      if (d.pending.has(key)) return;
      d.pending.add(key);
      try {
        d[key] = pick(await call(path));
      } catch (error) {
        d[key] = { error: error.message };
      }
      d.pending.delete(key);
      if (fx.detail === d) render();
    };
    if (tab === 'overview' && !d.metrics && !d.metricsLoading) loadMetrics();
    if (tab === 'releases' && !d.releases) get('releases', `/functions/${enc(d.name)}/releases`, (r) => r.releases);
    if (tab === 'secrets' && !d.secrets) get('secrets', `/functions/${enc(d.name)}/secrets`, (r) => r.secrets);
    if (tab === 'settings' && !d.tokens) get('tokens', `/functions/${enc(d.name)}/tokens`, (r) => r.tokens);
    if (tab === 'logs' && !d.logs) get('logs', `/functions/${enc(d.name)}/logs?since=${d.since}`, (r) => r.events);
  }

  // ---------------------------------------------------------------- list

  const quickStart = () => `
    <div class="fx-steps">
      <div><span>1</span><p>Install the CLI</p>${copyCode('npm install -g lyrcloud')}</div>
      <div><span>2</span><p>Create a project</p>${copyCode('lyrcloud init my-app')}</div>
      <div><span>3</span><p>Ship it</p>${copyCode('cd my-app && lyrcloud deploy')}</div>
    </div>`;

  function listView() {
    const head = pageHead('Edge Functions', 'Apps and APIs on the Lyrcloud edge: deploy with the CLI, manage them here.', `<a class="btn" href="/developers/" target="_blank" rel="noopener">Docs</a><button class="btn" data-action="fx-refresh">Refresh</button>`);
    if (fx.error) return `${head}<section class="panel"><p class="form-error">${esc(fx.error)}</p><button class="btn" data-action="fx-refresh">Try again</button></section>`;
    if (!fx.list) return `${head}<section class="panel"><p class="muted">Loading your functions…</p></section>`;
    if (!fx.list.length) {
      return `${head}
        <section class="panel empty fx-hero">
          <span class="empty-icon" aria-hidden="true">{}</span>
          <h2>Deploy your first app</h2>
          <p>Write a <code>fetch</code> handler, run one command, and it answers worldwide at <b>name.dev.lyr</b>. Secrets, cron jobs, KV, file storage, AI, rollbacks and metrics are built in.</p>
          ${quickStart()}
        </section>
        ${featureGrid()}`;
    }
    const live = fx.list.filter((f) => f.status === 'live').length;
    const paused = fx.list.filter((f) => f.status === 'suspended').length;
    const crons = fx.list.reduce((n, f) => n + (f.crons?.length || 0), 0);
    const stat = (label, value, small = '') => `<div class="stat"><span>${label}</span><strong>${value}</strong>${small ? `<small>${small}</small>` : ''}</div>`;
    return `${head}
      <div class="stat-grid">
        ${stat('Functions', fx.list.length, `of ${fx.limit} on ${esc(fx.plan || 'your')} plan`)}
        ${stat('Live', live)}
        ${stat('Suspended', paused)}
        ${stat('Cron triggers', crons)}
      </div>
      <section class="panel">
        <div class="table-scroll"><table class="table fx-table">
          <thead><tr><th>Name</th><th>Status</th><th>Release</th><th>Extras</th><th>Updated</th></tr></thead>
          <tbody>${fx.list.map((f) => `<tr>
            <td><a class="link" href="#/workers/${enc(f.name)}"><b>${esc(f.name)}</b></a><div class="muted mono">${esc(f.url.replace('https://', ''))}</div></td>
            <td>${statusPill(f.status)}</td>
            <td class="mono">v${f.deploys}</td>
            <td>${[f.crons?.length && `<span class="fx-tag">⏱ ${f.crons.length} cron</span>`, f.secrets && `<span class="fx-tag">🔒 ${f.secrets} secret${f.secrets === 1 ? '' : 's'}</span>`, f.bindings?.length && `<span class="fx-tag">⛁ ${f.bindings.length} binding${f.bindings.length === 1 ? '' : 's'}</span>`, f.access && '<span class="fx-tag">🛡 Access</span>', f.assets && '<span class="fx-tag">▤ Static</span>'].filter(Boolean).join(' ') || '<span class="muted">—</span>'}</td>
            <td>${ago(f.updatedAt || f.createdAt)}</td>
          </tr>`).join('')}</tbody>
        </table></div>
      </section>
      <section class="panel"><div class="panel-head"><h2>Deploy another</h2></div>${quickStart()}</section>`;
  }

  const featureGrid = () => `
    <section class="fx-features">
      ${[
        ['🔒', 'Encrypted secrets', 'Set API keys once with <code>lyrcloud secrets set</code>. Never shown again, live in seconds.'],
        ['⏱', 'Cron triggers', 'Run a <code>scheduled()</code> handler every few minutes, hourly or daily.'],
        ['↺', 'Instant rollback', 'Every deploy is a release. Put any of the last 10 back with one click.'],
        ['❚❚', 'Suspend and resume', 'Pause an app and its crons without deleting anything.'],
        ['📈', 'Metrics and logs', 'Requests, errors and p95 latency, plus live logs.'],
        ['🔑', 'Deploy from CI', 'Per-function deploy tokens for GitHub Actions: push to main, it’s live.'],
        ['⛁', 'KV, files and AI', 'Bind storage, buckets and the AI Gateway in lyrcloud.json.'],
      ].map(([icon, title, text]) => `<div class="panel fx-feature"><span aria-hidden="true">${icon}</span><h3>${title}</h3><p>${text}</p></div>`).join('')}
    </section>`;

  // ---------------------------------------------------------------- detail

  const TABS = [['overview', 'Overview'], ['releases', 'Releases'], ['secrets', 'Secrets'], ['logs', 'Logs'], ['settings', 'Settings']];

  function detailView(r) {
    const name = r.worker;
    const d = fx.detail?.name === name ? fx.detail : null;
    if (!d || (!d.fn && !d.error)) return `${pageHead(esc(name))}<section class="panel"><p class="muted">Loading…</p></section>`;
    if (d.error) return `${pageHead(esc(name))}<section class="panel"><p class="form-error">${esc(d.error)}</p><a class="btn" href="#/workers">All functions</a></section>`;
    const f = d.fn;
    const tab = TABS.some(([t]) => t === r.params.get('tab')) ? r.params.get('tab') : 'overview';
    const actions = `
      <a class="btn" href="${esc(f.url)}" target="_blank" rel="noopener">Open ↗</a>
      ${f.suspended ? '<button class="btn primary" data-action="fx-resume">▶ Resume</button>' : '<button class="btn" data-action="fx-suspend">❚❚ Suspend</button>'}`;
    const tabs = `<nav class="segmented fx-tabs" aria-label="Function sections">${TABS.map(([t, label]) => `<a href="#/workers/${enc(name)}?tab=${t}" aria-current="${t === tab}">${label}</a>`).join('')}</nav>`;
    const body = { overview, releases, secrets, logs, settings }[tab](d);
    return `
      <p class="fx-crumb"><a class="link" href="#/workers">Edge Functions</a> / ${esc(name)}</p>
      ${pageHead(`${esc(name)} ${statusPill(f.status)}`, `<span class="mono">${esc(f.url.replace('https://', ''))}</span> · release v${f.deploys} · updated ${ago(f.updatedAt || f.createdAt)}`, actions)}
      ${f.suspended ? '<div class="announcement" role="status"><b>Suspended</b> Visitors get a “paused” page and cron triggers don’t run until you resume.</div>' : ''}
      ${f.lastError ? `<div class="announcement fx-error" role="alert"><b>Last deploy failed</b> ${esc(f.lastError)}</div>` : ''}
      ${tabs}
      ${body}`;
  }

  function overview(d) {
    const f = d.fn;
    const m = d.metrics;
    const ranges = ['1h', '24h', '7d'].map((x) => `<button class="btn small${x === d.range ? ' primary' : ''}" data-action="fx-range" data-range="${x}">${x}</button>`).join('');
    let charts = '<p class="muted">Loading metrics…</p>';
    if (m?.error) charts = `<p class="form-error">${esc(m.error)}</p>`;
    else if (m) {
      const rows = m.times.map((t, i) => ({ time: new Date(t), requests: m.series.requests?.[i] || 0, errors: m.series.errors?.[i] || 0 }));
      const stepHours = m.period / 3600;
      const p95 = (m.series.p95 || []).filter((v) => v !== null);
      const p50 = (m.series.p50 || []).filter((v) => v !== null);
      const avg = (list) => (list.length ? `${Math.round(list.reduce((a, b) => a + b, 0) / list.length)} ms` : '—');
      const rate = m.totals.requests ? `${((m.totals.errors / m.totals.requests) * 100).toFixed(m.totals.errors ? 1 : 0)}%` : '—';
      const n = new Intl.NumberFormat();
      charts = `
        <div class="stat-grid">
          <div class="stat"><span>Requests</span><strong>${n.format(m.totals.requests)}</strong></div>
          <div class="stat"><span>Error rate</span><strong>${rate}</strong><small>${n.format(m.totals.errors)} errors</small></div>
          <div class="stat"><span>Median time</span><strong>${avg(p50)}</strong></div>
          <div class="stat"><span>p95 time</span><strong>${avg(p95)}</strong></div>
        </div>
        ${rows.length > 1 ? `<div class="fx-charts">
          ${areaChart({ id: 'fx-requests', rows, key: 'requests', label: 'Requests', format: (v) => n.format(v), stepHours })}
          ${areaChart({ id: 'fx-errors', rows, key: 'errors', label: 'Errors', format: (v) => n.format(v), stepHours })}
        </div>` : ''}
        <p class="muted small">Answers served from the Lyrcloud cache don’t run your code, so they aren’t counted here.</p>`;
    }
    const item = (label, value) => `<div class="fx-kv"><dt>${label}</dt><dd>${value}</dd></div>`;
    const none = '<span class="muted">None</span>';
    return `
      <section class="panel">
        <div class="panel-head"><h2>Traffic</h2><div class="row">${ranges}</div></div>
        ${charts}
      </section>
      <div class="fx-cols">
        <section class="panel">
          <div class="panel-head"><h2>Configuration</h2></div>
          <dl class="fx-dl">
            ${item('Entry', f.main ? `<code>${esc(f.main)}</code>` : 'Static site')}
            ${item('Code size', formatBytes(f.codeBytes || 0))}
            ${item('Variables', f.vars.length ? f.vars.map((v) => `<code>${esc(v)}</code>`).join(' ') : none)}
            ${item('Secrets', `${f.secrets} <a class="link" href="#/workers/${enc(f.name)}?tab=secrets">Manage</a>`)}
            ${item('Bindings', f.bindings.length ? f.bindings.map((b) => `<code>${esc(b.binding)}</code> <span class="muted">${esc(b.type)}${b.name && b.type !== 'ai' ? ` · ${esc(b.name)}` : ''}</span>`).join('<br>') : none)}
            ${item('Access', f.access ? `${f.access.allow.length ? f.access.allow.map(esc).join(', ') : 'Only you'}${f.access.paths.length ? ` <span class="muted">on ${f.access.paths.map(esc).join(', ')}</span>` : ''}` : 'Public')}
            ${item('Static assets', f.assets ? `<code>${esc(f.assets.dir)}</code>${f.assets.spa ? ' <span class="muted">single-page app</span>' : ''}` : none)}
          </dl>
        </section>
        <section class="panel">
          <div class="panel-head"><h2>Cron triggers</h2><span class="muted">UTC</span></div>
          ${f.crons.length ? `<ul class="fx-crons">${f.crons.map((c) => `<li><code>${esc(c)}</code><span class="muted">${esc(describeCron(c))}</span></li>`).join('')}</ul>` : `<p class="muted">No cron triggers. Add <code>"crons": ["0 * * * *"]</code> to lyrcloud.json and export <code>scheduled()</code>.</p>`}
          ${d.limits ? `<p class="muted small">Your plan: up to ${d.limits.crons.perFunction} per function, at most every ${d.limits.crons.minMinutes} minute${d.limits.crons.minMinutes === 1 ? '' : 's'}.</p>` : ''}
          ${f.suspended && f.crons.length ? '<p class="muted small">Paused while the function is suspended.</p>' : ''}
        </section>
      </div>`;
  }

  function describeCron(cron) {
    const [min, hour, day, month, week] = cron.split(' ');
    const every = /^\*\/(\d+)$/;
    if (every.test(min) && hour === '*' && day === '*' && month === '*' && week === '*') return `Every ${min.match(every)[1]} minutes`;
    if (min === '*' && hour === '*' && day === '*' && month === '*' && week === '*') return 'Every minute';
    if (/^\d+$/.test(min) && hour === '*' && day === '*' && week === '*') return `Hourly at :${min.padStart(2, '0')}`;
    if (/^\d+$/.test(min) && /^\d+$/.test(hour) && day === '*' && month === '*') {
      const at = `${hour.padStart(2, '0')}:${min.padStart(2, '0')}`;
      if (week === '*') return `Daily at ${at}`;
      if (week === '1-5' || week.toUpperCase() === 'MON-FRI') return `Weekdays at ${at}`;
      return `At ${at} on days ${week}`;
    }
    if (/^\d+$/.test(min) && /^\d+$/.test(hour) && /^\d+$/.test(day) && month === '*') return `Monthly on day ${day} at ${hour.padStart(2, '0')}:${min.padStart(2, '0')}`;
    return 'Custom schedule';
  }

  function releases(d) {
    const list = d.releases;
    if (!list) return '<section class="panel"><p class="muted">Loading releases…</p></section>';
    if (list.error) return `<section class="panel"><p class="form-error">${esc(list.error)}</p></section>`;
    if (!list.length) return '<section class="panel empty"><h2>No releases kept yet</h2><p>Lyrcloud keeps a copy of each deploy from now on, so you can roll back with one click.</p></section>';
    return `
      <section class="panel">
        <div class="panel-head"><h2>Releases</h2><span class="muted">The last 10 deploys are kept</span></div>
        <ol class="fx-timeline">${list.map((r) => `
          <li class="${r.current ? 'current' : ''}">
            <div class="fx-dot" aria-hidden="true"></div>
            <div class="fx-rel">
              <div><b>v${r.version}</b> ${r.current ? '<span class="status ok">Live</span>' : ''} ${r.rollbackOf ? `<span class="fx-tag">↺ from v${r.rollbackOf}</span>` : ''}</div>
              <div class="muted">${formatDate(r.at)}${r.by ? ` · ${esc(r.by)}` : ''} · ${formatBytes(r.codeBytes || 0)}${r.crons.length ? ` · ${r.crons.length} cron` : ''}</div>
              ${r.note ? `<div>${esc(r.note)}</div>` : ''}
            </div>
            ${r.current ? '' : `<button class="btn small" data-action="fx-rollback" data-version="${r.version}">Roll back to v${r.version}</button>`}
          </li>`).join('')}
        </ol>
      </section>`;
  }

  function secrets(d) {
    const list = d.secrets;
    const form = `
      <form class="fx-secret-form" data-form="fx-secret-set" autocomplete="off">
        <label class="field">Name<input name="key" required pattern="[A-Za-z_][A-Za-z0-9_]{0,63}" placeholder="STRIPE_SECRET_KEY" spellcheck="false" /></label>
        <label class="field">Value<input name="value" type="password" required placeholder="Paste the value" spellcheck="false" autocomplete="new-password" /></label>
        <button class="btn primary" type="submit">Save secret</button>
      </form>
      <p class="muted small">Values are encrypted and can’t be read back. Your code sees them as <code>env.NAME</code>; running copies switch over within seconds. A secret overrides a variable with the same name.</p>`;
    let rows = '<p class="muted">Loading…</p>';
    if (list?.error) rows = `<p class="form-error">${esc(list.error)}</p>`;
    else if (list && !list.length) rows = '<p class="muted">No secrets yet.</p>';
    else if (list) {
      rows = `<div class="table-scroll"><table class="table"><thead><tr><th>Name</th><th>Fingerprint</th><th>Updated</th><th></th></tr></thead><tbody>${list.map((s) => `
        <tr><td class="mono"><b>${esc(s.name)}</b></td><td class="mono muted">${esc(s.digest || '')}</td><td>${ago(s.updatedAt)}</td>
        <td><button class="btn small danger" data-action="fx-secret-delete" data-key="${esc(s.name)}">Delete</button></td></tr>`).join('')}</tbody></table></div>`;
    }
    const redeploy = d.fn.needsRedeploy ? `<div class="announcement" role="status"><b>Deploy once more</b> ${esc(d.name)} was deployed before secrets existed. Run <code>lyrcloud deploy</code> once so its code can read them.</div>` : '';
    return `${redeploy}
      <section class="panel"><div class="panel-head"><h2>Add or replace a secret</h2></div>${form}</section>
      <section class="panel"><div class="panel-head"><h2>Secrets</h2><span class="muted">${list && !list.error ? `${list.length} of ${d.limits?.secrets ?? 50}` : ''}</span></div>${rows}</section>`;
  }

  function logs(d) {
    const since = ['15m', '1h', '1d'].map((x) => `<button class="btn small${x === d.since ? ' primary' : ''}" data-action="fx-logs" data-since="${x}">${x}</button>`).join('');
    let body = '<p class="muted">Loading logs…</p>';
    if (d.logs?.error) body = `<p class="form-error">${esc(d.logs.error)}</p>`;
    else if (d.logs && !d.logs.length) body = `<p class="muted">Nothing logged in the last ${esc(d.since)}.</p>`;
    else if (d.logs) body = `<pre class="fx-logs">${d.logs.map((e) => `<span class="muted">${esc(e.time.replace('T', ' ').slice(0, 19))}</span> ${esc(e.message)}`).join('\n')}</pre>`;
    return `
      <section class="panel">
        <div class="panel-head"><h2>Logs</h2><div class="row">${since}<button class="btn small" data-action="fx-logs" data-since="${d.since}">↻</button></div></div>
        ${body}
        <p class="muted small">Follow live from a terminal: ${copyCode(`lyrcloud logs ${d.name} -f`)}</p>
      </section>`;
  }

  function tokensPanel(d) {
    const list = d.tokens;
    const fresh = d.newToken ? `
      <div class="fx-token-new" role="status">
        <p><b>Copy this token now.</b> It isn’t shown again. Save it in your CI as the secret <code>LYRCLOUD_TOKEN</code>.</p>
        ${copyCode(d.newToken)}
        <details><summary>GitHub Actions workflow</summary><pre class="fx-logs">${esc(`# .github/workflows/deploy.yml
on: { push: { branches: [main] } }
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npx lyrcloud@latest deploy --message "\${{ github.sha }}"
        env: { LYRCLOUD_TOKEN: "\${{ secrets.LYRCLOUD_TOKEN }}" }`)}</pre></details>
      </div>` : '';
    let rows = '<p class="muted">Loading…</p>';
    if (list?.error) rows = `<p class="form-error">${esc(list.error)}</p>`;
    else if (list && !list.length) rows = '<p class="muted">No deploy tokens yet.</p>';
    else if (list) {
      rows = `<div class="table-scroll"><table class="table"><thead><tr><th>Label</th><th>ID</th><th>Created</th><th>Last used</th><th></th></tr></thead><tbody>${list.map((t) => `
        <tr><td>${esc(t.label || '—')}</td><td class="mono muted">${esc(t.id)}</td><td>${ago(t.createdAt)}</td><td>${t.lastUsedAt ? ago(t.lastUsedAt) : '<span class="muted">Never</span>'}</td>
        <td><button class="btn small danger" data-action="fx-token-revoke" data-id="${esc(t.id)}">Revoke</button></td></tr>`).join('')}</tbody></table></div>`;
    }
    return `
      <section class="panel">
        <div class="panel-head"><h2>Deploy tokens</h2><span class="muted">For GitHub Actions and other CI</span></div>
        <p class="muted">A token can deploy ${esc(d.name)}, roll it back and read its status, releases and logs, and nothing else. Only a fingerprint is stored.</p>
        <form class="fx-secret-form fx-token-form" data-form="fx-token-create" autocomplete="off">
          <label class="field">Label<input name="label" maxlength="60" placeholder="GitHub Actions" /></label>
          <button class="btn primary" type="submit">Create token</button>
        </form>
        ${fresh}
        ${rows}
      </section>`;
  }

  function settings(d) {
    return `${tokensPanel(d)}
      <section class="panel">
        <div class="setting-row"><div><h3>Suspend</h3><p>Stop answering requests and pause cron triggers, keeping code, data and secrets.</p></div>
          <div class="setting-control">${d.fn.suspended ? '<button class="btn primary" data-action="fx-resume">Resume</button>' : '<button class="btn" data-action="fx-suspend">Suspend</button>'}</div></div>
        <div class="setting-row"><div><h3>Purge cache</h3><p>Clear every cached answer for this function.</p></div>
          <div class="setting-control"><button class="btn" data-action="fx-purge">Purge everything</button></div></div>
        <div class="setting-row"><div><h3>Delete function</h3><p>Takes ${esc(d.fn.url.replace('https://', ''))} offline, removes its releases, secrets and crons, and frees the name. KV and bucket data stay.</p></div>
          <div class="setting-control"><button class="btn danger" data-action="fx-delete">Delete</button></div></div>
      </section>`;
  }

  // ---------------------------------------------------------------- actions

  const name = () => fx.detail?.name;
  const refreshFn = (fn) => {
    if (fx.detail && fn) fx.detail.fn = fn;
    if (fx.list && fn) fx.list = fx.list.map((f) => (f.name === fn.name ? fn : f));
  };
  async function busy(target, work) {
    target.disabled = true;
    try {
      await work();
    } catch (error) {
      toast(error.message);
    }
    target.disabled = false;
    render();
  }

  const clickActions = {
    'fx-refresh': () => {
      fx.list = null;
      fx.error = '';
      render();
      loadList();
    },
    'fx-copy': async (target) => {
      try {
        await navigator.clipboard.writeText(target.dataset.text);
        toast('Copied');
      } catch {
        toast(target.dataset.text);
      }
    },
    'fx-range': (target) => loadMetrics(target.dataset.range),
    'fx-logs': (target) => {
      fx.detail.since = target.dataset.since;
      fx.detail.logs = null;
      render();
      loadTab('logs');
    },
    'fx-suspend': (target) => {
      if (!confirmed(target, `Suspend ${name()}? Visitors get a “paused” page until you resume.`)) return;
      busy(target, async () => {
        refreshFn((await call(`/functions/${enc(name())}/suspend`, { method: 'POST' })).function);
        toast(`${name()} suspended`);
      });
    },
    'fx-resume': (target) => busy(target, async () => {
      refreshFn((await call(`/functions/${enc(name())}/resume`, { method: 'POST' })).function);
      toast(`${name()} is live again`);
    }),
    'fx-rollback': (target) => {
      const version = Number(target.dataset.version);
      if (!confirmed(target, `Put v${version} live again?`)) return;
      busy(target, async () => {
        const out = await call(`/functions/${enc(name())}/rollback`, { method: 'POST', body: JSON.stringify({ version }) });
        refreshFn(out.function);
        fx.detail.releases = null;
        fx.detail.metrics = null;
        toast(`Rolled back. v${version} is live as v${out.release}.`);
        loadTab('releases');
      });
    },
    'fx-secret-delete': (target) => {
      const key = target.dataset.key;
      if (!confirmed(target, `Delete ${key}?`)) return;
      busy(target, async () => {
        refreshFn((await call(`/functions/${enc(name())}/secrets/${enc(key)}`, { method: 'DELETE' })).function);
        fx.detail.secrets = fx.detail.secrets.filter((s) => s.name !== key);
        toast(`${key} deleted`);
      });
    },
    'fx-purge': (target) => busy(target, async () => {
      await call(`/functions/${enc(name())}/purge`, { method: 'POST', body: '{}' });
      toast('Cache purged');
    }),
    'fx-delete': (target) => {
      const typed = prompt(`Type ${name()} to delete it and free the name.`);
      if (typed !== name()) return typed === null ? undefined : toast('The name didn’t match. Nothing was deleted.');
      busy(target, async () => {
        await call(`/functions/${enc(name())}`, { method: 'DELETE' });
        toast(`${name()} deleted`);
        fx.list = fx.list?.filter((f) => f.name !== name()) || null;
        fx.detail = null;
        go('#/workers');
      });
    },
  };

  clickActions['fx-token-revoke'] = (target) => {
    const id = target.dataset.id;
    if (!confirmed(target, `Revoke ${id}? CI using it stops deploying.`)) return;
    busy(target, async () => {
      await call(`/functions/${enc(name())}/tokens/${enc(id)}`, { method: 'DELETE' });
      fx.detail.tokens = fx.detail.tokens.filter((t) => t.id !== id);
      toast('Token revoked');
    });
  };

  const formActions = {
    'fx-token-create': async (form, data) => {
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        const out = await call(`/functions/${enc(name())}/tokens`, { method: 'POST', body: JSON.stringify({ label: String(data.get('label') || '').trim() || undefined }) });
        fx.detail.newToken = out.token;
        const { token, ...row } = out;
        fx.detail.tokens = [...(Array.isArray(fx.detail.tokens) ? fx.detail.tokens : []), row];
        render();
      } catch (error) {
        toast(error.message);
        button.disabled = false;
      }
    },
    'fx-secret-set': async (form, data) => {
      const key = String(data.get('key') || '').trim();
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        const out = await call(`/functions/${enc(name())}/secrets/${enc(key)}`, { method: 'PUT', body: JSON.stringify({ value: String(data.get('value') || '') }) });
        refreshFn(out.function);
        const list = (fx.detail.secrets || []).filter((s) => s.name !== key);
        fx.detail.secrets = [...list, { name: key, digest: out.secret.digest, updatedAt: new Date().toISOString() }].sort((a, b) => a.name.localeCompare(b.name));
        toast(`${key} saved`);
        render();
      } catch (error) {
        toast(error.message);
        button.disabled = false;
      }
    },
  };

  function afterRender(r) {
    if (r.view === 'workers' && !fx.list && !fx.loading && !fx.error) loadList();
    if (r.view === 'worker') {
      if (fx.detail?.name !== r.worker) loadDetail(r.worker);
      else loadTab(r.params.get('tab') || 'overview');
    }
  }

  return { listView, detailView, afterRender, clickActions, formActions, state: fx };
}
