// Lyrcloud Queues in the dashboard (#/queues): background jobs for Edge Functions. List with this month's
// messages against the plan, create, and per queue: its consumer, a test sender, and the dead-letter list
// with replay and purge. Talks to the functions API's /queues routes (api/functions/queue-service.mjs).

export function createQueuesConsole(deps) {
  const { api, base, esc, pageHead, render, toast, go, confirmed, formatDate, route } = deps;
  const q = { list: null, usage: null, plan: null, error: '', loading: false, detail: null };
  const call = (path, options = {}) => api(path, options, base);
  const enc = encodeURIComponent;
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

  const meter = (label, used, total, text) => {
    const pct = total ? Math.min(100, (used / total) * 100) : 0;
    return `<div class="stat db-meter"><span>${label}</span><strong>${text}</strong>
      <div class="db-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(0)}" aria-label="${esc(label)}"><i style="width:${pct.toFixed(1)}%" class="${pct >= 100 ? 'over' : pct >= 80 ? 'warn' : ''}"></i></div></div>`;
  };
  const consumerCell = (x) => (x.consumer
    ? `<a class="link" href="#/workers/${enc(x.consumer)}">${esc(x.consumer)}</a>${x.paused ? ' <span class="status pending">❚❚ Suspended</span>' : ''}`
    : '<span class="muted">No consumer yet</span>');
  const snippet = (name) => `{
  "queues": {
    "producers": { "JOBS": "${name}" },
    "consumers": [{ "queue": "${name}", "maxRetries": 3, "retryDelay": 30 }]
  }
}`;
  const code = `export default {
  async fetch(request, env) {
    await env.JOBS.send({ email: 'ana@example.com' });
    return new Response('queued');
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
      await sendEmail(message.body); // throw to retry
    }
  },
};`;

  // ---------------------------------------------------------------- loading

  async function loadList() {
    q.loading = true;
    try {
      const data = await call('/queues');
      Object.assign(q, { list: data.queues, usage: data.usage, plan: data.plan, error: '' });
    } catch (error) {
      q.error = error.message;
    }
    q.loading = false;
    if (['queues', 'queue'].includes(route().view)) render();
  }

  async function loadDetail(name) {
    const d = (q.detail = { name, info: null, dead: [], error: '', sending: false });
    try {
      const [info, dead] = await Promise.all([call(`/queues/${enc(name)}`), call(`/queues/${enc(name)}/dead`)]);
      d.info = info.queue;
      d.dead = dead.messages;
    } catch (error) {
      d.error = error.message;
    }
    if (q.detail === d) render();
  }

  // ---------------------------------------------------------------- list

  const features = () => `
    <section class="fx-features">
      ${[
        ['⏱', 'Nothing idle to pay for', 'No servers or pollers. A queue costs nothing until a message is sent.'],
        ['↻', 'Retries with backoff', 'Throw or call <code>message.retry()</code>; delays double each time.'],
        ['☠', 'Dead-letter list', 'Messages that keep failing are kept 14 days to inspect and replay.'],
        ['⌛', 'Delayed jobs', '<code>send(body, { delaySeconds })</code> runs work up to 12 hours later.'],
      ].map(([icon, title, text]) => `<div class="panel fx-feature"><span aria-hidden="true">${icon}</span><h3>${title}</h3><p>${text}</p></div>`).join('')}
    </section>`;

  const createForm = () => `
    <form class="db-create" data-form="q-create" autocomplete="off">
      <label class="field">New queue<input name="name" required pattern="[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?" placeholder="emails" spellcheck="false" /></label>
      <button class="btn primary" type="submit">Create queue</button>
    </form>`;

  function listView() {
    const head = pageHead('Queues', 'Background jobs for Edge Functions: send from one function, process in another, with retries and delays.', '<a class="btn" href="/developers/#queues" target="_blank" rel="noopener">Docs</a>');
    if (q.error) return `${head}<section class="panel"><p class="form-error">${esc(q.error)}</p><button class="btn" data-action="q-refresh">Try again</button></section>`;
    if (!q.list) return `${head}<section class="panel"><p class="muted">Loading your queues…</p></section>`;
    const u = q.usage;
    if (!q.list.length) {
      return `${head}
        <section class="panel empty fx-hero">
          <span class="empty-icon" aria-hidden="true">⇶</span>
          <h2>Create your first queue</h2>
          <p>Send work to a queue from any function and let another function handle it in the background: emails, webhooks, image resizing, imports. Add this to <code>lyrcloud.json</code> and deploy, or create a queue here.</p>
          <pre class="fx-logs q-code"><code>${esc(snippet('jobs'))}</code></pre>
          <pre class="fx-logs q-code"><code>${esc(code)}</code></pre>
          ${createForm()}
          <p class="muted small">Your ${esc(q.plan || 'launch')} plan includes ${u.limits.queues} queues and ${compact.format(u.limits.messages)} messages a month.</p>
        </section>
        ${features()}`;
    }
    return `${head}
      <div class="stat-grid">
        ${meter('Queues', q.list.length, u.limits.queues, `${q.list.length} <small>of ${u.limits.queues}</small>`)}
        ${meter(`Messages this month (${esc(u.month)})`, u.messages, u.limits.messages, `${compact.format(u.messages)} <small>of ${compact.format(u.limits.messages)}</small>`)}
        <div class="stat"><span>Waiting for a consumer</span><strong>${q.list.reduce((a, x) => a + x.held, 0)}</strong><small>Kept 4 days</small></div>
        <div class="stat"><span>Dead letters</span><strong>${q.list.reduce((a, x) => a + x.dead, 0)}</strong><small>Kept 14 days</small></div>
      </div>
      <section class="panel">
        <div class="table-scroll"><table class="table">
          <thead><tr><th>Name</th><th>Consumer</th><th>Sent</th><th>Waiting</th><th>Dead</th><th>Retries</th></tr></thead>
          <tbody>${q.list.map((x) => `<tr>
            <td><a class="link" href="#/queues/${enc(x.name)}"><b>${esc(x.name)}</b></a><div class="muted small">Created ${formatDate(x.createdAt)}</div></td>
            <td>${consumerCell(x)}</td>
            <td>${compact.format(x.sent)}</td>
            <td>${x.held ? `<span class="status pending">${x.held}</span>` : '<span class="muted">0</span>'}</td>
            <td>${x.dead ? `<span class="status error">${x.dead}</span>` : '<span class="muted">0</span>'}</td>
            <td>${x.maxRetries}${x.retryDelay ? ` <span class="muted small">· ${x.retryDelay}s backoff</span>` : ''}</td></tr>`).join('')}</tbody>
        </table></div>
      </section>
      <section class="panel">${createForm()}</section>`;
  }

  // ---------------------------------------------------------------- detail

  function detailView(r) {
    const d = q.detail?.name === r.queue ? q.detail : null;
    if (!d || (!d.info && !d.error)) return `${pageHead(esc(r.queue))}<section class="panel"><p class="muted">Loading…</p></section>`;
    if (d.error) return `${pageHead(esc(r.queue))}<section class="panel"><p class="form-error">${esc(d.error)}</p><a class="btn" href="#/queues">All queues</a></section>`;
    const x = d.info;
    const show = (m) => (m.contentType === 'json' ? JSON.stringify(m.body) : m.contentType === 'bytes' ? `${m.body.length} base64 characters` : String(m.body));
    const noConsumer = !x.consumer ? `<div class="announcement" role="status"><b>No consumer</b> Messages wait here (up to 4 days) until a function lists <code>${esc(x.name)}</code> in <code>"queues.consumers"</code> and is deployed.</div>` : '';
    const paused = x.paused ? `<div class="announcement" role="status"><b>Suspended</b> ${esc(x.consumer)} is suspended, so messages wait. <a class="link" href="#/workers/${enc(x.consumer)}">Resume it</a> to deliver them.</div>` : '';
    return `
      <p class="fx-crumb"><a class="link" href="#/queues">Queues</a> / ${esc(x.name)}</p>
      ${pageHead(esc(x.name), `Created ${formatDate(x.createdAt)} · ${x.maxRetries} retr${x.maxRetries === 1 ? 'y' : 'ies'}${x.retryDelay ? `, backoff from ${x.retryDelay}s` : ''}`)}
      ${noConsumer}${paused}
      <div class="stat-grid">
        <div class="stat"><span>Consumer</span><strong>${consumerCell(x)}</strong></div>
        <div class="stat"><span>Sent</span><strong>${compact.format(x.sent)}</strong></div>
        <div class="stat"><span>Waiting</span><strong>${x.held}</strong></div>
        <div class="stat"><span>Dead letters</span><strong>${x.dead}</strong></div>
      </div>
      <section class="panel">
        <h2>Send a test message</h2>
        <form data-form="q-send" class="stack" autocomplete="off">
          <label class="field">Body <span class="muted small">(JSON, or plain text)</span><textarea name="body" rows="4" class="mono" spellcheck="false">{ "hello": "world" }</textarea></label>
          <div class="row"><label class="field">Delay (seconds)<input name="delay" type="number" min="0" max="43200" value="0" /></label>
          <button class="btn primary" type="submit">Send</button></div>
        </form>
      </section>
      <section class="panel">
        <div class="row" style="justify-content:space-between;align-items:center">
          <h2>Dead letters</h2>
          ${d.dead.length ? '<div class="row"><button class="btn small" data-action="q-replay">Replay all</button> <button class="btn small danger" data-action="q-purge">Purge</button></div>' : ''}
        </div>
        ${d.dead.length ? `<div class="table-scroll"><table class="table">
          <thead><tr><th>Failed</th><th>Tries</th><th>Body</th><th>Error</th></tr></thead>
          <tbody>${d.dead.map((m) => `<tr><td>${formatDate(m.failedAt)}</td><td>${m.attempts}</td><td class="mono">${esc(show(m).slice(0, 160))}</td><td class="mono small">${esc((m.error || '').split('\n')[0].slice(0, 160))}</td></tr>`).join('')}</tbody>
        </table></div>` : '<p class="muted">None. Messages that fail every retry show up here for 14 days.</p>'}
      </section>
      <section class="panel">
        <h2>Use it</h2>
        <p class="muted">In <code>lyrcloud.json</code>:</p>
        <pre class="fx-logs q-code"><code>${esc(snippet(x.name))}</code></pre>
        <p class="muted small">Then <code>await env.JOBS.send(body)</code> in any function, and export <code>queue(batch, env)</code> from the consumer. Delivery is at least once, so make handlers safe to run twice.</p>
      </section>
      <section class="panel">
        <h2>Delete queue</h2>
        <p class="muted">${x.consumer ? `Remove it from ${esc(x.consumer)}’s <code>"queues.consumers"</code> and deploy first.` : 'Drops the queue and any messages waiting in it.'}</p>
        <button class="btn danger" data-action="q-delete" ${x.consumer ? 'disabled' : ''}>Delete ${esc(x.name)}</button>
      </section>`;
  }

  // ---------------------------------------------------------------- actions

  const reloadDetail = () => loadDetail(q.detail.name);
  const clickActions = {
    'q-refresh': () => {
      q.list = null;
      q.error = '';
      render();
      loadList();
    },
    'q-replay': async (target) => {
      target.disabled = true;
      try {
        const out = await call(`/queues/${enc(q.detail.name)}/replay`, { method: 'POST' });
        toast(`Sent ${out.replayed} message${out.replayed === 1 ? '' : 's'} again`);
        q.list = null;
        await reloadDetail();
      } catch (error) {
        target.disabled = false;
        toast(error.message);
      }
    },
    'q-purge': async (target) => {
      if (!confirmed(target, 'Drop every dead letter in this queue?')) return;
      target.disabled = true;
      try {
        const out = await call(`/queues/${enc(q.detail.name)}/dead`, { method: 'DELETE' });
        toast(`Dropped ${out.purged} dead letter${out.purged === 1 ? '' : 's'}`);
        q.list = null;
        await reloadDetail();
      } catch (error) {
        target.disabled = false;
        toast(error.message);
      }
    },
    'q-delete': async (target) => {
      const name = q.detail.name;
      if (!confirmed(target, `Delete ${name} and any messages waiting in it?`)) return;
      target.disabled = true;
      try {
        await call(`/queues/${enc(name)}`, { method: 'DELETE' });
        toast(`${name} deleted`);
        q.detail = null;
        q.list = null;
        go('#/queues');
      } catch (error) {
        target.disabled = false;
        toast(error.message);
      }
    },
  };

  const formActions = {
    'q-create': async (form, data) => {
      const name = String(data.get('name') || '').trim();
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        await call(`/queues/${enc(name)}`, { method: 'PUT' });
        toast(`Created ${name}`);
        q.list = null;
        go(`#/queues/${enc(name)}`);
      } catch (error) {
        toast(error.message);
        button.disabled = false;
      }
    },
    'q-send': async (form, data) => {
      const text = String(data.get('body') || '');
      let message;
      try {
        message = { body: JSON.parse(text), contentType: 'json' };
      } catch {
        message = { body: text, contentType: 'text' };
      }
      const delay = Number(data.get('delay') || 0);
      if (delay) message.delaySeconds = delay;
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        await call(`/queues/${enc(q.detail.name)}/messages`, { method: 'POST', body: JSON.stringify({ messages: [message] }) });
        toast(delay ? `Queued; it’s delivered in ${delay}s` : 'Queued');
        q.list = null;
        await reloadDetail();
      } catch (error) {
        toast(error.message);
        button.disabled = false;
      }
    },
  };

  function afterRender(r) {
    if (r.view === 'queues' && !q.list && !q.loading && !q.error) loadList();
    if (r.view === 'queue' && q.detail?.name !== r.queue) loadDetail(r.queue);
  }

  return { listView, detailView, afterRender, clickActions, formActions, state: q };
}
