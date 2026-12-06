// Lyrcloud Workflows in the dashboard: #/workflows (workflows, the functions that run them, this month's
// steps against the plan) and #/workflows/<name>[/<instance>] (instances, a step timeline, start, send an
// event, terminate, resume). Talks to the functions API's /workflows routes (api/functions/workflow-service.mjs).

export function createWorkflowsConsole(deps) {
  const { api, base, esc, pageHead, render, toast, confirmed, formatDate, route, go } = deps;
  const w = { data: null, error: '', loading: false, detail: {}, instance: {} };
  const call = (path, options = {}) => api(path, options, base);
  const enc = encodeURIComponent;
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
  const STATUS = { complete: 'ok', running: 'pending', sleeping: 'pending', waiting: 'pending', queued: 'pending', errored: 'error', paused: 'error', terminated: '' };
  const badge = (status) => `<span class="status ${STATUS[status] ?? ''}">${esc(status)}</span>`;
  const short = (value, n = 80) => {
    if (value === null || value === undefined) return '';
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text.length > n ? `${text.slice(0, n)}…` : text;
  };

  const meter = (label, used, total, text) => {
    const pct = total ? Math.min(100, (used / total) * 100) : 0;
    return `<div class="stat db-meter"><span>${label}</span><strong>${text}</strong>
      <div class="db-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(0)}" aria-label="${esc(label)}"><i style="width:${pct.toFixed(1)}%" class="${pct >= 100 ? 'over' : pct >= 80 ? 'warn' : ''}"></i></div></div>`;
  };

  async function loadList() {
    w.loading = true;
    try {
      w.data = await call('/workflows');
      w.error = '';
    } catch (error) {
      w.error = error.message;
    }
    w.loading = false;
    if (route().view === 'workflows') render();
  }
  async function loadDetail(name) {
    w.detail[name] = { loading: true };
    try {
      w.detail[name] = await call(`/workflows/${enc(name)}`);
    } catch (error) {
      w.detail[name] = { error: error.message };
    }
    if (route().workflow === name) render();
  }
  async function loadInstance(name, id) {
    const k = `${name}/${id}`;
    w.instance[k] = { loading: true };
    try {
      w.instance[k] = (await call(`/workflows/${enc(name)}/instances/${enc(id)}`)).instance;
    } catch (error) {
      w.instance[k] = { error: error.message };
    }
    if (route().workflow === name) render();
  }

  const example = `// lyrcloud.json: "workflows": { "ORDERS": "orders" }
export default {
  async fetch(request, env) {
    const run = await env.ORDERS.create({ params: { orderId: 42 } });
    return Response.json({ id: run.id });
  },
  workflows: {
    async orders(event, step, env) {
      const order = await step.do('load order', () => getOrder(event.payload.orderId));
      await step.do('charge', { retries: { limit: 5, delay: '30 seconds' } }, () => charge(order));
      await step.sleep('wait for the warehouse', '2 hours');
      const shipped = await step.waitForEvent('shipped', { type: 'shipped', timeout: '7 days' });
      return { tracking: shipped.payload.tracking };
    },
  },
};`;

  function listView() {
    const head = pageHead('Workflows', 'Durable multi-step jobs that retry, sleep for days and wait for events, without a server running in between.', '<a class="btn" href="/developers/#workflows" target="_blank" rel="noopener">Docs</a>');
    if (w.error) return `${head}<section class="panel"><p class="form-error">${esc(w.error)}</p><button class="btn" data-action="wf-refresh">Try again</button></section>`;
    if (!w.data) return `${head}<section class="panel"><p class="muted">Loading…</p></section>`;
    const { workflows, usage } = w.data;
    const l = usage.limits;
    if (!workflows.length) {
      return `${head}
        <section class="panel empty fx-hero">
          <span class="empty-icon" aria-hidden="true">⤳</span>
          <h2>Write your first workflow</h2>
          <p>Add <code>"workflows"</code> to an Edge Function’s lyrcloud.json, export the steps, and deploy. Each step’s result is saved, so a workflow picks up where it left off after a sleep, a retry or a crash.</p>
          <pre class="fx-logs" style="text-align:left"><code>${esc(example)}</code></pre>
          <p class="muted small">Your plan includes ${l.workflows} workflows and ${compact.format(l.steps)} steps a month. Past that, $2 per 100,000 steps from credit.</p>
        </section>
        <section class="fx-features">
          ${[
            ['↻', 'Retries built in', 'Each step retries with backoff, then hands the error to your code.'],
            ['⏾', 'Sleep for days', '<code>step.sleep(\'3 days\')</code> costs nothing while it waits.'],
            ['⇢', 'Wait for events', 'Pause until a payment, an approval or a webhook arrives, with a timeout.'],
            ['⧉', 'See every step', 'Inputs, results, errors and attempts for every instance, here and in the CLI.'],
          ].map(([icon, title, text]) => `<div class="panel fx-feature"><span aria-hidden="true">${icon}</span><h3>${title}</h3><p>${text}</p></div>`).join('')}
        </section>`;
    }
    return `${head}
      <div class="stat-grid">
        ${meter('Workflows', workflows.length, l.workflows, `${workflows.length} <small>of ${l.workflows}</small>`)}
        ${meter(`Steps (${esc(usage.month)})`, usage.steps, l.steps, `${compact.format(usage.steps)} <small>of ${compact.format(l.steps)}</small>`)}
        <div class="stat"><span>Instances started</span><strong>${compact.format(usage.instances)}</strong></div>
      </div>
      <section class="panel">
        <div class="table-scroll"><table class="table"><thead><tr><th>Workflow</th><th>Runs in</th><th>Created</th></tr></thead>
        <tbody>${workflows.map((f) => `<tr><td><a class="link mono" href="#/workflows/${enc(f.name)}">${esc(f.name)}</a></td>
          <td>${f.fn ? `<a class="link" href="#/workers/${enc(f.fn)}">${esc(f.fn)}</a>` : '<span class="form-error">No function</span>'}</td><td>${formatDate(f.createdAt)}</td></tr>`).join('')}</tbody></table></div>
        ${usage.chargedCents ? `<p class="muted small">$${(usage.chargedCents / 100).toFixed(2)} from credit this month for steps past the plan.</p>` : ''}
      </section>`;
  }

  function stepTimeline(inst) {
    if (!inst.stepLog?.length) return '<p class="muted">No steps yet.</p>';
    const mark = { done: '✓', failed: '✕', retrying: '↻', sleeping: '⏾', waiting: '⇢', running: '…' };
    return `<ol class="wf-steps">${inst.stepLog.map((s) => `<li class="wf-step ${esc(s.status)}">
      <span class="wf-mark" aria-hidden="true">${mark[s.status] || '•'}</span>
      <div><b>${esc(s.step)}</b> <span class="muted small">${esc(s.status)}${s.attempts > 1 ? ` · ${s.attempts} attempts` : ''}${s.at ? ` · ${formatDate(s.at)}` : ''}</span>
      ${s.error ? `<div class="form-error small">${esc(short(s.error, 300))}</div>` : s.result !== undefined && s.result !== null ? `<div class="mono small muted">${esc(short(s.result, 300))}</div>` : ''}</div></li>`).join('')}</ol>`;
  }

  function instancePanel(name, id) {
    const inst = w.instance[`${name}/${id}`];
    if (!inst || inst.loading) return '<section class="panel"><p class="muted">Loading…</p></section>';
    if (inst.error) return `<section class="panel"><p class="form-error">${esc(inst.error)}</p></section>`;
    const active = ['queued', 'running', 'sleeping', 'waiting', 'paused'].includes(inst.status);
    return `
      <section class="panel">
        <div class="row" style="justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
          <div><h2 style="margin:0" class="mono">${esc(inst.id)}</h2>
          <p class="muted small" style="margin:4px 0 0">${badge(inst.status)} started ${formatDate(inst.createdAt)}${inst.waitingFor ? ` · waiting for <b>${esc(inst.waitingFor)}</b> until ${formatDate(inst.wakeAt)}` : inst.wakeAt ? ` · wakes ${formatDate(inst.wakeAt)}` : ''}</p></div>
          <div class="row">
            <button class="btn small" data-action="wf-instance-refresh" data-workflow="${esc(name)}" data-id="${esc(inst.id)}">Refresh</button>
            ${inst.status === 'paused' ? `<button class="btn small" data-action="wf-resume" data-workflow="${esc(name)}" data-id="${esc(inst.id)}">Resume</button>` : ''}
            ${active ? `<button class="btn small danger" data-action="wf-terminate" data-workflow="${esc(name)}" data-id="${esc(inst.id)}">Terminate</button>` : ''}
          </div>
        </div>
        ${inst.reason ? `<p class="form-error">${esc(inst.reason)}</p>` : ''}
        ${inst.params !== null ? `<p class="small"><span class="muted">Params</span> <code>${esc(short(inst.params, 400))}</code></p>` : ''}
        ${stepTimeline(inst)}
        ${inst.status === 'complete' ? `<p><span class="status ok">Output</span> <code>${esc(short(inst.output, 600))}</code></p>` : ''}
        ${inst.error ? `<p class="form-error">${esc(inst.error)}</p>` : ''}
        ${active ? `
        <form data-form="wf-event" data-workflow="${esc(name)}" data-id="${esc(inst.id)}" class="row" style="gap:8px;flex-wrap:wrap;margin-top:12px" autocomplete="off">
          <label class="field">Event type<input name="type" required value="${esc(inst.waitingFor || '')}" placeholder="payment" /></label>
          <label class="field" style="flex:1;min-width:200px">Payload (JSON)<input name="payload" placeholder='{"amount": 10}' /></label>
          <button class="btn" type="submit">Send event</button>
        </form>` : ''}
      </section>`;
  }

  function detailView(r) {
    const name = r.workflow;
    const d = w.detail[name];
    const head = pageHead(esc(name), 'Workflow instances', '<a class="btn" href="#/workflows">All workflows</a>');
    if (!d || d.loading) return `${head}<section class="panel"><p class="muted">Loading…</p></section>`;
    if (d.error) return `${head}<section class="panel"><p class="form-error">${esc(d.error)}</p></section>`;
    const selected = r.instance;
    return `${head}
      <section class="panel">
        <p class="muted small">Runs in ${d.workflow.fn ? `<a class="link" href="#/workers/${enc(d.workflow.fn)}">${esc(d.workflow.fn)}</a>` : '<span class="form-error">no function: deploy one with "workflows" in its lyrcloud.json</span>'}.</p>
        <form data-form="wf-start" data-workflow="${esc(name)}" class="row" style="gap:8px;flex-wrap:wrap" autocomplete="off">
          <label class="field">Instance id (optional)<input name="id" pattern="[A-Za-z0-9_\\-]{1,64}" placeholder="order-42" /></label>
          <label class="field" style="flex:1;min-width:220px">Params (JSON)<input name="params" placeholder='{"orderId": 42}' /></label>
          <button class="btn primary" type="submit"${d.workflow.fn ? '' : ' disabled'}>Start</button>
        </form>
      </section>
      ${selected ? instancePanel(name, selected) : ''}
      <section class="panel">
        <div class="row" style="justify-content:space-between;align-items:center"><h2 style="margin:0">Latest instances</h2><button class="btn small" data-action="wf-detail-refresh" data-workflow="${esc(name)}">Refresh</button></div>
        ${d.instances.length ? `<div class="table-scroll"><table class="table"><thead><tr><th>Instance</th><th>Status</th><th>Steps</th><th>Started</th><th></th></tr></thead>
        <tbody>${d.instances.map((i) => `<tr${i.id === selected ? ' class="selected"' : ''}><td><a class="link mono" href="#/workflows/${enc(name)}/${enc(i.id)}">${esc(i.id)}</a></td><td>${badge(i.status)}</td>
          <td>${i.steps}</td><td>${formatDate(i.createdAt)}</td><td class="muted small">${i.waitingFor ? `waits for ${esc(i.waitingFor)}` : i.error ? esc(short(i.error, 60)) : ''}</td></tr>`).join('')}</tbody></table></div>`
          : '<p class="muted">No instances yet. Start one above, from your function with <code>env.BINDING.create()</code>, or with <code>lyrcloud workflows start</code>.</p>'}
      </section>`;
  }

  const parseJsonField = (text) => {
    if (!text.trim()) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('That isn’t valid JSON.');
    }
  };
  const refreshAll = async (name, id) => {
    await loadDetail(name);
    if (id) await loadInstance(name, id);
  };

  const clickActions = {
    'wf-refresh': () => {
      w.data = null;
      w.error = '';
      render();
      loadList();
    },
    'wf-detail-refresh': (t) => loadDetail(t.dataset.workflow),
    'wf-instance-refresh': (t) => refreshAll(t.dataset.workflow, t.dataset.id),
    'wf-terminate': async (t) => {
      if (!confirmed(t, `Terminate ${t.dataset.id}? It stops for good.`)) return;
      try {
        await call(`/workflows/${enc(t.dataset.workflow)}/instances/${enc(t.dataset.id)}/terminate`, { method: 'POST' });
        toast('Terminated');
      } catch (error) {
        toast(error.message);
      }
      refreshAll(t.dataset.workflow, t.dataset.id);
    },
    'wf-resume': async (t) => {
      try {
        await call(`/workflows/${enc(t.dataset.workflow)}/instances/${enc(t.dataset.id)}/resume`, { method: 'POST' });
        toast('Resumed');
      } catch (error) {
        toast(error.message);
      }
      refreshAll(t.dataset.workflow, t.dataset.id);
    },
  };

  const formActions = {
    'wf-start': async (form, data) => {
      const name = form.dataset.workflow;
      try {
        const body = { id: String(data.get('id') || '').trim() || undefined, params: parseJsonField(String(data.get('params') || '')) };
        const out = await call(`/workflows/${enc(name)}/instances`, { method: 'POST', body: JSON.stringify(body) });
        toast(`Started ${out.id}`);
        go(`#/workflows/${enc(name)}/${enc(out.id)}`);
        setTimeout(() => refreshAll(name, out.id), 2500);
      } catch (error) {
        toast(error.message);
      }
    },
    'wf-event': async (form, data) => {
      const name = form.dataset.workflow;
      const id = form.dataset.id;
      try {
        await call(`/workflows/${enc(name)}/instances/${enc(id)}/events`, { method: 'POST', body: JSON.stringify({ type: String(data.get('type')), payload: parseJsonField(String(data.get('payload') || '')) }) });
        toast('Event sent');
        setTimeout(() => refreshAll(name, id), 2500);
      } catch (error) {
        toast(error.message);
      }
    },
  };

  function afterRender(r) {
    if (r.view === 'workflows' && !w.data && !w.loading && !w.error) loadList();
    if (r.view === 'workflow') {
      if (!w.detail[r.workflow]) loadDetail(r.workflow);
      if (r.instance && !w.instance[`${r.workflow}/${r.instance}`]) loadInstance(r.workflow, r.instance);
    }
  }

  return { listView, detailView, afterRender, clickActions, formActions, state: w };
}
