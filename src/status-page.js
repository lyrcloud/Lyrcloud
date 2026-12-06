// A public status page (www.lyrcloud.com/status/?p=<slug>): reads GET <edge>/status/<slug>, cached at the edge for
// a minute (api/functions/monitor-service.mjs), and refreshes every minute while open.
import { CHALLENGE_URL as EDGE } from './config.js';

const $ = (sel) => document.querySelector(sel);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const slug = new URLSearchParams(location.search).get('p') || '';
const OVERALL = {
  operational: ['ok', 'All systems operational'],
  partial: ['warn', 'Some systems are down'],
  outage: ['bad', 'Major outage'],
};
const STATUS = { up: ['ok', 'Operational'], down: ['bad', 'Down'], pending: ['none', 'Checking'], paused: ['none', 'Paused'] };
const when = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const lasted = (a, b) => {
  const m = Math.max(1, Math.round((new Date(b) - new Date(a)) / 60000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

function show(data) {
  document.title = `${data.title} | Status`;
  $('.status-title').textContent = data.title;
  $('.status-updated').textContent = `Updated ${new Date(data.updatedAt).toLocaleTimeString()}`;
  const [cls, text] = OVERALL[data.overall];
  $('.status-overall').className = `status-overall glass-card status-${cls}`;
  $('.status-overall').innerHTML = `<span class="status-light"></span><strong>${text}</strong>`;
  const list = $('.status-list');
  list.hidden = false;
  list.innerHTML = data.monitors.length
    ? data.monitors.map((m) => {
      const [c, label] = STATUS[m.status] || STATUS.pending;
      return `<article class="status-row">
        <div class="status-row-head"><b>${esc(m.name)}</b><span class="status-pill status-${c}">${label}</span></div>
        <div class="status-days" role="img" aria-label="Uptime for the last 30 days">${m.days.map((d) => `<i class="${d.uptime === null ? 'none' : d.uptime >= 99.9 ? 'ok' : d.uptime >= 95 ? 'warn' : 'bad'}" title="${esc(d.date)}: ${d.uptime === null ? 'no data' : `${d.uptime}% up`}"></i>`).join('')}</div>
        <div class="status-row-foot muted small"><span>30 days ago</span><span>${m.uptime30d === null ? 'No data yet' : `${m.uptime30d}% uptime`}</span><span>Today</span></div>
      </article>`;
    }).join('')
    : '<p class="muted">No services on this page yet.</p>';
  const incidents = $('.status-incidents');
  incidents.hidden = !data.incidents.length;
  incidents.querySelector('ul').innerHTML = data.incidents.map((i) => `<li><b>${esc(i.name)}</b> ${i.end ? `was down for ${lasted(i.start, i.end)}` : '<span class="status-pill status-bad">Ongoing</span>'} <span class="muted small">${when(i.start)}</span></li>`).join('');
  $('.status-page').setAttribute('aria-busy', 'false');
}

async function load() {
  if (!/^[a-z0-9-]{3,40}$/.test(slug)) {
    $('.status-overall').innerHTML = '<strong>This status page doesn’t exist.</strong>';
    return;
  }
  try {
    const res = await fetch(`${EDGE}/status/${slug}`);
    if (res.status === 404) {
      $('.status-overall').innerHTML = '<strong>This status page doesn’t exist.</strong>';
      return;
    }
    show(await res.json());
  } catch {
    $('.status-updated').textContent = 'Couldn’t refresh. Trying again in a minute.';
  }
}
load();
setInterval(load, 60_000);
