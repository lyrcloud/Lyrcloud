// Lyrcloud Email sending in the dashboard (#/email): sending domains with the DNS records that prove them,
// this month's and today's emails against the plan, a pause banner, and a test sender. Talks to the
// functions API's /email routes (api/functions/email-service.mjs).

export function createEmailConsole(deps) {
  const { api, base, esc, pageHead, render, toast, confirmed, formatDate, route } = deps;
  const e = { data: null, error: '', loading: false, open: null };
  const call = (path, options = {}) => api(path, options, base);
  const enc = encodeURIComponent;
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
  const money = (cents) => `$${(cents / 100).toFixed(2)}`;

  const STATUS = { verified: ['ok', '● Verified'], pending: ['pending', '◌ Waiting for DNS'], failed: ['error', '✕ Records not found'] };
  const statusPill = (status) => {
    const [cls, label] = STATUS[status] || ['pending', esc(status)];
    return `<span class="status ${cls}">${label}</span>`;
  };
  const meter = (label, used, total, text) => {
    const pct = total ? Math.min(100, (used / total) * 100) : 0;
    return `<div class="stat db-meter"><span>${label}</span><strong>${text}</strong>
      <div class="db-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(0)}" aria-label="${esc(label)}"><i style="width:${pct.toFixed(1)}%" class="${pct >= 100 ? 'over' : pct >= 80 ? 'warn' : ''}"></i></div></div>`;
  };
  const copy = (text) => `<button class="fx-cmd" data-action="fx-copy" data-text="${esc(text)}" title="Copy"><code>${esc(text)}</code><span aria-hidden="true">⧉</span></button>`;

  async function load() {
    e.loading = true;
    try {
      e.data = await call('/email');
      e.error = '';
    } catch (error) {
      e.error = error.message;
    }
    e.loading = false;
    if (route().view === 'email') render();
  }

  const example = (domain) => `// lyrcloud.json: "email": "EMAIL"
await env.EMAIL.send({
  from: 'Shop <orders@${domain}>',
  to: 'ana@example.com',
  subject: 'Your order',
  text: 'Thanks! It ships tomorrow.',
});`;

  function domainRow(d) {
    const open = e.open === d.domain || d.status !== 'verified';
    const records = `
      <p class="muted small">${d.dnsManaged ? 'These records were added to your Lyrcloud DNS zone for you.' : 'Add these records at your DNS provider. SES usually sees them within a few minutes.'}</p>
      <div class="table-scroll"><table class="table">
        <thead><tr><th>Type</th><th>Name</th><th>Value</th></tr></thead>
        <tbody>${d.records.map((r) => `<tr><td>${r.type}${r.optional ? ' <span class="muted small">recommended</span>' : ''}</td><td>${copy(r.name)}</td><td>${copy(r.value)}</td></tr>`).join('')}</tbody>
      </table></div>`;
    return `
      <section class="panel">
        <div class="row" style="justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
          <div><h2 style="margin:0">${esc(d.domain)} ${statusPill(d.status)}</h2><p class="muted small" style="margin:4px 0 0">Added ${formatDate(d.createdAt)}${d.dnsManaged ? ' · DNS on Lyrcloud' : ''}</p></div>
          <div class="row">
            ${d.status !== 'verified' ? `<button class="btn small" data-action="email-check" data-domain="${esc(d.domain)}">Check again</button>` : `<button class="btn small" data-action="email-toggle" data-domain="${esc(d.domain)}">${open ? 'Hide' : 'DNS records'}</button>`}
            <button class="btn small danger" data-action="email-remove" data-domain="${esc(d.domain)}">Remove</button>
          </div>
        </div>
        ${open ? records : ''}
      </section>`;
  }

  function view() {
    const head = pageHead('Email', 'Send email from your own domain: receipts, sign-in links and notifications, from Edge Functions or the API.', '<a class="btn" href="/developers/#email" target="_blank" rel="noopener">Docs</a>');
    if (e.error) return `${head}<section class="panel"><p class="form-error">${esc(e.error)}</p><button class="btn" data-action="email-refresh">Try again</button></section>`;
    if (!e.data) return `${head}<section class="panel"><p class="muted">Loading…</p></section>`;
    const { domains, usage, paused } = e.data;
    const l = usage.limits;
    const add = `
      <form class="db-create" data-form="email-add" autocomplete="off">
        <label class="field">Sending domain<input name="domain" required placeholder="example.com" spellcheck="false" /></label>
        <button class="btn primary" type="submit">Add domain</button>
      </form>`;
    const pausedBanner = paused ? `<div class="announcement fx-error" role="alert"><b>Sending paused</b> ${esc(paused.reason)} Contact support to start again.</div>` : '';
    if (!domains.length) {
      return `${head}${pausedBanner}
        <section class="panel empty fx-hero">
          <span class="empty-icon" aria-hidden="true">✉</span>
          <h2>Add a sending domain</h2>
          <p>Prove you own a domain with three DNS records (added for you when it’s on Lyrcloud DNS), then send from any address at it.</p>
          ${add}
          <p class="muted small">Your ${esc(e.data.plan || 'launch')} plan includes ${l.domains} domains and ${compact.format(l.monthly)} emails a month (${compact.format(l.daily)} a day). Past that, $1 per 1,000 from Lyrcloud credit.</p>
        </section>
        <section class="fx-features">
          ${[
            ['✓', 'Your domain, signed', 'DKIM-signed mail from your own address, so it lands in the inbox, not spam.'],
            ['{}', 'One line in a function', '<code>env.EMAIL.send({ from, to, subject, html })</code>, or the API and CLI.'],
            ['🛡', 'Reputation guard', 'Bounces and spam reports are tracked, and bad addresses are suppressed automatically.'],
            ['$', 'Pay as you send', 'Included in every plan; past it, $1 per 1,000 emails from credit.'],
          ].map(([icon, title, text]) => `<div class="panel fx-feature"><span aria-hidden="true">${icon}</span><h3>${title}</h3><p>${text}</p></div>`).join('')}
        </section>`;
    }
    const verified = domains.find((d) => d.status === 'verified');
    const test = verified ? `
      <section class="panel">
        <h2>Send a test email</h2>
        <form data-form="email-send" class="stack" autocomplete="off">
          <div class="row" style="gap:12px;flex-wrap:wrap">
            <label class="field">From<input name="from" required value="hello@${esc(verified.domain)}" /></label>
            <label class="field">To<input name="to" type="email" required placeholder="you@example.com" /></label>
          </div>
          <label class="field">Subject<input name="subject" required value="Hello from Lyrcloud" /></label>
          <label class="field">Message<textarea name="text" rows="3">It works!</textarea></label>
          <button class="btn primary" type="submit">Send</button>
        </form>
      </section>
      <section class="panel"><h2>In an Edge Function</h2><pre class="fx-logs"><code>${esc(example(verified.domain))}</code></pre></section>` : '';
    return `${head}${pausedBanner}
      <div class="stat-grid">
        ${meter(`Emails this month (${esc(usage.month)})`, usage.sent, l.monthly, `${compact.format(usage.sent)} <small>of ${compact.format(l.monthly)}</small>`)}
        ${meter('Today', usage.today, l.daily, `${compact.format(usage.today)} <small>of ${compact.format(l.daily)}</small>`)}
        <div class="stat"><span>Bounces · spam reports</span><strong>${usage.bounced} · ${usage.complained}</strong><small>Sending pauses past 5% · 0.3%</small></div>
        <div class="stat"><span>Past the allowance</span><strong>${money(usage.overCents)}</strong><small>$1 per 1,000 from credit</small></div>
      </div>
      ${domains.map(domainRow).join('')}
      ${test}
      <section class="panel">${domains.length < l.domains ? add : `<p class="muted">Your plan includes ${l.domains} sending domains.</p>`}</section>`;
  }

  const clickActions = {
    'email-refresh': () => {
      e.data = null;
      e.error = '';
      render();
      load();
    },
    'email-toggle': (target) => {
      e.open = e.open === target.dataset.domain ? null : target.dataset.domain;
      render();
    },
    'email-check': async (target) => {
      target.disabled = true;
      try {
        const { domain } = await call(`/email/domains/${enc(target.dataset.domain)}`);
        toast(domain.status === 'verified' ? `${domain.domain} is verified` : 'SES doesn’t see the records yet. It can take a few minutes.');
      } catch (error) {
        toast(error.message);
      }
      await load();
    },
    'email-remove': async (target) => {
      const domain = target.dataset.domain;
      if (!confirmed(target, `Stop sending email from ${domain}?`)) return;
      target.disabled = true;
      try {
        await call(`/email/domains/${enc(domain)}`, { method: 'DELETE' });
        toast(`${domain} removed`);
      } catch (error) {
        toast(error.message);
      }
      await load();
    },
  };

  const formActions = {
    'email-add': async (form, data) => {
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        const { domain } = await call(`/email/domains/${enc(String(data.get('domain') || '').trim())}`, { method: 'PUT' });
        e.open = domain.domain;
        toast(domain.status === 'verified' ? `${domain.domain} is ready` : domain.dnsManaged ? 'Records added to your DNS. Verifying…' : 'Add the DNS records shown');
        await load();
      } catch (error) {
        toast(error.message);
        button.disabled = false;
      }
    },
    'email-send': async (form, data) => {
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        const out = await call('/email/send', { method: 'POST', body: JSON.stringify({ from: data.get('from'), to: data.get('to'), subject: data.get('subject'), text: data.get('text') }) });
        toast(`Sent (${out.id.slice(0, 12)}…)`);
        await load();
      } catch (error) {
        toast(error.message);
        button.disabled = false;
      }
    },
  };

  function afterRender(r) {
    if (r.view === 'email' && !e.data && !e.loading && !e.error) load();
  }

  return { view, afterRender, clickActions, formActions, state: e };
}
