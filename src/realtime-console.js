// Lyrcloud Realtime in the dashboard (#/realtime): the WebSocket URL, open connections, busy channels and
// this month's messages and connection-minutes against the plan, plus a live tester that connects from
// this browser with /realtime.js. Talks to the functions API's /realtime routes (api/functions/realtime-service.mjs).

export function createRealtimeConsole(deps) {
  const { api, base, esc, pageHead, render, toast, formatDate, route } = deps;
  const r = { data: null, error: '', loading: false, client: null, channel: 'room-1', status: 'closed', log: [] };
  const call = (path, options = {}) => api(path, options, base);
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

  const meter = (label, used, total, text) => {
    const pct = total ? Math.min(100, (used / total) * 100) : 0;
    return `<div class="stat db-meter"><span>${label}</span><strong>${text}</strong>
      <div class="db-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(0)}" aria-label="${esc(label)}"><i style="width:${pct.toFixed(1)}%" class="${pct >= 100 ? 'over' : pct >= 80 ? 'warn' : ''}"></i></div></div>`;
  };

  async function load() {
    r.loading = true;
    try {
      r.data = await call('/realtime');
      r.error = '';
    } catch (error) {
      r.error = error.message;
    }
    r.loading = false;
    if (route().view === 'realtime') render();
  }

  // /realtime.js is the same client customers use; load it once.
  let clientScript;
  const loadClient = () => (clientScript ??= new Promise((resolve, reject) => {
    if (window.LyrRealtime) return resolve(window.LyrRealtime);
    const tag = document.createElement('script');
    tag.src = '/realtime.js';
    tag.onload = () => resolve(window.LyrRealtime);
    tag.onerror = () => {
      clientScript = null;
      reject(new Error('Couldn’t load the realtime client.'));
    };
    document.head.append(tag);
  }));

  const time = (iso) => new Date(iso || Date.now()).toLocaleTimeString();
  const logLine = (entry) => `<li><span class="muted small mono">${esc(time(entry.at))}</span> ${entry.kind === 'message'
    ? `<b>${esc(entry.from || 'server')}</b> <code>${esc(typeof entry.data === 'string' ? entry.data : JSON.stringify(entry.data))}</code>`
    : `<span class="muted">${esc(entry.text)}</span>`}</li>`;
  function addLog(entry) {
    r.log.push({ at: new Date().toISOString(), ...entry });
    if (r.log.length > 200) r.log.shift();
    const list = document.getElementById('rt-log');
    if (list) {
      list.insertAdjacentHTML('beforeend', logLine(r.log.at(-1)));
      list.scrollTop = list.scrollHeight;
    }
  }

  async function connect(channel) {
    disconnect();
    r.channel = channel;
    r.log = [];
    const LyrRealtime = await loadClient();
    const client = new LyrRealtime({ auth: () => call('/realtime/token', { method: 'POST', body: JSON.stringify({ user: 'dashboard', channels: [channel], publish: true, presence: true, ttl: 3600 }) }) });
    r.client = client;
    client.on('status', (status) => {
      if (r.client !== client) return;
      r.status = status;
      addLog({ kind: 'note', text: status === 'open' ? `Connected. Listening to ${channel}.` : status });
      const badge = document.getElementById('rt-status');
      if (badge) badge.outerHTML = statusBadge();
    });
    client.on('join', (e) => addLog({ kind: 'note', text: `${e.user} joined` }));
    client.on('leave', (e) => addLog({ kind: 'note', text: `${e.user} left` }));
    client.on('error', (err) => addLog({ kind: 'note', text: err.message }));
    client.subscribe(channel, (data, message) => addLog({ kind: 'message', data, from: message.from, at: message.at }));
    render();
  }

  function disconnect() {
    if (r.client) r.client.close();
    r.client = null;
    r.status = 'closed';
  }

  const statusBadge = () => `<span id="rt-status" class="status ${r.status === 'open' ? 'ok' : r.status === 'connecting' ? 'pending' : ''}">${r.status === 'open' ? '● Connected' : r.status === 'connecting' ? '◌ Connecting' : 'Not connected'}</span>`;

  const example = `// lyrcloud.json: "realtime": "REALTIME"
// 1. Your function gives each signed-in browser a token
const { url, token } = await env.REALTIME.token({
  user: session.userId, channels: ['room-*'], publish: true, presence: true,
});

// 2. The browser connects (https://www.lyrcloud.com/realtime.js)
const rt = new LyrRealtime({ auth: () => fetch('/realtime-token').then((r) => r.json()) });
rt.subscribe('room-1', (data, msg) => show(msg.from, data));

// 3. Send from anywhere: the browser or your function
await env.REALTIME.publish('room-1', { text: 'Order shipped' });`;

  function tester() {
    const live = r.client !== null;
    return `
      <section class="panel">
        <div class="row" style="justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
          <h2 style="margin:0">Try it live</h2>${statusBadge()}
        </div>
        <p class="muted small">Connect this browser to a channel, then send from here, from <code>lyrcloud realtime publish ${esc(r.channel)} hello</code>, or from your function. Open this page in a second tab to see presence.</p>
        <form data-form="rt-connect" class="row" style="gap:8px;flex-wrap:wrap" autocomplete="off">
          <label class="field">Channel<input name="channel" required value="${esc(r.channel)}" pattern="[A-Za-z0-9_][A-Za-z0-9_:.@=\\-]{0,127}" spellcheck="false" /></label>
          <button class="btn ${live ? '' : 'primary'}" type="submit">${live ? 'Switch channel' : 'Connect'}</button>
          ${live ? '<button class="btn" type="button" data-action="rt-who">Who’s here</button><button class="btn danger" type="button" data-action="rt-disconnect">Disconnect</button>' : ''}
        </form>
        ${live ? `
        <ul id="rt-log" class="rt-log" aria-live="polite">${r.log.map(logLine).join('')}</ul>
        <form data-form="rt-send" class="row" style="gap:8px" autocomplete="off">
          <label class="field" style="flex:1">Message<input name="text" required placeholder='hello, or JSON like {"text":"hi"}' /></label>
          <button class="btn primary" type="submit">Send</button>
        </form>` : ''}
      </section>`;
  }

  function view() {
    const head = pageHead('Realtime', 'WebSocket channels for chat, live dashboards, notifications and multiplayer. Pay only for messages and connected time.', '<a class="btn" href="/developers/#realtime" target="_blank" rel="noopener">Docs</a>');
    if (r.error) return `${head}<section class="panel"><p class="form-error">${esc(r.error)}</p><button class="btn" data-action="rt-refresh">Try again</button></section>`;
    if (!r.data) return `${head}<section class="panel"><p class="muted">Loading…</p></section>`;
    const { url, connections, channels, usage } = r.data;
    const l = usage.limits;
    return `${head}
      ${usage.blocked ? '<section class="panel"><p class="form-error">New connections are paused: this month’s plan is used up and your Lyrcloud credit ran out. Add credit to start again.</p></section>' : ''}
      <div class="stat-grid">
        ${meter('Open connections', connections, l.connections, `${connections} <small>of ${compact.format(l.connections)}</small>`)}
        ${meter(`Messages (${esc(usage.month)})`, usage.messages, l.messages, `${compact.format(usage.messages)} <small>of ${compact.format(l.messages)}</small>`)}
        ${meter('Connection-minutes', usage.minutes, l.minutes, `${compact.format(usage.minutes)} <small>of ${compact.format(l.minutes)}</small>`)}
      </div>
      <section class="panel">
        <div class="row" style="justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
          <h2 style="margin:0">Channels</h2>
          <button class="btn small" data-action="rt-refresh">Refresh</button>
        </div>
        <p class="muted small">WebSocket URL <code class="mono">${esc(url)}</code>. Browsers connect with a token from your function.</p>
        ${channels.length ? `<div class="table-scroll"><table class="table"><thead><tr><th>Channel</th><th>Connections</th></tr></thead>
          <tbody>${channels.map((c) => `<tr><td class="mono">${esc(c.channel)}</td><td>${c.connections}</td></tr>`).join('')}</tbody></table></div>`
          : '<p class="muted">No one is connected right now.</p>'}
        ${usage.chargedCents ? `<p class="muted small">$${(usage.chargedCents / 100).toFixed(2)} from credit this month for use past the plan.</p>` : ''}
      </section>
      ${tester()}
      <section class="panel">
        <h2>Add it to your app</h2>
        <pre class="fx-logs"><code>${esc(example)}</code></pre>
        <p class="muted small">Past the plan: $1.50 per million messages and $0.50 per million connection-minutes from Lyrcloud credit. Keep-alives are free. Checked ${formatDate(new Date().toISOString())}.</p>
      </section>`;
  }

  const clickActions = {
    'rt-refresh': () => {
      r.error = '';
      load();
    },
    'rt-disconnect': () => {
      disconnect();
      render();
    },
    'rt-who': async () => {
      try {
        const out = await call(`/realtime/channels/${encodeURIComponent(r.channel)}`);
        addLog({ kind: 'note', text: `${out.connections} connected: ${out.members.map((m) => m.user).join(', ') || 'no named users'}` });
      } catch (error) {
        toast(error.message);
      }
    },
  };

  const formActions = {
    'rt-connect': async (form, data) => {
      const channel = String(data.get('channel') || '').trim();
      try {
        await connect(channel);
      } catch (error) {
        toast(error.message);
      }
    },
    'rt-send': async (form, data) => {
      const text = String(data.get('text') || '');
      let payload = text;
      try {
        payload = JSON.parse(text);
      } catch {
        // plain text
      }
      try {
        await r.client.publish(r.channel, payload);
        form.reset();
      } catch (error) {
        toast(error.message);
      }
    },
  };

  function afterRender(current) {
    if (current.view === 'realtime' && !r.data && !r.loading && !r.error) load();
    if (current.view !== 'realtime' && r.client) disconnect();
  }

  return { view, afterRender, clickActions, formActions, state: r };
}
