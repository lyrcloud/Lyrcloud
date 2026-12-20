// Lyrcloud dashboard — a dependency-free, hash-routed single-page app.
// Sign-in is real (Cognito, see src/auth.js). Sites (DNS, CDN and HTTPS), domains, projects, cloud
// clusters and the admin console use the Lyrcloud APIs. Edge Functions are deployed with the lyrcloud CLI
// and managed here (src/functions-console.js: status, metrics, releases, secrets, crons, logs).
import { authFetch, CLOUD_API_BASE, DOMAINS_API_BASE, FUNCTIONS_API_BASE, PROJECTS_API_BASE, redirectToLogin, SITES_DOMAIN, VPN_API_BASE } from './auth.js';
import { worldMapSvg } from './cloud-map.js';
import { clusterEstimate, defaultNodeType, nodeTypesFor, serviceEstimate, SERVICE_SIZES } from './cloud-pricing.js';
import { CATALOG_DATE, CONTINENT_NAMES, continentOf, findRegion, PROVIDERS, REGIONS } from './clouds.js';
import { avatarHtml, cacheProfile, imageFileToAvatar } from './avatar.js';
import { logo } from './logo.js';
import { endSession, getSession } from './session.js';
import { claimReferral } from './referral.js';
import { createFunctionsConsole } from './functions-console.js';
import { createDatabasesConsole } from './databases-console.js';
import { createQueuesConsole } from './queues-console.js';
import { createEmailConsole } from './email-console.js';
import { createVectorsConsole } from './vectors-console.js';
import { createRealtimeConsole } from './realtime-console.js';
import { createWorkflowsConsole } from './workflows-console.js';
import { createImagesConsole } from './images-console.js';
import { createBrowserConsole } from './browser-console.js';
import { createChallengeConsole } from './challenge-console.js';
import { createMonitorsConsole } from './monitors-console.js';
import { createLinksConsole } from './links-console.js';

const STORE_KEY = 'lyrcloud.dash.v1';
const app = document.getElementById('app');

const session = getSession();
if (!session) {
  redirectToLogin(location.pathname + location.hash);
  await new Promise(() => {}); // halt the module while the redirect happens
}

// ------------------------------------------------------------------ helpers

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);

const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const hashString = (text) => {
  let hash = 2166136261;
  for (const char of text) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return hash >>> 0;
};

const seededRandom = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const formatBytes = (bytes) => {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index += 1;
  }
  return `${bytes.toFixed(bytes < 10 ? 1 : 0)} ${units[index]}`;
};
const PROVIDER_LABELS = { GoogleOIDC: 'Google', GitHubBridge: 'GitHub', Cognito: 'Email and password' };
const formatDate = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

let toastTimer;
function toast(message) {
  let node = document.querySelector('.toast');
  if (!node) {
    node = document.createElement('div');
    node.className = 'toast';
    node.setAttribute('role', 'status');
    document.body.append(node);
  }
  node.textContent = message;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 2600);
}

// Two-tap confirmation on the button itself. window.confirm() is blocked or auto-cancelled in many
// mobile and in-app browsers, which made confirmed actions (like the super admin's role buttons)
// silently do nothing. The first tap arms the button and explains; a second tap within 5 s proceeds.
function confirmed(target, message) {
  if (target.dataset.confirming === '1') {
    clearTimeout(Number(target.dataset.confirmTimer));
    delete target.dataset.confirming;
    return true;
  }
  const label = target.textContent;
  target.dataset.confirming = '1';
  target.classList.add('is-confirming');
  target.textContent = 'Tap again to confirm';
  toast(message);
  target.dataset.confirmTimer = String(setTimeout(() => {
    delete target.dataset.confirming;
    target.classList.remove('is-confirming');
    target.textContent = label;
  }, 5000));
  return false;
}

// ------------------------------------------------------------------ state

const sampleWorkerCode = `export default {
  async fetch(request) {
    const url = new URL(request.url);
    return new Response(JSON.stringify({
      message: 'Hello from the Lyrcloud edge!',
      path: url.pathname,
      time: new Date().toISOString(),
    }, null, 2), {
      headers: { 'content-type': 'application/json' },
    });
  },
};
`;

function loadState() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORE_KEY));
    if (stored && stored.owner === session.email) return stored;
  } catch {}
  return { owner: session.email, plan: 'launch', workers: [] };
}

const state = loadState();
const save = () => {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch {}
};

const findWorker = (id) => state.workers.find((worker) => worker.id === id);

// ------------------------------------------------------------------ sample analytics

const RANGES = { '24h': { points: 24, stepHours: 1 }, '7d': { points: 28, stepHours: 6 }, '30d': { points: 30, stepHours: 24 } };

function sampleSeries(zoneName, range) {
  const { points, stepHours } = RANGES[range];
  const random = seededRandom(hashString(`${zoneName}:${range}`));
  const base = 800 + (hashString(zoneName) % 4000);
  const now = Date.now();
  const rows = [];
  for (let index = 0; index < points; index += 1) {
    const time = new Date(now - (points - 1 - index) * stepHours * 3600_000);
    const daily = stepHours < 24 ? 0.65 + 0.35 * Math.sin(((time.getHours() - 8) / 24) * Math.PI * 2) : 1;
    const requests = Math.round(base * stepHours * daily * (0.8 + random() * 0.4));
    const cached = Math.round(requests * (0.82 + random() * 0.14));
    rows.push({
      time,
      requests,
      cached,
      bandwidth: requests * (18_000 + random() * 9_000),
      threats: Math.round(requests * (0.004 + random() * 0.012) * (random() > 0.93 ? 8 : 1)),
    });
  }
  return { rows, stepHours };
}

const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);

function areaChart({ id, rows, key, label, format, stepHours }) {
  const width = 640;
  const height = 180;
  const pad = { top: 10, right: 8, bottom: 22, left: 8 };
  const max = Math.max(...rows.map((row) => row[key])) * 1.1 || 1;
  const x = (index) => pad.left + (index / (rows.length - 1)) * (width - pad.left - pad.right);
  const y = (value) => pad.top + (1 - value / max) * (height - pad.top - pad.bottom);
  const line = rows.map((row, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)},${y(row[key]).toFixed(1)}`).join('');
  const area = `${line}L${x(rows.length - 1).toFixed(1)},${y(0)}L${x(0).toFixed(1)},${y(0)}Z`;
  const tickFormat = stepHours < 24 ? { hour: 'numeric' } : { month: 'short', day: 'numeric' };
  const ticks = [0, Math.floor(rows.length / 2), rows.length - 1]
    .map((index) => `<text x="${x(index)}" y="${height - 4}" text-anchor="${index === 0 ? 'start' : index === rows.length - 1 ? 'end' : 'middle'}">${rows[index].time.toLocaleString(undefined, tickFormat)}</text>`)
    .join('');
  const grid = [0.25, 0.5, 0.75].map((fraction) => `<line x1="${pad.left}" x2="${width - pad.right}" y1="${y(max * fraction)}" y2="${y(max * fraction)}" />`).join('');
  const points = rows.map((row) => ({ t: row.time.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }), v: format(row[key]) }));

  return `
    <figure class="chart" data-chart="${id}" data-points='${esc(JSON.stringify(points))}'>
      <figcaption><span>${label}</span><strong>${format(sum(rows, key))}</strong></figcaption>
      <div class="chart-plot">
        <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(label)} over time">
          <g class="chart-grid">${grid}</g>
          <path class="chart-area" d="${area}" />
          <path class="chart-line" d="${line}" />
          <line class="chart-cursor" x1="0" x2="0" y1="${pad.top}" y2="${y(0)}" />
          <g class="chart-ticks">${ticks}</g>
        </svg>
        <div class="chart-tooltip" hidden></div>
      </div>
    </figure>`;
}

function bindCharts() {
  for (const figure of app.querySelectorAll('[data-chart]')) {
    const points = JSON.parse(figure.dataset.points);
    const plot = figure.querySelector('.chart-plot');
    const svg = plot.querySelector('svg');
    const cursor = svg.querySelector('.chart-cursor');
    const tooltip = plot.querySelector('.chart-tooltip');
    plot.addEventListener('pointermove', (event) => {
      const box = svg.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
      const index = Math.round(ratio * (points.length - 1));
      const xView = 8 + (index / (points.length - 1)) * (640 - 16);
      cursor.setAttribute('x1', xView);
      cursor.setAttribute('x2', xView);
      cursor.style.opacity = 1;
      tooltip.hidden = false;
      tooltip.innerHTML = `<span>${esc(points[index].t)}</span><b>${esc(points[index].v)}</b>`;
      const left = (xView / 640) * box.width;
      tooltip.style.left = `${Math.min(box.width - tooltip.offsetWidth, Math.max(0, left - tooltip.offsetWidth / 2))}px`;
    });
    plot.addEventListener('pointerleave', () => {
      cursor.style.opacity = 0;
      tooltip.hidden = true;
    });
  }
}

// ------------------------------------------------------------------ shell

const icons = {
  home: '⌂', sites: '◎', workers: '{}', projects: '⇪', workspace: '⌨', settings: '⚙', overview: '▤', analytics: '📈',
  databases: '⛁', queues: '⇶', email: '✉', vectors: '⌖', realtime: '⇄', workflows: '⤳', images: '▣', browser: '⧉', challenge: '✓', monitors: '◉', links: '🔗', dns: '☍', ssl: '🔒', security: '🛡', caching: '⚡', add: '+', users: '👥', plans: '★', domains: '🌐', cloud: '☁', partners: '🤝',
};

const ROLE_LABELS = { superadmin: 'Super admin', admin: 'Admin', user: 'User' };
const isStaff = (role) => role === 'admin' || role === 'superadmin';
// Mirrors canManage() in api/account/roles.mjs; the API enforces it.
const canManage = (actorRole, targetRole) =>
  targetRole === 'user' ? isStaff(actorRole) : targetRole === 'admin' ? actorRole === 'superadmin' : false;

const PLAN_INFO = {
  launch: { name: 'Launch', price: '$0', blurb: 'CDN, TLS and DDoS protection for every site.', features: ['Global CDN', 'Free TLS certificates', 'Unmetered DDoS protection', '5 custom firewall rules', '1 serverless cloud cluster, 2 services'] },
  scale: { name: 'Scale', price: '$29/mo', blurb: 'Adds the managed WAF, image optimization and more cloud clusters.', features: ['Everything in Launch', 'Managed WAF rules', 'Image optimization', '3 cloud clusters, 10 services', 'Kubernetes clusters at $49/month each', 'Priority email support'] },
  enterprise: { name: 'Enterprise', price: 'Custom', blurb: 'SLAs, bot management and dedicated support.', features: ['Everything in Scale', '100% uptime SLA', 'Advanced bot management', 'Dedicated support engineer'] },
};
const PLAN_IDS = Object.keys(PLAN_INFO);
const planName = (plan) => PLAN_INFO[plan]?.name || plan;
const planSelect = (action, current, extra = '') =>
  `<select data-action="${action}"${extra}>${PLAN_IDS.map((id) => `<option value="${id}"${id === current ? ' selected' : ''}>${planName(id)}</option>`).join('')}</select>`;

// Which sidebar groups are open, kept between visits. A group with the current page is always open.
const navOpen = new Set((() => {
  try {
    return JSON.parse(localStorage.getItem('lyr-nav-open') || '[]');
  } catch {
    return [];
  }
})());
function rememberNavGroup(id, open) {
  if (open) navOpen.add(id);
  else navOpen.delete(id);
  try {
    localStorage.setItem('lyr-nav-open', JSON.stringify([...navOpen]));
  } catch {
    // private mode: open groups just aren't remembered
  }
}

function sidebar(route) {
  const v = route.view;
  const top = [
    ['#/', 'Account home', icons.home, v === 'home'],
    ['#/add-site', 'Add a site', icons.add, v === 'add-site'],
    ['#/plans', 'Plans', icons.plans, v === 'plans'],
  ];
  const groups = [
    ['network', 'Domains & network', icons.domains, [
      ...(DOMAINS_ENABLED ? [['#/domains', 'Domains', icons.domains, isDomainView(v)]] : []),
      ...(DOMAINS_ENABLED ? [['#/shield', 'Lyr Shield', icons.security, v === 'shield']] : []),
      ...(CLOUD_ENABLED ? [['#/cloud', 'Cloud', icons.cloud, isCloudView(v)]] : []),
    ]],
    ['compute', 'Compute', icons.workers, [
      ['#/workers', 'Edge Functions', icons.workers, v.startsWith('worker')],
      ['#/workflows', 'Workflows', icons.workflows, v === 'workflows' || v === 'workflow'],
      ['#/browser', 'Browser rendering', icons.browser, v === 'browser'],
      ...(PROJECTS_ENABLED ? [['#/projects', 'Projects', icons.projects, v.startsWith('project')]] : []),
      ['#/workspace', 'Workspace', icons.workspace, v === 'workspace'],
    ]],
    ['data', 'Storage & data', icons.databases, [
      ['#/databases', 'Databases', icons.databases, v === 'databases' || v === 'database'],
      ['#/queues', 'Queues', icons.queues, v === 'queues' || v === 'queue'],
      ['#/vectors', 'Vectors', icons.vectors, v === 'vectors'],
      ['#/images', 'Images', icons.images, v === 'images'],
    ]],
    ['messaging', 'Messaging', icons.email, [
      ['#/email', 'Email', icons.email, v === 'email'],
      ['#/realtime', 'Realtime', icons.realtime, v === 'realtime'],
    ]],
    ['tools', 'Links & monitoring', icons.links, [
      ['#/links', 'Links', icons.links, v === 'links'],
      ['#/monitors', 'Uptime monitors', icons.monitors, v === 'monitors'],
      ['#/challenge', 'Bot challenge', icons.challenge, v === 'challenge'],
    ]],
  ].filter(([, , , items]) => items.length);
  const bottom = [
    ['#/settings', 'Account settings', icons.settings, v === 'settings'],
    ['#/backups', 'Backups', '⟲', v === 'backups'],
    ...(DOMAINS_ENABLED ? [['#/audit', 'Audit log', '☰', v === 'audit']] : []),
    ...(isStaff(profile?.role) ? [['#/admin', 'Admin console', icons.users, v === 'admin' || v === 'users']] : []),
  ];
  const zone = v === 'zone' && route.zone ? { name: route.zone } : null;
  const zoneLinks = zone
    ? [
        ['overview', 'Overview', icons.overview],
        ['dns', 'DNS', icons.dns],
        ['cdn', 'CDN & HTTPS', icons.caching],
        ['security', 'Security & rules', icons.security],
        ['events', 'Security events', '⚑'],
        ['email', 'Email', '✉'],
        ['dmarc', 'DMARC reports', '✔'],
        ['backups', 'Backups', '⟲'],
        ['analytics', 'Traffic', icons.analytics],
      ].map(([tab, label, icon]) => [`#/zones/${encodeURIComponent(zone.name)}/${tab}`, label, icon, route.tab === tab])
    : [];

  const link = ([href, label, icon, active]) =>
    `<a href="${href}"${active ? ' aria-current="page"' : ''}><span class="nav-icon" aria-hidden="true">${icon}</span>${label}</a>`;
  const group = ([id, label, icon, items]) => {
    const current = items.some((item) => item[3]);
    return `<details class="nav-group${current ? ' has-current' : ''}" data-nav-group="${id}"${current || navOpen.has(id) ? ' open' : ''}>
          <summary><span class="nav-icon" aria-hidden="true">${icon}</span><span class="nav-group-label">${label}</span><span class="nav-caret" aria-hidden="true">›</span></summary>
          <div class="nav-sub">${items.map(link).join('')}</div>
        </details>`;
  };

  return `
    <aside class="dash-sidebar">
      <a class="brand" href="/" aria-label="Lyrcloud home">${logo('dash')}</a>
      <nav aria-label="Dashboard">
        ${top.map(link).join('')}
        <p class="nav-label">Products</p>
        ${groups.map(group).join('')}
        <p class="nav-label">Account</p>
        ${bottom.map(link).join('')}
        ${zone ? `<p class="nav-label">${esc(zone.name)}</p>${zoneLinks.map(link).join('')}` : ''}
      </nav>
      <a class="sidebar-docs" href="/developers/">Docs ↗</a>
    </aside>`;
}

function topbar(route) {
  const list = sites.list || [];
  const options = list
    .map((site) => `<option value="${esc(site.domain)}"${site.domain === route.zone ? ' selected' : ''}>${esc(site.domain)}</option>`)
    .join('');
  return `
    <header class="dash-topbar">
      <button class="icon-button sidebar-toggle" data-action="toggle-sidebar" aria-label="Toggle navigation">☰</button>
      ${list.length ? `<label class="zone-picker"><span class="visually-hidden">Site</span><select data-action="pick-zone"><option value="">All sites</option>${options}</select></label>` : '<span></span>'}
      <div class="topbar-right">
        ${isStaff(profile?.role) ? alertBell() : ''}
        ${isStaff(profile?.role) ? `<a class="role-pill" href="#/admin" title="Open the admin console">${ROLE_LABELS[profile.role]} · Admin</a>` : ''}
        <a class="plan-pill" href="#/plans" title="Change plan">${esc(planName(state.plan))} plan</a>
        ${accountMenu()}
      </div>
    </header>`;
}

// Staff see Lyr Watch's unread alerts on a bell instead of in their inbox. Checked on load and every 5 minutes.
function alertBell() {
  const n = adminAlerts.data?.unread || 0;
  const label = n ? `${n} unread security alert${n === 1 ? '' : 's'}` : 'Security alerts';
  return `<a class="alert-bell${n ? ' has-unread' : ''}" href="#/admin?tab=security" title="${label}" aria-label="${label}"><span aria-hidden="true">🔔</span>${n ? `<span class="bell-count">${n > 99 ? '99+' : n}</span>` : ''}</a>`;
}
let bellTimer = null;
function startAlertBell() {
  if (bellTimer || !isStaff(profile?.role)) return;
  loadAdminAlerts();
  bellTimer = setInterval(() => { if (!document.hidden) loadAdminAlerts(); }, 5 * 60 * 1000);
}

// Who is signed in: the API profile once loaded, the ID token's claims until then.
const me = () => profile || { name: session.name, email: session.email, picture: session.picture };

function accountMenu() {
  const person = me();
  const staff = isStaff(profile?.role);
  return `
    <div class="account-menu">
      <button class="account-button" type="button" data-action="account-menu" aria-haspopup="true" aria-expanded="false" aria-controls="account-panel" aria-label="Account menu">
        ${avatarHtml(person)}
      </button>
      <div class="account-panel" id="account-panel" hidden>
        <div class="account-who">
          ${avatarHtml(person, 'avatar large')}
          <div><b>${esc(person.name || 'Your account')}</b><small>${esc(person.email || '')}</small>${profile ? `<small>${ROLE_LABELS[profile.role] || ''} · ${esc(planName(state.plan))} plan</small>` : ''}</div>
        </div>
        <a href="#/settings">Profile and photo</a>
        <a href="#/plans">Plans</a>
        ${staff ? '<a href="#/admin">Admin console</a>' : ''}
        <a href="/">Lyrcloud home</a>
        <button class="account-signout" type="button" data-action="sign-out">Sign out</button>
      </div>
    </div>`;
}

function setAccountMenu(open) {
  const button = app.querySelector('.account-button');
  const panel = document.getElementById('account-panel');
  if (!button || !panel) return;
  button.setAttribute('aria-expanded', String(open));
  panel.hidden = !open;
}

const pageHead = (title, subtitle = '', actions = '') => `
  <div class="page-head">
    <div><h1>${title}</h1>${subtitle ? `<p>${subtitle}</p>` : ''}</div>
    ${actions ? `<div class="page-actions">${actions}</div>` : ''}
  </div>`;

const statusBadge = (status) =>
  status === 'active' ? '<span class="status ok">● Active</span>' : '<span class="status pending">◌ Waiting for nameservers</span>';

const toggle = (action, checked, label) => `
  <label class="switch"><input type="checkbox" data-action="${action}"${checked ? ' checked' : ''} /><span class="switch-track"></span><span class="visually-hidden">${label}</span></label>`;

const settingRow = (title, description, control) => `
  <div class="setting-row">
    <div><h3>${title}</h3><p>${description}</p></div>
    <div class="setting-control">${control}</div>
  </div>`;

function profilePanel() {
  const person = me();
  const source = profile?.avatarSource;
  const busy = profileSaving ? ' disabled' : '';
  const photoButtons = !profile
    ? '<p class="muted">Loading your profile…</p>'
    : `
        <label class="btn primary file-button${profileSaving ? ' is-busy' : ''}">
          ${source === 'upload' ? 'Change photo' : 'Upload photo'}
          <input type="file" accept="image/*" data-action="avatar-file"${busy} />
        </label>
        ${profile.picture && source !== 'provider' ? `<button class="btn" data-action="avatar-provider"${busy}>Use ${profile.provider === 'GitHubBridge' ? 'GitHub' : 'Google'} photo</button>` : ''}
        ${source !== 'initials' && (source === 'upload' || profile.picture) ? `<button class="btn" data-action="avatar-initials"${busy}>Remove photo</button>` : ''}`;
  return `
    <section class="panel profile-panel">
      <div class="profile-photo">
        ${avatarHtml(person, 'avatar xl')}
        <div>
          <h2>Profile photo</h2>
          <p class="muted">Shown in the dashboard and the site header. Square photos work best.</p>
          <div class="row">${photoButtons}</div>
        </div>
      </div>
      <form class="profile-name" data-form="profile-name">
        <label class="field">Display name
          <input name="name" maxlength="120" autocomplete="name" required value="${esc(person.name || '')}" placeholder="Your name"${profile ? '' : ' disabled'} />
        </label>
        <button class="btn" type="submit"${profile && !profileSaving ? '' : ' disabled'}>Save name</button>
      </form>
    </section>`;
}

// Mobile number: null shows the number (or the form to add one); 'code' asks for the texted code;
// 'edit' replaces a verified number.
let phoneStep = null;
let phoneBusy = false;

function contactPanel() {
  if (!profile) return '';
  const busy = phoneBusy ? ' disabled' : '';
  let phone;
  if (phoneStep === 'code' && profile.phonePending) {
    phone = `
      <form class="row phone-form" data-form="phone-verify">
        <input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required placeholder="6-digit code" aria-label="Code we texted you"${busy} />
        <button class="btn primary" type="submit"${busy}>Verify</button>
        <button class="btn" type="button" data-action="phone-edit"${busy}>Change number</button>
      </form>
      <p class="muted">We texted a code to <span class="mono">${esc(profile.phonePending)}</span>. It expires in 10 minutes.</p>`;
  } else if (profile.phoneVerified && phoneStep !== 'edit') {
    phone = `
      <div class="row"><span class="mono">${esc(profile.phone)}</span><span class="status ok">● Verified</span></div>
      <div class="row">
        <button class="btn" data-action="phone-edit">Change</button>
        <button class="btn danger" data-action="phone-remove"${busy}>Remove</button>
      </div>`;
  } else {
    phone = `
      <form class="row phone-form" data-form="phone-send">
        <input name="phone" type="tel" autocomplete="tel" required placeholder="+91 98765 43210" aria-label="Mobile number with country code"${busy} />
        <button class="btn primary" type="submit"${busy}>Text me a code</button>
        ${phoneStep === 'edit' ? '<button class="btn" type="button" data-action="phone-cancel">Cancel</button>' : ''}
      </form>
      <p class="muted">Include your country code. Standard text message rates may apply.</p>`;
  }
  return `
    <section class="panel">
      <div class="setting-row">
        <div><h3>Mobile number</h3><p>Verified by a code we text you. Used to reach you about your account.</p></div>
        <div class="setting-control phone-control">${phone}</div>
      </div>
      ${settingRow('Product update emails', 'Occasional news about Lyrcloud features. Emails about your account and security always arrive.', toggle('email-updates', profile.emailUpdates !== false, 'Product update emails'))}
    </section>`;
}

async function phoneRequest(path, options, message) {
  phoneBusy = true;
  render();
  try {
    profile = { ...profile, ...(await api(path, options)) };
    cacheProfile(profile);
    if (message) toast(message);
    return true;
  } catch (error) {
    toast(error.message);
    return false;
  } finally {
    phoneBusy = false;
    render();
  }
}

let profileSaving = false;
async function saveProfile(changes, message) {
  profileSaving = true;
  render();
  try {
    profile = { ...profile, ...(await api('/me', { method: 'PUT', body: JSON.stringify(changes) })) };
    cacheProfile(profile);
    toast(message);
  } catch (error) {
    toast(error.message);
  }
  profileSaving = false;
  render();
}

// ------------------------------------------------------------------ views

const views = {
  shield() {
    const head = pageHead('Lyr Shield', 'Our edge firewall: turn it on for any site on the Lyrcloud CDN');
    const about = `<section class="panel"><p>Lyr Shield runs at every CloudFront edge location, before a request reaches your server. It blocks SQL injection, cross-site scripting, path traversal, Log4Shell, probes for secret files (<code>.env</code>, <code>.git</code>, <code>wp-config.php</code>), attack scanners, and networks on the Spamhaus DROP list (updated every 6 hours). Blocked visitors get a 403. More rules for each site (bots, IP and country lists, redirects) are under the site's <b>Security &amp; rules</b>.</p></section>`;
    if (sites.error) return `${head}<section class="panel"><p class="form-error">${esc(sites.error)}</p><button class="btn" data-action="sites-retry">Try again</button></section>`;
    if (!sites.list) return `${head}<section class="panel"><p class="muted">Loading your sites…</p></section>`;
    if (!sites.list.length) return `${head}${about}<section class="panel empty"><h2>No sites yet</h2><p>Add a site and turn on the CDN, then switch Shield on here.</p><a class="btn primary" href="#/add-site">Add a site</a></section>`;
    const on = sites.list.filter((site) => site.protect?.firewall === 'on').length;
    const rows = sites.list.map((site) => {
      const ready = site.features?.firewall && site.features?.edge !== false;
      const live = site.cdn?.status === 'live';
      const note = !site.cdn ? 'Not on the Lyrcloud CDN: turn the CDN on for Shield to protect it' : !live ? `CDN ${esc(site.cdn.status || 'setting up')}: Shield starts once it is live` : !ready ? 'Shield is being switched on for this site' : site.protect?.firewall === 'on' ? 'Protected' : 'Not protected';
      return `
        <div class="zone-row">
          <span class="zone-favicon" aria-hidden="true">${esc(site.domain[0].toUpperCase())}</span>
          <span class="zone-name"><b><a class="link" href="#/zones/${encodeURIComponent(site.domain)}/security">${esc(site.domain)}</a></b><small>${note}</small></span>
          ${ready ? `<span data-domain="${esc(site.domain)}">${toggle('shield-toggle', site.protect?.firewall === 'on', `Lyr Shield for ${esc(site.domain)}`)}</span>` : '<span class="muted">—</span>'}
        </div>`;
    }).join('');
    return `${head}${about}<section class="panel"><div class="panel-head"><h2>Sites</h2><span class="muted">${on} of ${sites.list.length} protected</span></div><div class="zone-list">${rows}</div></section>`;
  },
  home() {
    const list = sites.list || [];
    return `
      ${pageHead(`Welcome back`, esc(session.email), '<a class="btn primary" href="#/add-site">+ Add a site</a>')}
      ${
        sites.error
          ? `<section class="panel"><p class="form-error">${esc(sites.error)}</p><button class="btn" data-action="sites-retry">Try again</button></section>`
          : !sites.list
            ? '<section class="panel"><p class="muted">Loading your sites…</p></section>'
            : list.length
              ? `<section class="panel">
              <div class="panel-head"><h2>Sites</h2><span class="muted">${list.length}${sites.limit ? ` of ${sites.limit}` : ''}</span></div>
              <div class="zone-list">
                ${list
                  .map(
                    (site) => `
                  <a class="zone-row" href="#/zones/${encodeURIComponent(site.domain)}/overview">
                    <span class="zone-favicon" aria-hidden="true">${esc(site.domain[0].toUpperCase())}</span>
                    <span class="zone-name"><b>${esc(site.domain)}</b><small>${site.cdn ? cdnOrigin(site.cdn) : 'DNS only'}</small></span>
                    ${statusBadge(site.status)} ${cdnBadge(site.cdn)}
                  </a>`,
                  )
                  .join('')}
              </div>
            </section>`
              : `<section class="panel empty">
              <span class="empty-icon" aria-hidden="true">◎</span>
              <h2>Add your first site</h2>
              <p>Put any domain on Lyrcloud DNS, then turn on the CDN for caching, free HTTPS and DDoS protection.</p>
              <div class="row center">
                <a class="btn primary" href="#/add-site">Add a site</a>
                <a class="btn" href="#/domains">Buy a domain</a>
              </div>
            </section>`
      }
      ${
        isStaff(profile?.role)
          ? `<a class="panel quick staff-quick" href="#/admin"><span aria-hidden="true">${icons.users}</span><h3>${ROLE_LABELS[profile.role]} console</h3><p>${profile.role === 'superadmin' ? 'Accounts, roles, plans, access and site announcements' : 'Accounts, plans and access for Lyrcloud users'}</p></a>`
          : ''
      }
      <div class="grid-3">
        <a class="panel quick" href="#/workers"><span aria-hidden="true">{}</span><h3>Edge Functions</h3><p>${functionsConsole.state.list ? `${functionsConsole.state.list.length} deployed` : 'Apps, APIs and cron jobs'} · secrets, rollbacks, metrics</p></a>
        <a class="panel quick" href="/developers/#quickstart"><span aria-hidden="true">⌘</span><h3>Install the CLI</h3><p>Deploy from your terminal with <code>lyrcloud deploy</code></p></a>
        <a class="panel quick" href="#/plans"><span aria-hidden="true">${icons.plans}</span><h3>${state.plan === 'launch' ? 'Upgrade plan' : 'Your plan'}</h3><p>${esc(planName(state.plan))} · ${state.plan === 'launch' ? 'unlock the managed WAF and image optimization' : 'change plan or apply it to your sites'}</p></a>
      </div>`;
  },

  'add-site'() {
    return `
      ${pageHead('Add a site', 'Enter a domain you own. We copy its current DNS records so nothing breaks when you switch nameservers.')}
      <form class="panel" data-form="add-domain">
        <label class="field">Domain<input name="domain" placeholder="example.com" required autocomplete="off" /></label>
        <p class="form-error" hidden></p>
        <div class="row"><button class="btn primary" type="submit">Add site</button></div>
        <p class="muted small">Domains you buy in <a href="#/domains">Domains</a> are added automatically.</p>
      </form>`;
  },

  zone(route) {
    if (sites.detailError && sites.detailFor === route.zone) {
      return `${pageHead(esc(route.zone))}<section class="panel"><p class="form-error">${esc(sites.detailError)}</p><a class="btn" href="#/">All sites</a></section>`;
    }
    const site = sites.detail?.domain === route.zone ? sites.detail : null;
    if (!site) return `${pageHead(esc(route.zone))}<section class="panel"><p class="muted">Loading…</p></section>`;
    return siteViews[route.tab]?.(site, route) ?? views.missing();
  },

  workers() {
    return functionsConsole.listView();
  },

  worker(route) {
    return functionsConsole.detailView(route);
  },

  databases() {
    return databasesConsole.listView();
  },

  database(route) {
    return databasesConsole.detailView(route);
  },

  queues() {
    return queuesConsole.listView();
  },

  queue(route) {
    return queuesConsole.detailView(route);
  },

  email() {
    return emailConsole.view();
  },
  vectors() {
    return vectorsConsole.view();
  },
  realtime() {
    return realtimeConsole.view();
  },
  workflows() {
    return workflowsConsole.listView();
  },
  workflow(route) {
    return workflowsConsole.detailView(route);
  },
  images() {
    return imagesConsole.view();
  },
  browser() {
    return browserConsole.view();
  },
  challenge() {
    return challengeConsole.view();
  },
  monitors() {
    return monitorsConsole.view();
  },
  links() {
    return linksConsole.view();
  },

  settings() {
    return `
      ${pageHead('Account settings')}
      ${profilePanel()}
      ${contactPanel()}
      <section class="panel">
        ${settingRow('Email', 'The address you sign in with.', `<span class="mono">${esc(session.email)}</span>`)}
        ${settingRow('Signed in with', 'Your identity provider.', '<span id="profile-provider" class="muted">Loading…</span>')}
        ${settingRow('Role', 'What you can manage in Lyrcloud.', '<span id="profile-role" class="muted">Loading…</span>')}
        ${settingRow('Member since', 'When your Lyrcloud account was created.', '<span id="profile-created" class="muted">Loading…</span>')}
        ${settingRow('Plan', 'Your account plan, used for new websites.', `<a class="btn" href="#/plans">${esc(planName(state.plan))} · Change plan</a>`)}
        ${settingRow('Sign out', 'End your session in this browser.', '<button class="btn" data-action="sign-out">Sign out</button>')}
      </section>`;
  },

  plans(route) {
    const current = state.plan;
    const pb = planBilling;
    if (!pb.data && !pb.loading && !pb.error && DOMAINS_ENABLED) loadPlanBilling();
    const order = route?.params?.get('order');
    if (order && pb.data && !pb.checked.has(order)) checkPlanOrder(order);
    const prices = pb.data?.prices?.scale;
    const money = (cents) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;
    const cards = PLAN_IDS.map((id) => {
      const plan = PLAN_INFO[id];
      const isCurrent = id === current;
      let price = plan.price;
      if (id === 'scale' && prices) price = pb.period === 'year' ? `${money(prices.year)}/yr` : `${money(prices.month)}/mo`;
      let action;
      if (id === 'enterprise') action = isCurrent ? '<button class="btn" disabled>Your plan</button>' : '<a class="btn" href="/contact/">Contact sales</a>';
      else if (id === 'launch') action = isCurrent ? '<button class="btn" disabled>Your plan</button>' : '<button class="btn" data-action="set-account-plan" data-plan="launch">Switch to Launch</button>';
      else if (current === 'enterprise') action = '<button class="btn" disabled>Included in Enterprise</button>';
      else if (!pb.data) action = `<button class="btn" disabled>${pb.error ? 'Payments unavailable' : 'Loading…'}</button>`;
      else if (!pb.data.lyrpayReady) action = '<a class="btn" href="/contact/">Contact sales to upgrade</a>';
      else action = `<button class="btn primary" data-action="plan-pay" data-plan="scale">${isCurrent ? 'Add time' : 'Upgrade'} · Pay with Lyrpay</button>`;
      return `
        <section class="panel plan-card${isCurrent ? ' is-current' : ''}">
          <div class="plan-card-head"><h2>${plan.name}</h2>${isCurrent ? '<span class="status ok">● Current plan</span>' : ''}</div>
          <strong class="plan-price">${price}</strong>
          <p class="muted">${plan.blurb}</p>
          <ul class="plan-features">${plan.features.map((feature) => `<li>${feature}</li>`).join('')}</ul>
          ${action}
        </section>`;
    }).join('');
    const paidThrough = pb.data?.planPaidThrough && pb.data.planSource === 'lyrpay' ? new Date(pb.data.planPaidThrough) : null;
    const orders = (pb.data?.orders || []).filter((o) => o.status !== 'open' || Date.now() - Date.parse(o.createdAt) < 3600e3);
    return `
      ${pageHead('Plans', 'Pay for Scale from your Lyrpay balance, with the same Lyr account you sign in with.')}
      ${profileFailed ? '<p class="form-error">Couldn’t reach your account, so plan changes can’t be saved right now. Reload to try again.</p>' : ''}
      <div class="row" role="group" aria-label="Billing period" style="gap:8px;margin-bottom:14px">
        <button class="btn${pb.period === 'month' ? ' primary' : ''}" data-action="plan-period" data-period="month">Monthly</button>
        <button class="btn${pb.period === 'year' ? ' primary' : ''}" data-action="plan-period" data-period="year">Yearly · 2 months free</button>
      </div>
      ${paidThrough ? `<p class="muted">Scale is paid through ${esc(paidThrough.toLocaleDateString())}. Paying again adds more time; it doesn’t renew by itself.</p>` : ''}
      <div class="grid-3 plan-grid">${cards}</div>
      ${orders.length ? `<section class="panel"><div class="panel-head"><h2>Payments</h2></div><ul class="plain-list">${orders.map((o) => `<li>${esc(new Date(o.createdAt).toLocaleDateString())} · ${esc(planName(o.plan))} ${o.period === 'year' ? 'yearly' : 'monthly'} · ${money(o.amountCents)} · ${o.status === 'paid' ? 'Paid with Lyrpay' : o.status === 'open' ? `<button class="btn" data-action="plan-check" data-order="${esc(o.orderId)}">Check payment</button>` : 'Not paid'}</li>`).join('')}</ul></section>` : ''}
      <p class="muted">No Lyrpay balance? You can add money by card on the Lyrpay payment page. Need software built or tools for your team? See <a href="https://lyrsoft.com/#plans">Lyrsoft plans</a>.</p>`;
  },

  users(route) {
    return views.admin(route);
  },

  projects: (route) => (PROJECTS_ENABLED ? projectsView(route) : views.missing()),
  project: (route) => (PROJECTS_ENABLED ? projectView(route) : views.missing()),
  workspace: (route) => (PROJECTS_ENABLED ? workspaceView(route) : workspaceOffView()),
  domains: (route) => domainsView(route),
  'domain-buy': (route) => domainBuyView(route),
  domain: (route) => domainView(route),
  subdomain: (route) => subdomainView(route),
  'domain-lyr': (route) => lyrNameView(route),
  cloud: () => cloudView(),
  'cloud-cluster': (route) => cloudClusterView(route),

  admin(route) {
    if (profileFailed) return `<section class="panel"><p class="form-error">Couldn’t load your account. Reload the page to try again.</p></section>`;
    if (!profile) return '<section class="panel"><p class="muted">Loading…</p></section>';
    if (!isStaff(profile.role)) return views.missing();
    const isSuper = profile.role === 'superadmin';
    const tab = ['overview', 'users', ...(PROJECTS_ENABLED ? ['projects'] : []), ...(DOMAINS_ENABLED ? ['domains'] : []), ...(CLOUD_ENABLED ? ['cloud'] : []), 'affiliates', 'security', 'monitoring', 'settings'].includes(route.params.get('tab')) ? route.params.get('tab') : 'overview';
    const tabs = [['overview', 'Overview'], ['users', `Users${adminUsers.list ? ` (${adminUsers.list.length})` : ''}`], ...(PROJECTS_ENABLED ? [['projects', 'Projects']] : []), ...(DOMAINS_ENABLED ? [['domains', 'Domains']] : []), ...(CLOUD_ENABLED ? [['cloud', 'Cloud']] : []), ['affiliates', 'Affiliates'], ['security', `Security${adminAlerts.data?.unread ? ` <span class="tab-count">${adminAlerts.data.unread}</span>` : ''}`], ['monitoring', 'Monitoring'], ['settings', 'Site settings']]
      .map(([id, label]) => `<a class="admin-tab" href="#/admin?tab=${id}"${id === tab ? ' aria-current="page"' : ''}>${label}</a>`)
      .join('');
    const body = adminUsers.error
      ? `<section class="panel"><p class="form-error">${esc(adminUsers.error)}</p><button class="btn" data-action="admin-refresh">Try again</button></section>`
      : !adminUsers.list && tab !== 'settings' && tab !== 'projects' && tab !== 'domains' && tab !== 'cloud' && tab !== 'affiliates' && tab !== 'security' && tab !== 'monitoring'
        ? '<section class="panel"><p class="muted">Loading accounts…</p></section>'
        : adminTabs[tab](isSuper);
    return `
      ${pageHead(isSuper ? 'Super admin console' : 'Admin console', `${esc(profile.email || session.email)} · ${ROLE_LABELS[profile.role]}`, '<button class="btn" data-action="admin-refresh">Refresh</button>')}
      <nav class="admin-tabs" aria-label="Admin sections">${tabs}</nav>
      ${body}`;
  },

  missing() {
    return `<section class="panel empty"><h2>Not found</h2><p>That page doesn’t exist in your account.</p><a class="btn primary" href="#/">Go to account home</a></section>`;
  },
};

// ---- sites: DNS, CDN and HTTPS for any domain (api/domains/sites.mjs)

const sites = { list: null, error: '', loading: false, limit: null, cdnAvailable: false, detail: null, detailFor: null, detailError: '', loadingDetail: false, fns: null, fnsLoading: false, timer: null };
const findSite = (name) => sites.list?.find((site) => site.domain === name) || (sites.detail?.domain === name ? sites.detail : null);

async function loadSites() {
  sites.loading = true;
  try {
    const data = await domainsApi('/domains/sites');
    Object.assign(sites, { list: data.sites, limit: data.limit, cdnAvailable: data.cdnAvailable, error: '' });
  } catch (error) {
    sites.error = error.message;
  }
  sites.loading = false;
  render();
}

async function loadSite(name) {
  sites.loadingDetail = true;
  sites.detailFor = name;
  try {
    sites.detail = (await domainsApi(`/domains/sites/${encodeURIComponent(name)}`)).site;
    sites.detailError = '';
    if (sites.list) sites.list = sites.list.map((site) => (site.domain === name ? { ...site, ...sites.detail } : site));
  } catch (error) {
    sites.detail = null;
    sites.detailError = error.message;
  }
  sites.loadingDetail = false;
  if (currentRoute?.view === 'zone' && currentRoute.zone === name) render();
}

async function loadMyFunctions() {
  sites.fnsLoading = true;
  try {
    sites.fns = (await api('/functions', {}, FUNCTIONS_API_BASE)).functions.map((fn) => fn.name);
  } catch {
    sites.fns = [];
  }
  sites.fnsLoading = false;
  if (currentRoute?.view === 'zone') render();
}

function sitesAfterRender(route) {
  clearTimeout(sites.timer);
  if (!DOMAINS_ENABLED) return;
  if (!sites.list && !sites.loading && !sites.error) loadSites();
  if (route.view !== 'zone') return;
  if ((sites.detailFor !== route.zone || (!sites.detail && !sites.detailError)) && !sites.loadingDetail) loadSite(route.zone);
  if (route.tab === 'cdn' && !sites.fns && !sites.fnsLoading) loadMyFunctions();
  if (route.tab === 'email' && sites.mailFor !== route.zone && !sites.mailLoading) loadSiteMail(route.zone);
  const range = route.params?.get('range') || '7d';
  if (route.tab === 'analytics' && (sites.statsFor !== `${route.zone}|${range}`) && !sites.statsLoading) loadSiteStats(route.zone, range);
  const dmarcRange = route.params?.get('range') || '30d';
  if (route.tab === 'dmarc' && (sites.dmarcFor !== `${route.zone}|${dmarcRange}`) && !sites.dmarcLoading) loadSiteDmarc(route.zone, dmarcRange);
  if (route.tab === 'events' && (sites.eventsFor !== `${route.zone}|${range}`) && !sites.eventsLoading) loadSiteEvents(route.zone, range);
  if (route.tab === 'backups' && sites.backupsFor !== route.zone && !sites.backupsLoading) loadSiteBackups(route.zone);
  const at = route.params?.get('at') || '';
  if (route.tab === 'backups' && at && sites.backupPointFor !== `${route.zone}|${at}` && !sites.backupPointLoading) loadSiteBackupPoint(route.zone, at);
  // Name servers and CDN changes move on by themselves; keep the page fresh meanwhile.
  const site = sites.detail;
  if (site && site.domain === route.zone && (site.status !== 'active' || (site.cdn && site.cdn.status !== 'live' && site.cdn.status !== 'error'))) {
    sites.timer = setTimeout(() => currentRoute.view === 'zone' && currentRoute.zone === site.domain && loadSite(site.domain), site.cdn ? 10_000 : 30_000);
  }
}

const CDN_STATUS = {
  certificate: ['pending', 'Issuing certificate…'], deploying: ['pending', 'Deploying…'], live: ['ok', 'Live'],
  removing: ['pending', 'Turning off…'], error: ['bad', 'Needs attention'],
};
const cdnBadge = (cdn) => {
  if (!cdn) return '<span class="status">CDN off</span>';
  const [cls, label] = CDN_STATUS[cdn.status] || ['pending', cdn.status];
  return `<span class="status ${cls}">${cls === 'ok' ? '●' : cls === 'bad' ? '✕' : '◌'} CDN ${esc(label)}</span>`;
};
// A site whose apex already aliases its own CloudFront distribution (set up outside Lyrcloud's CDN).
const ownCloudFront = (site) => (site.cdn ? null : (site.records || []).find((record) => record.managed === 'alias' && record.label === '@' && /cloudfront\.net$/.test(String(record.values[0])))?.values[0].replace(/^Alias to /, '') || null);
const ownCloudFrontNote = (site, target) => `<p><span class="status ok">● Already on Amazon CloudFront</span> ${esc(site.domain)} is served by its own CloudFront distribution (<code>${esc(target)}</code>), so it already has caching, HTTPS and DDoS protection. Security rules, cache purges and traffic statistics here work for sites on the Lyrcloud CDN; moving to it means taking ${esc(site.domain)} off that distribution first, so <a class="link" href="/contact/">contact us</a> to plan it.</p>`;
const cdnOrigin = (cdn) => (cdn.mode === 'function' ? `Edge Function <code>${esc(cdn.fn)}</code>` : cdn.mode === 'app' ? `Cloud app <code>${esc(cdn.origin)}</code>` : `Your server <code>${esc(cdn.origin)}</code>`);

function nameserverPanel(site) {
  const list = `<ul class="ns-list">${site.nameservers.map((ns) => `<li><code>${esc(ns)}</code><button class="btn small" data-action="copy" data-value="${esc(ns)}">Copy</button></li>`).join('')}</ul>`;
  if (site.status === 'active') {
    return `<section class="panel"><div class="panel-head"><h2>Nameservers</h2><span class="status ok">● In use</span></div>${list}</section>`;
  }
  if (site.registered) {
    return `<section class="panel callout"><h2>Setting up Lyrcloud DNS</h2><p>${esc(site.domain)} was registered with these nameservers. The registry usually publishes them within an hour.</p>${list}</section>`;
  }
  return `
    <section class="panel callout">
      <h2>Last step: change your nameservers</h2>
      <p>At the registrar where you bought <b>${esc(site.domain)}</b>, replace its nameservers with these four. Remove any others.</p>
      ${list}
      <p class="muted">We copied the records ${esc(site.domain)} has today, so it keeps working after the switch. Check the <a href="#/zones/${encodeURIComponent(site.domain)}/dns">DNS records</a> first, especially for email. The change usually takes effect within an hour and sometimes takes up to a day. This page updates by itself.${site.checkedAt ? ` Last checked ${formatDate(site.checkedAt)}.` : ''}</p>
    </section>`;
}

const siteViews = {
  overview(site) {
    const cdn = site.cdn;
    return `
      ${pageHead(esc(site.domain), `${statusBadge(site.status)} · ${cdnBadge(cdn)}`, `<a class="btn" href="https://${esc(site.domain)}" target="_blank" rel="noopener">Visit site ↗</a>`)}
      ${nameserverPanel(site)}
      <section class="panel">
        <div class="panel-head"><h2>CDN & HTTPS</h2>${ownCloudFront(site) ? '<span class="status ok">● CloudFront</span>' : cdnBadge(cdn)}</div>
        ${ownCloudFront(site) ? ownCloudFrontNote(site, ownCloudFront(site)) : cdn
          ? `<p>${cdnOrigin(cdn)} is served through Lyrcloud’s CDN at ${cdn.hosts.map((host) => `<code>${esc(host)}</code>`).join(' and ')}.${cdn.movedFrom ? ` <span class="muted">Moved over from CloudFront distribution ${esc(cdn.movedFrom)} with no downtime; turning the CDN off moves it back.</span>` : ''}${cdn.message ? ` <span class="muted">${esc(cdn.message)}</span>` : ''}</p>`
          : `<p class="muted">${site.status === 'active' ? 'Put the site behind the CDN for caching, free HTTPS certificates and DDoS protection.' : 'Available once the nameservers point at Lyrcloud.'}</p>`}
        ${ownCloudFront(site) ? '' : `<a class="btn${cdn ? '' : ' primary'}" href="#/zones/${encodeURIComponent(site.domain)}/cdn">${cdn ? 'Manage CDN' : 'Set up the CDN'}</a>`}
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Site</h2></div>
        <dl class="facts">
          <dt>DNS</dt><dd>Lyrcloud DNS (Amazon Route 53)</dd>
          <dt>Added</dt><dd>${formatDate(site.createdAt)}</dd>
          ${site.registered ? '<dt>Registration</dt><dd>Registered with Lyrcloud · <a href="#/domains/' + encodeURIComponent(site.domain) + '">Manage domain</a></dd>' : ''}
        </dl>
        ${site.registered ? '' : '<button class="btn danger" data-action="delete-zone">Remove site from Lyrcloud</button>'}
      </section>`;
  },

  dns(site) {
    const records = site.records || [];
    const managed = records.filter((record) => record.managed);
    const editable = records.filter((record) => !record.managed);
    return `
      ${pageHead('DNS records', `Live records for <b>${esc(site.domain)}</b> on Lyrcloud DNS.`)}
      ${site.status !== 'active' ? '<p class="notice">These records go live once the domain’s nameservers point at Lyrcloud.</p>' : ''}
      <section class="panel">${recordEditor(editable)}</section>
      ${dnssecPanel(site)}
      ${managed.length ? `
        <section class="panel">
          <div class="panel-head"><h2>Managed by Lyrcloud</h2></div>
          <p class="muted small">The CDN serves these names, aliases point at AWS services, and the certificate records keep HTTPS renewing.</p>
          <div class="table-scroll"><table class="table"><thead><tr><th>Type</th><th>Name</th><th>Value</th><th>For</th></tr></thead>
          <tbody>${managed.map((record) => `<tr><td><span class="type-tag">${record.type}</span></td><td class="mono">${esc(record.label)}</td><td class="mono wrap">${record.values.map(esc).join('<br>')}</td><td>${record.managed === 'cdn' ? 'CDN' : record.managed === 'alias' ? 'Alias (copied)' : 'HTTPS certificate'}</td></tr>`).join('')}</tbody></table></div>
        </section>` : ''}`;
  },

  cdn(site) {
    const cdn = site.cdn;
    const head = pageHead('CDN & HTTPS', `Caching, free HTTPS and DDoS protection for <b>${esc(site.domain)}</b>`);
    if (ownCloudFront(site)) return `${head}<section class="panel">${ownCloudFrontNote(site, ownCloudFront(site))}</section>`;
    if (!sites.cdnAvailable && !cdn) return `${head}<section class="panel"><p class="muted">The CDN is being switched on. Check back shortly.</p></section>`;
    if (site.status !== 'active') {
      return `${head}<section class="panel callout"><h2>Nameservers first</h2><p>The CDN can be turned on once ${esc(site.domain)} uses Lyrcloud’s nameservers.</p><a class="btn" href="#/zones/${encodeURIComponent(site.domain)}/overview">See the nameservers</a></section>`;
    }
    const apex = (site.records || []).find((record) => record.label === '@' && record.type === 'A' && !record.managed);
    const fnOptions = (sites.fns || []).map((name) => `<option value="${esc(name)}"${cdn?.fn === name ? ' selected' : ''}>${esc(name)}</option>`).join('');
    const appOrigin = sessionStorage.getItem('lyr.appOrigin');
    const mode = cdn?.mode || (appOrigin ? 'app' : 'proxy');
    const busy = cdn && cdn.status !== 'live' && cdn.status !== 'error';
    const form = `
      <form class="panel" data-form="site-cdn">
        <div class="panel-head"><h2>${cdn ? 'Origin' : 'Turn on the CDN'}</h2>${cdnBadge(cdn)}</div>
        <div class="plan-options">
          <label class="plan-option"><input type="radio" name="mode" value="proxy"${mode === 'proxy' ? ' checked' : ''}${cdn && cdn.mode !== 'proxy' ? ' disabled' : ''} /><span><b>Your own server</b><small>Visitors reach your server through the CDN. Your server must answer HTTPS for ${esc(site.domain)}.</small></span></label>
          <label class="plan-option"><input type="radio" name="mode" value="function"${mode === 'function' ? ' checked' : ''}${cdn && cdn.mode !== 'function' ? ' disabled' : ''} /><span><b>An Edge Function</b><small>Serve a function or static site you deployed with <code>lyrcloud deploy</code>.</small></span></label>
          <label class="plan-option"><input type="radio" name="mode" value="app"${mode === 'app' ? ' checked' : ''}${cdn && cdn.mode !== 'app' ? ' disabled' : ''} /><span><b>A cloud app or S3 bucket</b><small>Cloud Run, Container Apps, a load balancer, a Lyrcloud Cloud service, or a private S3 bucket (bucket.s3.us-east-1.amazonaws.com): the CDN calls it at its own address.</small></span></label>
        </div>
        <label class="field">Server or app address
          <input name="origin" placeholder="203.0.113.10 or origin.example.net" value="${esc(cdn?.mode === 'proxy' || cdn?.mode === 'app' ? cdn.origin : appOrigin || apex?.values[0] || '')}" autocomplete="off" />
        </label>
        <label class="field">Edge Function
          ${sites.fns?.length ? `<select name="fn">${fnOptions}</select>` : `<input name="fn" placeholder="${sites.fnsLoading ? 'Loading your functions…' : 'Deploy one with lyrcloud deploy first'}" value="${esc(cdn?.fn || '')}" autocomplete="off" />`}
        </label>
        <p class="form-error" hidden></p>
        <div class="row">
          <button class="btn primary" type="submit"${busy ? ' disabled' : ''}>${cdn ? 'Save origin' : 'Turn on the CDN'}</button>
          ${cdn ? `<button class="btn danger" type="button" data-action="site-cdn-off"${cdn.status === 'removing' ? ' disabled' : ''}>Turn off the CDN</button>` : ''}
        </div>
        <p class="muted small">${cdn ? 'To switch between your own server and an Edge Function, turn the CDN off first.' : `Covers ${esc(site.domain)} and www. We issue a free HTTPS certificate first, then move traffic, so HTTPS keeps working throughout. It takes about 5 to 15 minutes.`}</p>
      </form>`;
    const status = cdn ? `
      <section class="panel">
        <div class="panel-head"><h2>Status</h2>${cdnBadge(cdn)}</div>
        <ol class="steps">
          <li class="${['deploying', 'live'].includes(cdn.status) ? 'done' : cdn.status === 'certificate' ? 'current' : ''}">HTTPS certificate issued (free, renews automatically)</li>
          <li class="${cdn.status === 'live' ? 'done' : cdn.status === 'deploying' ? 'current' : ''}">Deployed to CloudFront edge locations</li>
          <li class="${cdn.status === 'live' ? 'done' : ''}">Traffic for ${cdn.hosts.map(esc).join(' and ')} goes through the CDN${cdn.liveAt ? ` · since ${formatDate(cdn.liveAt)}` : ''}</li>
        </ol>
        ${cdn.message ? `<p class="${cdn.status === 'error' ? 'form-error' : 'muted'}">${esc(cdn.message)}</p>` : ''}
        <p class="muted small">HTTP always redirects to HTTPS (TLS 1.2 or newer). AWS Shield Standard protects against network-layer DDoS attacks. Only responses your origin marks cacheable with <code>Cache-Control</code> are cached.</p>
      </section>` : '';
    const purge = cdn?.status === 'live' ? `
      <section class="panel">
        <div class="panel-head"><h2>Purge cache</h2></div>
        <form class="row" data-form="purge-urls">
          <input name="paths" placeholder="/styles.css, /blog/*" aria-label="Paths to purge" class="grow" />
          <button class="btn" type="submit">Purge paths</button>
          <button class="btn danger" type="button" data-action="purge-all">Purge everything</button>
        </form>
        <p class="muted small">Purges reach every edge location within a few minutes.</p>
      </section>` : '';
    const routing = site.routing || { routes: [], spa: false };
    const routeLines = routing.routes.map((r) => `${r.path} ${r.origin}`).join('\n');
    const policy = site.bucketPolicy ? JSON.stringify(site.bucketPolicy, null, 2) : '';
    const routes = cdn && cdn.mode !== 'function' ? `
      <form class="panel" data-form="site-routing">
        <div class="panel-head"><h2>Path routing</h2>${routing.routes.length ? `<span class="pill">${routing.routes.length} ${routing.routes.length === 1 ? 'route' : 'routes'}</span>` : ''}</div>
        <p class="muted">Send some paths to another origin, such as <code>/api/*</code> to your API, while the rest of the site comes from the origin above. One route per line: a path (end it with <code>*</code> to include everything under it), a space, then the origin’s host name.</p>
        <label class="field">Routes
          <textarea name="routes" rows="${Math.min(12, Math.max(4, routing.routes.length + 1))}" class="mono" placeholder="/api/* api.example.net&#10;/auth/* my-api.execute-api.us-east-1.amazonaws.com" spellcheck="false">${esc(routeLines)}</textarea>
        </label>
        <label class="check"><input type="checkbox" name="spa"${routing.spa ? ' checked' : ''} /> Single-page app: page paths without a file extension (like <code>/account/orders</code>) get <code>/index.html</code></label>
        <p class="form-error" hidden></p>
        <div class="row"><button class="btn primary" type="submit">Save routing</button></div>
        <p class="muted small">Routed origins get your visitors’ requests as they are, including sign-in headers and cookies, with their own host name. Changes reach every edge location within a minute.</p>
      </form>` : '';
    const bucket = policy ? `
      <section class="panel">
        <div class="panel-head"><h2>S3 bucket access</h2></div>
        <p class="muted">Your bucket stays private. Add this statement to its bucket policy so only this site’s CDN can read it. It includes a secret only this site sends, so other sites can’t read your bucket.</p>
        <pre class="snippet"><code>${esc(policy)}</code></pre>
        <button class="btn" type="button" data-action="cloud-copy" data-text="${esc(policy)}">Copy policy</button>
      </section>` : '';
    return `${head}${status}${form}${routes}${bucket}${purge}`;
  },
};

// ---- site security, email forwarding, DNSSEC and traffic (api/domains/edge.mjs, mail.mjs, dnssec.mjs, stats.mjs)

const COUNTRY_HINT = 'Two-letter codes, like CN, RU, KP';
const cdnLiveNote = (site) => (site.cdn?.status === 'live' ? '' : `<p class="notice">These rules run on the Lyrcloud CDN, so they apply once it’s on for ${esc(site.domain)}. <a class="link" href="#/zones/${encodeURIComponent(site.domain)}/cdn">Set up the CDN</a></p>`);
const redirectLines = (rules) => (rules || []).map((rule) => `${rule.from} ${rule.to}${rule.status === 301 ? '' : ` ${rule.status}`}`).join('\n');

// Under Attack mode: one switch, kept out of the rules form so it can be flipped fast during an attack.
const attackPanel = (site) => {
  const on = site.protect?.attack === 'on';
  return `<section class="panel${on ? ' callout' : ''}">
      <div class="panel-head"><h2>Under Attack mode</h2>${on ? '<span class="status bad">● On</span>' : '<span class="status">Off</span>'}</div>
      <p class="muted">${on
        ? 'Every visitor’s browser solves a short check (a few seconds) before the site loads, then passes freely for 24 hours. Bots and floods that can’t run JavaScript are stopped at the edge. Turn it off when the attack is over: APIs, webhooks and feeds that aren’t browsers can’t get through while it’s on.'
        : 'Under a flood or a bot attack? Turn this on and every visitor’s browser solves a short check before the site loads. Real people wait a few seconds, once a day. Bots that can’t run JavaScript are stopped at the edge.'}</p>
      <button class="btn ${on ? '' : 'danger'}" data-action="site-attack-mode" data-value="${on ? 'off' : 'on'}"${site.features?.edge ? '' : ' disabled'}>${on ? 'Turn off Under Attack mode' : 'Turn on Under Attack mode'}</button>
    </section>`;
};

siteViews.security = (site) => {
  const p = site.protect;
  const f = site.features || {};
  const head = pageHead('Security & rules', `Firewall, bot and IP rules, redirects and secure headers for <b>${esc(site.domain)}</b>`);
  if (!f.edge) return `${head}<section class="panel"><p class="muted">Security rules are being switched on. Check back shortly.</p></section>`;
  const ipMode = p.ips.allow.length ? 'allow' : 'block';
  const ipList = (ipMode === 'allow' ? p.ips.allow : p.ips.block).join('\n');
  return `
    ${head}
    ${cdnLiveNote(site)}
    ${attackPanel(site)}
    <form class="stack" data-form="site-protect">
      <section class="panel">
        <div class="panel-head"><h2>Firewall</h2>${p.firewall === 'on' ? '<span class="status ok">● On</span>' : '<span class="status">Off</span>'}</div>
        <label class="check-row"><input type="checkbox" name="firewall"${p.firewall === 'on' ? ' checked' : ''}${f.firewall ? '' : ' disabled'} /> Lyr Shield: block common attacks (SQL injection, cross-site scripting, path traversal, Log4Shell, probes for secret files, attack scanners) and networks on the Spamhaus DROP list, at the edge${f.firewall ? '' : ' <span class="muted">(coming soon: <a class="link" href="/contact/">contact us</a> to have it switched on)</span>'}</label>
        <label class="check-row"><input type="checkbox" name="bots"${p.bots === 'block' ? ' checked' : ''} /> Refuse automated tools (curl, scripts, headless browsers). Search engines that use a browser user agent still get through.</label>
        <label class="check-row"><input type="checkbox" name="headers"${p.headers ? ' checked' : ''} /> Add secure headers: HSTS, nosniff, frame and referrer policies (headers your site sends itself are kept)</label>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>IP addresses</h2></div>
        <div class="field-grid">
          <label class="field">Rule<select name="ipMode"><option value="block"${ipMode === 'block' ? ' selected' : ''}>Block these addresses</option><option value="allow"${ipMode === 'allow' ? ' selected' : ''}>Allow only these addresses</option></select></label>
          <label class="field">Addresses or ranges, one per line<textarea name="ips" rows="3" class="mono" placeholder="203.0.113.7&#10;198.51.100.0/24&#10;2001:db8::/32">${esc(ipList)}</textarea></label>
        </div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Countries</h2></div>
        <div class="field-grid">
          <label class="field">Rule<select name="countryMode"><option value="off"${p.countries.mode === 'off' ? ' selected' : ''}>No country rules</option><option value="block"${p.countries.mode === 'block' ? ' selected' : ''}>Block visitors from</option><option value="allow"${p.countries.mode === 'allow' ? ' selected' : ''}>Allow only visitors from</option></select></label>
          <label class="field">Countries<input name="countries" class="mono" placeholder="${COUNTRY_HINT}" value="${esc(p.countries.list.join(', '))}" /></label>
        </div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Redirects</h2></div>
        <label class="field">Main address<select name="canonical"><option value="off"${p.canonical === 'off' ? ' selected' : ''}>Serve both ${esc(site.domain)} and www</option><option value="www"${p.canonical === 'www' ? ' selected' : ''}>Send ${esc(site.domain)} to www.${esc(site.domain)}</option><option value="apex"${p.canonical === 'apex' ? ' selected' : ''}>Send www.${esc(site.domain)} to ${esc(site.domain)}</option></select></label>
        <label class="field">Path redirects, one per line: <code>from to [301|302|307|308]</code>. End both with <code>*</code> to keep the rest of the path.
          <textarea name="redirects" rows="4" class="mono" placeholder="/old-page /new-page&#10;/blog/* https://blog.example.com/* 302">${esc(redirectLines(p.redirects))}</textarea></label>
      </section>
      <p class="form-error" hidden></p>
      <div class="row"><button class="btn primary" type="submit">Save rules</button></div>
      <p class="muted small">Rules reach every CloudFront edge location within a minute. Blocked visitors see a short “Access denied” page; rate-limited ones get 429 Too Many Requests.</p>
    </form>`;
};

async function loadSiteMail(name) {
  sites.mailLoading = true;
  sites.mailFor = name;
  try {
    sites.mail = await domainsApi(`/domains/sites/${encodeURIComponent(name)}/email`);
    sites.mailError = '';
  } catch (error) {
    sites.mail = null;
    sites.mailError = error.message;
  }
  sites.mailLoading = false;
  if (currentRoute?.view === 'zone' && currentRoute.zone === name) render();
}

siteViews.email = (site) => {
  const head = pageHead('Email', `Forward mail sent to <b>@${esc(site.domain)}</b> to an inbox you already use`);
  if (!site.features?.email) return `${head}<section class="panel"><p class="muted">Email forwarding is being switched on. Check back shortly.</p></section>`;
  if (sites.mailError && sites.mailFor === site.domain) return `${head}<section class="panel"><p class="form-error">${esc(sites.mailError)}</p></section>`;
  const data = sites.mailFor === site.domain ? sites.mail : null;
  if (!data) return `${head}<section class="panel"><p class="muted">Loading…</p></section>`;
  const { email, destinations } = data;
  const confirmed = destinations.filter((d) => d.confirmed);
  const routes = email.routes.map((route) => `${route.local} ${route.to}`).join('\n') || (confirmed[0] ? `hello ${confirmed[0].address}\n* ${confirmed[0].address}` : '');
  const badge = email.status === 'on' ? '<span class="status ok">● Forwarding</span>' : email.status === 'setting-up' ? '<span class="status pending">◌ Setting up</span>' : '<span class="status">Off</span>';
  return `
    ${head}
    ${site.status !== 'active' ? '<p class="notice">Forwarding works once the domain’s nameservers point at Lyrcloud.</p>' : ''}
    <section class="panel">
      <div class="panel-head"><h2>Where mail goes</h2>${badge}</div>
      ${email.message ? `<p class="muted">${esc(email.message)}</p>` : ''}
      <form class="stack" data-form="site-email">
        <label class="field">One address per line: <code>name destination</code>. Use <code>*</code> to catch every other address.
          <textarea name="routes" rows="4" class="mono" placeholder="hello you@gmail.com&#10;* you@gmail.com">${esc(routes)}</textarea></label>
        <label class="check-row"><input type="checkbox" name="replaceMx" /> Replace the domain’s current mail servers (needed if it already receives mail elsewhere)</label>
        <p class="form-error" hidden></p>
        <div class="row">
          <button class="btn primary" type="submit"${confirmed.length ? '' : ' disabled'}>${email.status === 'off' ? 'Turn on forwarding' : 'Save'}</button>
          ${email.status !== 'off' ? '<button class="btn danger" type="button" data-action="site-email-off">Turn off</button>' : ''}
        </div>
        ${confirmed.length ? '' : '<p class="muted small">Add and confirm a destination below first.</p>'}
      </form>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Destinations</h2></div>
      <ul class="ns-list">${destinations.map((d) => `<li><code>${esc(d.address)}</code> ${d.confirmed ? '<span class="status ok">● Confirmed</span>' : '<span class="status pending">◌ Waiting for the link to be clicked</span>'}
        ${d.confirmed ? '' : `<button class="btn small" data-action="site-email-resend" data-value="${esc(d.address)}">Send again</button>`}
        <button class="btn small" data-action="site-email-remove" data-value="${esc(d.address)}">Remove</button></li>`).join('') || '<li class="muted">None yet.</li>'}</ul>
      <form class="row" data-form="site-email-destination">
        <input name="address" type="email" class="grow" placeholder="you@gmail.com" required aria-label="Destination address" />
        <button class="btn" type="submit">Add destination</button>
      </form>
      <p class="muted small">We e-mail each destination a confirmation link, so nobody can forward mail to an inbox that didn’t ask for it. Forwarded mail comes from forwarding@${esc(site.domain)} with the sender as Reply-To; spam and viruses are dropped.</p>
    </section>`;
};

function dnssecPanel(site) {
  if (!site.features?.dnssec) return '';
  const d = site.dnssec || { status: 'off' };
  const labels = { off: ['', 'Off'], signing: ['pending', 'Signing the zone…'], publishing: ['pending', 'Publishing at the registry…'], 'waiting-ds': ['pending', 'Waiting for the DS record'], on: ['ok', 'On'], unpublishing: ['pending', 'Turning off…'], 'remove-ds': ['pending', 'Remove the DS record'] };
  const [cls, label] = labels[d.status] || ['pending', d.status];
  const ds = d.ds ? `<dl class="facts"><dt>Key tag</dt><dd class="mono">${d.ds.keyTag}</dd><dt>Algorithm</dt><dd class="mono">${d.ds.algorithm} (ECDSA P-256)</dd><dt>Digest type</dt><dd class="mono">${d.ds.digestType} (SHA-256)</dd><dt>Digest</dt><dd class="mono wrap">${esc(d.ds.digest)} <button class="btn small" data-action="copy" data-value="${esc(d.ds.digest)}">Copy</button></dd></dl>` : '';
  const busy = !['off', 'on', 'waiting-ds'].includes(d.status);
  return `
    <section class="panel">
      <div class="panel-head"><h2>DNSSEC</h2><span class="status ${cls}">${cls === 'ok' ? '●' : '◌'} ${esc(label)}</span></div>
      <p class="muted">Signs ${esc(site.domain)}’s DNS answers so resolvers can tell they weren’t tampered with.${site.registered ? ' Lyrcloud publishes the DS record at the registry for you.' : ' Once the zone is signed, add the DS record below at your registrar.'}</p>
      ${d.message ? `<p>${esc(d.message)}</p>` : ''}
      ${['waiting-ds', 'remove-ds'].includes(d.status) || (d.status === 'on' && !site.registered) ? ds : ''}
      ${site.status !== 'active' ? '<p class="muted small">Available once the nameservers point at Lyrcloud.</p>'
        : d.status === 'off' ? '<button class="btn primary" data-action="site-dnssec" data-value="on">Turn on DNSSEC</button>'
          : `<button class="btn danger" data-action="site-dnssec" data-value="off"${busy ? ' disabled' : ''}>Turn off DNSSEC</button>`}
    </section>`;
}

async function loadSiteStats(name, range) {
  sites.statsLoading = true;
  sites.statsFor = `${name}|${range}`;
  try {
    sites.stats = (await domainsApi(`/domains/sites/${encodeURIComponent(name)}/stats?range=${encodeURIComponent(range)}`)).stats;
    sites.statsError = '';
  } catch (error) {
    sites.stats = null;
    sites.statsError = error.message;
  }
  sites.statsLoading = false;
  if (currentRoute?.view === 'zone' && currentRoute.zone === name) render();
}

const bytesText = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} KB` : `${n} B`);

siteViews.analytics = (site, route) => {
  const range = route.params?.get('range') || '7d';
  const tabs = [['24h', 'Last 24 hours'], ['7d', '7 days'], ['30d', '30 days']].map(([key, label]) => `<a class="btn small${key === range ? ' primary' : ''}" href="#/zones/${encodeURIComponent(site.domain)}/analytics?range=${key}">${label}</a>`).join('');
  const head = pageHead('Traffic', `Requests to <b>${esc(site.domain)}</b> through the Lyrcloud CDN`, `<div class="row">${tabs}</div>`);
  if (!site.features?.stats) return `${head}<section class="panel"><p class="muted">Traffic statistics are being switched on. Check back shortly.</p></section>`;
  if (site.cdn?.status !== 'live') return `${head}<section class="panel callout"><p>Traffic is counted for sites on the Lyrcloud CDN. <a class="link" href="#/zones/${encodeURIComponent(site.domain)}/cdn">Turn on the CDN</a> to see visitors, bandwidth and cache hits.</p></section>`;
  if (sites.statsError && sites.statsFor === `${site.domain}|${range}`) return `${head}<section class="panel"><p class="form-error">${esc(sites.statsError)}</p></section>`;
  const stats = sites.statsFor === `${site.domain}|${range}` ? sites.stats : null;
  if (!stats) return `${head}<section class="panel"><p class="muted">Counting requests…</p></section>`;
  const max = Math.max(1, ...stats.series.map((point) => point.requests));
  const stat = (label, value) => `<div class="stat"><span>${label}</span><strong>${value}</strong></div>`;
  const table = (title, rowsHtml) => `<section class="panel"><div class="panel-head"><h2>${title}</h2></div>${rowsHtml || '<p class="muted">No requests yet.</p>'}</section>`;
  return `
    ${head}
    <div class="stat-grid">
      ${stat('Requests', stats.requests.toLocaleString())}
      ${stat('Bandwidth', bytesText(stats.bytes))}
      ${stat('Served from cache', stats.cacheHitRate === null ? '—' : `${Math.round(stats.cacheHitRate * 100)}%`)}
      ${stat('Errors (4xx / 5xx)', `${stats.status['4xx'].toLocaleString()} / ${stats.status['5xx'].toLocaleString()}`)}
    </div>
    <section class="panel">
      <div class="panel-head"><h2>Requests over time</h2></div>
      ${stats.series.length ? `<ul class="bars">${stats.series.map((point) => `<li><span>${esc(range === '24h' ? String(point.at).slice(11, 16) : String(point.at).slice(5, 10))}</span><span class="bar" aria-hidden="true"><i style="width:${(point.requests / max) * 100}%"></i></span><b>${point.requests.toLocaleString()}</b></li>`).join('')}</ul>` : '<p class="muted">No requests in this period.</p>'}
    </section>
    <div class="grid-2">
      ${table('Top pages', stats.paths.length ? `<ul class="bars">${stats.paths.map((row) => `<li><span class="mono">${esc(row.path)}</span><b>${row.requests.toLocaleString()}</b></li>`).join('')}</ul>` : '')}
      ${table('Top countries', stats.countries.length ? `<ul class="bars">${stats.countries.map((row) => `<li><span>${esc(row.country)}</span><b>${row.requests.toLocaleString()}</b></li>`).join('')}</ul>` : '')}
    </div>
    <p class="muted small">From the CDN’s access logs, kept 30 days. Figures can trail live traffic by a few minutes.</p>`;
};

// Backups: the site's nightly restore points (api/domains/site-backups.mjs). How far back depends on the plan.
async function loadSiteBackups(name) {
  sites.backupsLoading = true;
  sites.backupsFor = name;
  try {
    sites.backups = await domainsApi(`/domains/sites/${encodeURIComponent(name)}/backups`);
    sites.backupsError = '';
  } catch (error) {
    sites.backups = null;
    sites.backupsError = error.message;
  }
  sites.backupsLoading = false;
  if (currentRoute?.view === 'zone' && currentRoute.zone === name) render();
}

async function loadSiteBackupPoint(name, id) {
  sites.backupPointLoading = true;
  sites.backupPointFor = `${name}|${id}`;
  try {
    sites.backupPoint = await domainsApi(`/domains/sites/${encodeURIComponent(name)}/backups/${encodeURIComponent(id)}`);
    sites.backupPointError = '';
  } catch (error) {
    sites.backupPoint = null;
    sites.backupPointError = error.message;
  }
  sites.backupPointLoading = false;
  if (currentRoute?.view === 'zone' && currentRoute.zone === name) render();
}

const KEEP_TEXT = { launch: 'the last 7 days', scale: 'the last 30 days', enterprise: 'the last 30 days and the last 12 months' };

siteViews.backups = (site, route) => {
  const head = pageHead('Backups', `Every night Lyrcloud keeps a copy of <b>${esc(site.domain)}</b>’s DNS records and security rules. Put them back as they were on any night your plan reaches.`);
  if (sites.backupsError && sites.backupsFor === site.domain) return `${head}<section class="panel"><p class="form-error">${esc(sites.backupsError)}</p></section>`;
  const b = sites.backupsFor === site.domain ? sites.backups : null;
  if (!b) return `${head}<section class="panel"><p class="muted">Loading restore points…</p></section>`;
  const at = route.params?.get('at') || '';
  const reach = `<p class="muted small">Your ${esc(planName(b.plan))} plan keeps ${KEEP_TEXT[b.plan] || KEEP_TEXT.launch}.${b.plan !== 'enterprise' ? ' <a class="link" href="#/plans">Upgrade</a> to go further back.' : ''}</p>`;
  if (!b.points.length) return `${head}<section class="panel"><p class="muted">No restore points yet. The first one is made tonight.</p>${reach}</section>`;
  const label = (p) => (p.kind === 'monthly' ? `${new Date(`${p.id}-01T12:00:00Z`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })} (monthly)` : new Date(`${p.id}T12:00:00Z`).toLocaleDateString(undefined, { dateStyle: 'medium' }));
  const list = `<section class="panel">
      <div class="panel-head"><h2>Restore points</h2></div>
      <div class="row">${b.points.map((p) => `<a class="btn small${p.id === at ? ' primary' : ''}" href="#/zones/${encodeURIComponent(site.domain)}/backups?at=${encodeURIComponent(p.id)}">${esc(label(p))}</a>`).join('')}</div>
      ${reach}
    </section>`;
  if (!at) return `${head}${list}<section class="panel"><p class="muted">Pick a night to see what restoring it would change.</p></section>`;
  const key = `${site.domain}|${at}`;
  if (sites.backupPointError && sites.backupPointFor === key) return `${head}${list}<section class="panel"><p class="form-error">${esc(sites.backupPointError)}</p></section>`;
  const p = sites.backupPointFor === key ? sites.backupPoint : null;
  if (!p) return `${head}${list}<section class="panel"><p class="muted">Reading that night’s copy…</p></section>`;
  const rec = (r) => `<span class="mono">${esc(r.type)} ${esc(r.label)}</span> <span class="muted small">${esc(r.values.join(', '))}</span>`;
  const r = p.restore;
  const same = !r.add.length && !r.remove.length && !r.change.length;
  const rows = [
    ...r.add.map((x) => `<li><span><span class="status ok">Add back</span> ${rec(x)}</span></li>`),
    ...r.change.map((x) => `<li><span><span class="status pending">Change</span> ${rec(x.before)} → <span class="muted small">${esc(x.after.values.join(', '))}</span></span></li>`),
    ...r.remove.map((x) => `<li><span><span class="status bad">Remove</span> ${rec(x)} <span class="muted small">(added since)</span></span></li>`),
  ];
  return `${head}${list}
    <section class="panel">
      <div class="panel-head"><h2>${esc(label(p.point))}</h2><button class="btn small" data-action="site-backup-download">Download zone file</button></div>
      ${same ? '<p class="muted">Your DNS records are the same as that night.</p>' : `<p>Restoring puts your DNS records back as they were:</p><ul class="bars events-list">${rows.join('')}</ul>`}
      ${r.rulesDiffer ? `<label class="check-row"><input type="checkbox" id="restore-rules" /> Also put the security rules (firewall, IP lists, countries, redirects) back as they were</label>` : ''}
      <p class="muted small">Name servers, the CDN’s records and its HTTPS certificate records are never changed by a restore.</p>
      ${same && !r.rulesDiffer ? '' : `<p><button class="btn primary" data-action="site-backup-restore" data-id="${esc(p.point.id)}">Restore</button></p>`}
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Records that night</h2><span class="muted small">${p.records.length}</span></div>
      <ul class="bars events-list">${p.records.map((x) => `<li><span>${rec(x)}</span></li>`).join('')}</ul>
    </section>`;
};

// DMARC reports: who sends mail as the domain, from the aggregate reports mailbox providers send dmarc@lyrcloud.com.
async function loadSiteDmarc(name, range) {
  sites.dmarcLoading = true;
  sites.dmarcFor = `${name}|${range}`;
  try {
    const [dmarc, check] = await Promise.all([
      domainsApi(`/domains/sites/${encodeURIComponent(name)}/dmarc?range=${encodeURIComponent(range)}`),
      fetch(`${DOMAINS_API_BASE}/public/email-check?domain=${encodeURIComponent(name)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    sites.dmarc = { ...dmarc, check };
    sites.dmarcError = '';
  } catch (error) {
    sites.dmarc = null;
    sites.dmarcError = error.message;
  }
  sites.dmarcLoading = false;
  if (currentRoute?.view === 'zone' && currentRoute.zone === name) render();
}

const POLICY_TEXT = {
  none: ['Monitor', 'Mail that fails is delivered as usual. Start here while you find every service that sends as you.'],
  quarantine: ['Quarantine', 'Mail that fails goes to spam.'],
  reject: ['Reject', 'Mail that fails is refused. The strongest protection against people sending as your domain.'],
};

siteViews.dmarc = (site, route) => {
  const range = route.params?.get('range') || '30d';
  const key = `${site.domain}|${range}`;
  const tabs = [['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days']].map(([k, label]) => `<a class="btn small${k === range ? ' primary' : ''}" href="#/zones/${encodeURIComponent(site.domain)}/dmarc?range=${k}">${label}</a>`).join('');
  const head = pageHead('DMARC reports', `Who sends email as <b>${esc(site.domain)}</b>, and whether it passes SPF and DKIM`, `<div class="row">${tabs}</div>`);
  if (sites.dmarcError && sites.dmarcFor === key) return `${head}<section class="panel"><p class="form-error">${esc(sites.dmarcError)}</p></section>`;
  const d = sites.dmarcFor === key ? sites.dmarc : null;
  if (!d) return `${head}<section class="panel"><p class="muted">Reading reports…</p></section>`;
  const r = d.dmarc;
  const policy = (d.record?.match(/(?:^|;)\s*p=([a-z]+)/i)?.[1] || 'none').toLowerCase();
  const rate = r.messages ? r.pass / r.messages : null;
  const pct = (n, of) => (of ? `${Math.round((n / of) * 100)}%` : '—');
  const ready = rate !== null && rate >= 0.98 && r.messages >= 100;
  const policyButtons = Object.entries(POLICY_TEXT).map(([p, [label, text]]) => `<label class="check-row"><input type="radio" name="dmarc-policy" value="${p}"${p === policy ? ' checked' : ''} data-action="site-dmarc-policy" /> <b>${label}</b> <span class="muted">${text}</span></label>`).join('');
  const recordPanel = `<section class="panel${d.reporting ? '' : ' callout'}">
      <div class="panel-head"><h2>Your DMARC record</h2>${d.reporting ? '<span class="status ok">● Reports come here</span>' : '<span class="status">Not reporting here</span>'}</div>
      <p class="mono small">${d.record ? `_dmarc.${esc(site.domain)} TXT “${esc(d.record)}”` : 'No DMARC record yet.'}</p>
      ${d.reporting ? '' : `<p>Add <span class="mono">${esc(d.address)}</span> as a report address and mailbox providers (Gmail, Outlook, Yahoo and others) send a daily report of every message sent as ${esc(site.domain)}. Your other report addresses are kept.</p>
      <p><button class="btn primary" data-action="site-dmarc-policy" data-value="${policy}">Send reports to Lyrcloud</button></p>`}
      ${d.reporting ? `<h3>Policy for mail that fails</h3>${policyButtons}
      <p class="muted small">${ready ? `${pct(r.pass, r.messages)} of your mail passed over ${range}: you can move to Quarantine, then Reject.` : 'Stay on Monitor until nearly all your mail passes (98% or more), or real mail from a service you forgot could be lost.'}</p>` : ''}
    </section>`;
  const stat = (label, value) => `<div class="stat"><span>${label}</span><strong>${value}</strong></div>`;
  const STATE = { pass: ['ok', 'Pass'], warn: ['pending', 'Needs work'], fail: ['bad', 'Fail'], info: ['', 'Optional'] };
  const checkPanel = d.check ? `<section class="panel">
      <div class="panel-head"><h2>Email security check: grade ${esc(d.check.grade)}</h2><a class="link small" href="/tools/email-check/?domain=${encodeURIComponent(site.domain)}" target="_blank" rel="noopener">Share</a></div>
      <ul class="bars events-list">${d.check.checks.map((c) => `<li><span><b>${esc(c.label)}</b> <span class="status ${STATE[c.status][0]}">${STATE[c.status][1]}</span><br><span class="muted small">${esc(c.detail)}${c.fix ? ` Fix: ${esc(c.fix)}` : ''}</span></span></li>`).join('')}</ul>
    </section>` : '';
  if (!r.messages) return `${head}${recordPanel}${checkPanel}<section class="panel"><p class="muted">${d.reporting ? 'No reports yet. They arrive once a day from each provider, so the first ones show up within 24–48 hours.' : 'Reports show up here once they’re sent to Lyrcloud.'}</p></section>`;
  const max = Math.max(1, ...r.series.map((p) => p.messages));
  return `
    ${head}
    ${recordPanel}
    <div class="stat-grid">
      ${stat('Messages reported', r.messages.toLocaleString())}
      ${stat('Passed DMARC', pct(r.pass, r.messages))}
      ${stat('Failed', (r.messages - r.pass).toLocaleString())}
      ${stat('Reports received', r.reports.toLocaleString())}
    </div>
    <section class="panel">
      <div class="panel-head"><h2>Messages per day</h2></div>
      <ul class="bars">${r.series.map((p) => `<li><span>${esc(p.date.slice(5))}</span><span class="bar" aria-hidden="true"><i style="width:${(p.messages / max) * 100}%"></i></span><b>${p.messages.toLocaleString()} <span class="muted small">${pct(p.pass, p.messages)} pass</span></b></li>`).join('')}</ul>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Sending sources</h2></div>
      <div class="table-scroll"><table class="table"><thead><tr><th>Source</th><th>Messages</th><th>DMARC</th><th>SPF</th><th>DKIM</th></tr></thead><tbody>
      ${r.sources.map((s) => `<tr><td><span class="mono">${esc(s.ip)}</span>${s.host ? `<br><span class="muted small">${esc(s.host)}</span>` : ''}</td><td>${s.messages.toLocaleString()}</td><td>${s.pass === s.messages ? '<span class="status ok">● ' : s.pass ? '<span class="status">' : '<span class="status bad">● '}${pct(s.pass, s.messages)}</span></td><td>${pct(s.spf, s.messages)}</td><td>${pct(s.dkim, s.messages)}</td></tr>`).join('')}
      </tbody></table></div>
      <p class="muted small">A source that fails is either a service you use that isn’t set up yet (add it to SPF or turn on its DKIM signing) or someone sending as you.</p>
    </section>
    ${checkPanel}
    <section class="panel"><div class="panel-head"><h2>Reported by</h2></div>
      <ul class="bars events-list">${r.reporters.map((o) => `<li><span>${esc(o.org)}</span><b>${o.messages.toLocaleString()}</b></li>`).join('')}</ul>
    </section>
    <p class="muted small">Last report ${r.lastReportAt ? formatDate(r.lastReportAt) : '—'}. Reports are kept 120 days.</p>`;
};

// Security events: requests the edge refused for this site (Lyr Shield and the owner's own rules).
async function loadSiteEvents(name, range) {
  sites.eventsLoading = true;
  sites.eventsFor = `${name}|${range}`;
  try {
    const answer = await domainsApi(`/domains/sites/${encodeURIComponent(name)}/security?range=${encodeURIComponent(range)}`);
    sites.events = answer.security;
    sites.eventsAlerts = answer.alerts;
    sites.eventsError = '';
  } catch (error) {
    sites.events = null;
    sites.eventsError = error.message;
  }
  sites.eventsLoading = false;
  if (currentRoute?.view === 'zone' && currentRoute.zone === name) render();
}

siteViews.events = (site, route) => {
  const range = route.params?.get('range') || '7d';
  const key = `${site.domain}|${range}`;
  const tabs = [['24h', 'Last 24 hours'], ['7d', '7 days'], ['30d', '30 days']].map(([k, label]) => `<a class="btn small${k === range ? ' primary' : ''}" href="#/zones/${encodeURIComponent(site.domain)}/events?range=${k}">${label}</a>`).join('');
  const head = pageHead('Security events', `Requests to <b>${esc(site.domain)}</b> stopped at the edge`, `<div class="row">${tabs}</div>`);
  if (!site.features?.security) return `${head}<section class="panel"><p class="muted">Security events are being switched on. Check back shortly.</p></section>`;
  const alertsOn = sites.eventsFor === key ? sites.eventsAlerts !== false : site.securityAlerts !== false;
  const alerts = `<section class="panel">
      <div class="panel-head"><h2>Attack emails</h2>
        <button class="btn small${alertsOn ? '' : ' primary'}" data-action="site-attack-alerts" data-value="${alertsOn ? 'off' : 'on'}">${alertsOn ? 'Turn off' : 'Turn on'}</button></div>
      <p class="muted">${alertsOn ? 'We email you when Lyr Shield blocks a burst of attacks on this site, at most once a day.' : 'Attack emails are off for this site.'}</p>
    </section>`;
  const protect = site.protect || {};
  const callout = site.cdn?.status !== 'live'
    ? `<section class="panel callout"><p>Lyr Shield guards sites on the Lyrcloud CDN. <a class="link" href="#/zones/${encodeURIComponent(site.domain)}/cdn">Turn on the CDN</a>, then switch on the firewall under Security &amp; rules.</p></section>`
    : protect.firewall !== 'on' ? `<section class="panel callout"><p>The Lyr Shield firewall is off for this site, so only your own IP and bot rules block requests. <a class="link" href="#/zones/${encodeURIComponent(site.domain)}/security">Switch it on</a> (free).</p></section>` : '';
  if (sites.eventsError && sites.eventsFor === key) return `${head}${callout}<section class="panel"><p class="form-error">${esc(sites.eventsError)}</p></section>${alerts}`;
  const ev = sites.eventsFor === key ? sites.events : null;
  if (!ev) return `${head}${callout}<section class="panel"><p class="muted">Looking for blocked requests…</p></section>${alerts}`;
  const stat = (label, value) => `<div class="stat"><span>${label}</span><strong>${value}</strong></div>`;
  const max = Math.max(1, ...ev.series.map((point) => point.blocked));
  const blockedIps = new Set(protect.ips?.block || []);
  const allowList = (protect.ips?.allow || []).length > 0;
  const ipRow = (row) => `<li><span class="mono">${esc(row.ip)}</span><b>${row.blocked.toLocaleString()}</b>${
    blockedIps.has(row.ip) ? '<span class="muted small">Blocked</span>'
      : allowList ? '' : `<button class="btn small" data-action="site-block-ip" data-value="${esc(row.ip)}">Block</button>`}</li>`;
  const when = (at) => esc(String(at || '').slice(0, 16).replace('T', ' '));
  return `
    ${head}
    ${callout}
    <div class="stat-grid">
      ${stat('Requests blocked', ev.blocked.toLocaleString())}
      ${stat('By Lyr Shield', ev.byShield.toLocaleString())}
      ${stat('By your rules', ev.byRules.toLocaleString())}
      ${stat('Attacking IPs (top)', ev.ips.length.toLocaleString())}
    </div>
    <section class="panel">
      <div class="panel-head"><h2>Blocked over time</h2></div>
      ${ev.series.length ? `<ul class="bars">${ev.series.map((point) => `<li><span>${esc(range === '24h' ? String(point.at).slice(11, 16) : String(point.at).slice(5, 10))}</span><span class="bar" aria-hidden="true"><i style="width:${(point.blocked / max) * 100}%"></i></span><b>${point.blocked.toLocaleString()}</b></li>`).join('')}</ul>` : '<p class="muted">Nothing blocked in this period.</p>'}
    </section>
    <div class="grid-2">
      <section class="panel"><div class="panel-head"><h2>What was blocked</h2></div>
        ${ev.reasons.length ? `<ul class="bars events-list">${ev.reasons.map((row) => `<li><span>${esc(row.reason)} <span class="muted small">${esc(row.source)}</span></span><b>${row.blocked.toLocaleString()}</b></li>`).join('')}</ul>` : '<p class="muted">Nothing yet.</p>'}
      </section>
      <section class="panel"><div class="panel-head"><h2>Top attacking IPs</h2></div>
        ${ev.ips.length ? `<ul class="bars events-ips">${ev.ips.map(ipRow).join('')}</ul>` : '<p class="muted">Nothing yet.</p>'}
      </section>
    </div>
    <section class="panel">
      <div class="panel-head"><h2>Latest blocked requests</h2></div>
      ${ev.recent.length ? `<div class="table-scroll"><table class="table"><thead><tr><th>Time (UTC)</th><th>Why</th><th>By</th><th>Host</th><th>IP</th></tr></thead><tbody>${ev.recent.map((row) => `<tr><td>${when(row.at)}</td><td>${esc(row.reason)}</td><td>${esc(row.source)}</td><td>${esc(row.host)}</td><td class="mono">${esc(row.ip)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Nothing blocked in this period.</p>'}
    </section>
    ${alerts}
    ${attackPanel(site)}
    <p class="muted small">From the edge function’s logs. Figures can trail live traffic by a few minutes.</p>`;
};

// ------------------------------------------------------------------ admin console

const DAY = 86_400_000;
const within = (iso, days) => Boolean(iso) && Date.now() - new Date(iso).getTime() < days * DAY;
const countBy = (list, key) => list.reduce((counts, item) => ({ ...counts, [key(item)]: (counts[key(item)] || 0) + 1 }), {});

function bars(counts, labels = {}) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0) || 1;
  return `<ul class="bars">${Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([key, count]) => `<li><span>${esc(labels[key] || key)}</span><span class="bar" aria-hidden="true"><i style="width:${(count / total) * 100}%"></i></span><b>${count}</b></li>`)
    .join('')}</ul>`;
}

const userLabel = (user) => user.name || user.email || user.userId;

const adminTabs = {
  projects: () => adminProjectsTab(),
  overview() {
    const users = adminUsers.list;
    const stat = (label, value, href) => `<a class="stat" href="${href}"><span>${label}</span><strong>${value}</strong></a>`;
    const recent = users.slice(0, 5)
      .map((user) => `<li><b>${esc(userLabel(user))}</b> <span class="muted">${user.lastLoginAt ? formatDate(user.lastLoginAt) : '—'}</span></li>`)
      .join('');
    return `
      <div class="stat-grid">
        ${stat('Accounts', users.length, '#/admin?tab=users')}
        ${stat('Active · 7 days', users.filter((user) => within(user.lastLoginAt, 7)).length, '#/admin?tab=users')}
        ${stat('New · 7 days', users.filter((user) => within(user.createdAt, 7)).length, '#/admin?tab=users')}
        ${stat('Admins', users.filter((user) => isStaff(user.role)).length, '#/admin?tab=users')}
      </div>
      <div class="grid-2">
        <section class="panel"><div class="panel-head"><h2>Plans</h2></div>${bars(countBy(users, (user) => user.plan), Object.fromEntries(PLAN_IDS.map((id) => [id, planName(id)])))}</section>
        <section class="panel"><div class="panel-head"><h2>Sign-in methods</h2></div>${bars(countBy(users, (user) => user.provider || 'Unknown'), PROVIDER_LABELS)}</section>
      </div>
      <section class="panel">
        <div class="panel-head"><h2>Recent sign-ins</h2><a href="#/admin?tab=users">All users →</a></div>
        <ul class="recent-list">${recent || '<li class="muted">No accounts yet.</li>'}</ul>
        ${users.some((user) => user.disabled) ? `<p class="muted">${users.filter((user) => user.disabled).length} disabled account(s).</p>` : ''}
      </section>`;
  },

  users(isSuper) {
    const { q, role } = adminFilter;
    const rows = adminUsers.list.filter((user) => role === 'all' || (role === 'disabled' ? user.disabled : user.role === role));
    const badge = (cls, text) => `<span class="badge ${cls}">${text}</span>`;
    const card = (user) => {
      const self = user.userId === profile.userId;
      const manageable = canManage(profile.role, user.role);
      const actions = manageable
        ? `<div class="user-actions">
            <button class="btn small" data-action="admin-edit" data-id="${esc(user.userId)}">${adminEditing === user.userId ? 'Close' : 'Edit'}</button>
            ${isSuper ? `<button class="btn small" data-action="admin-role" data-id="${esc(user.userId)}" data-role="${user.role === 'admin' ? 'user' : 'admin'}">${user.role === 'admin' ? 'Remove admin' : 'Make admin'}</button>` : ''}
            <button class="btn small${user.disabled ? '' : ' danger'}" data-action="admin-disable" data-id="${esc(user.userId)}" data-disabled="${!user.disabled}">${user.disabled ? 'Enable' : 'Disable'}</button>
            <button class="btn small" data-action="admin-sign-out" data-id="${esc(user.userId)}">Sign out everywhere</button>
            ${isSuper ? `<button class="btn small danger" data-action="admin-delete" data-id="${esc(user.userId)}">Delete</button>` : ''}
          </div>`
        : '';
      const editor = adminEditing === user.userId && manageable
        ? `<form class="user-editor" data-form="admin-edit-user" data-id="${esc(user.userId)}">
            <label>Name<input name="name" value="${esc(user.name || '')}" maxlength="120" placeholder="${esc(user.email || '')}" /></label>
            <label>Plan<select name="plan">${PLAN_IDS.map((id) => `<option value="${id}"${id === user.plan ? ' selected' : ''}>${planName(id)}</option>`).join('')}</select></label>
            <label>For<select name="planMonths"><option value="">${user.planUntil ? `Keep (until ${esc(new Date(user.planUntil).toLocaleDateString())})` : 'No end'}</option>${[1, 3, 6, 12, 24].map((m) => `<option value="${m}">${m} month${m === 1 ? '' : 's'} free, then Launch</option>`).join('')}</select></label>
            <button class="btn primary" type="submit">Save</button>
          </form>`
        : '';
      return `
        <li class="user-card" data-search="${esc(`${user.name || ''} ${user.email || ''} ${user.provider || ''} ${user.role} ${user.plan}`.toLowerCase())}">
          <div class="user-main">
            <div class="user-who"><b>${esc(userLabel(user))}</b><small class="muted mono">${esc(user.email || '—')}</small></div>
            <div class="badges">
              ${badge(`role-badge role-${esc(user.role)}`, ROLE_LABELS[user.role] || esc(user.role))}
              ${badge('plan-badge', `${esc(planName(user.plan))} plan${user.planUntil ? ` until ${esc(new Date(user.planUntil).toLocaleDateString())}` : ''}${user.planGranted ? ' (free)' : ''}`)}
              ${badge('', esc(PROVIDER_LABELS[user.provider] || user.provider || '—'))}
              ${user.disabled ? badge('badge-danger', 'Disabled') : ''}
              ${self ? badge('', 'You') : ''}
              <small class="muted">Joined ${user.createdAt ? new Date(user.createdAt).toLocaleDateString() : '—'} · last sign-in ${user.lastLoginAt ? formatDate(user.lastLoginAt) : '—'}</small>
            </div>
          </div>
          ${actions}
          ${editor}
        </li>`;
    };
    return `
      <section class="panel">
        <div class="admin-toolbar">
          <input type="search" id="admin-search" placeholder="Search name, email, plan or sign-in method" value="${esc(q)}" aria-label="Search users" />
          <select data-action="admin-role-filter" aria-label="Filter users">
            ${[['all', 'Everyone'], ['superadmin', 'Super admin'], ['admin', 'Admins'], ['user', 'Users'], ['disabled', 'Disabled']]
              .map(([id, label]) => `<option value="${id}"${id === role ? ' selected' : ''}>${label}</option>`).join('')}
          </select>
        </div>
        <p class="muted admin-hint">${isSuper ? 'You can manage every account except your own. Destructive actions need a second tap.' : 'You can manage regular users. Only the super admin can manage admins or delete accounts.'}</p>
        <ul class="user-list">${rows.map(card).join('') || '<li class="muted">No accounts match.</li>'}</ul>
        <p class="muted" id="admin-no-match" hidden>No accounts match your search.</p>
      </section>`;
  },

  settings(isSuper) {
    if (adminSettings.error) return `<section class="panel"><p class="form-error">${esc(adminSettings.error)}</p></section>`;
    if (!adminSettings.data) return '<section class="panel"><p class="muted">Loading settings…</p></section>';
    const { announcement, updatedAt } = adminSettings.data;
    return `
      <section class="panel">
        <div class="panel-head"><h2>Dashboard announcement</h2>${updatedAt ? `<span class="muted">Updated ${formatDate(updatedAt)}</span>` : ''}</div>
        <p class="muted">Shown at the top of every signed-in user’s dashboard. Leave empty to hide it.</p>
        <form data-form="admin-settings" class="stack">
          <textarea name="announcement" rows="3" maxlength="500"${isSuper ? '' : ' disabled'} placeholder="e.g. Scheduled maintenance on Saturday 02:00–03:00 UTC">${esc(announcement)}</textarea>
          ${isSuper ? '<div class="row"><button class="btn primary" type="submit">Save announcement</button></div>' : '<p class="muted">Only the super admin can change site settings.</p>'}
        </form>
      </section>
      ${adminUpdatesPanel(isSuper)}
      ${adminGithubAppPanel(isSuper)}
      <section class="panel">
        <div class="panel-head"><h2>Access rules</h2></div>
        <dl class="facts">
          <dt>Super admin</dt><dd>The configured owner email, signed in with Google. Can’t be changed, disabled or deleted here.</dd>
          <dt>Admins</dt><dd>See every account; manage plans, access and sessions for regular users.</dd>
          <dt>Users</dt><dd>Manage their own websites, functions and plan.</dd>
        </dl>
      </section>`;
  },
};

function adminUpdatesPanel(isSuper) {
  const data = adminUpdates.data;
  if (!data) return '';
  const sending = adminUpdates.sending;
  const history = data.updates.length
    ? `<ul class="update-list">${data.updates.map((update) => `
        <li><b>${esc(update.subject)}</b><span class="muted">${formatDate(update.sentAt)} · ${update.sent} sent${update.failed ? ` · ${update.failed} failed` : ''}</span></li>`).join('')}</ul>`
    : '<p class="muted">No updates sent yet.</p>';
  return `
    <section class="panel">
      <div class="panel-head"><h2>Email an update</h2><span class="muted">${data.recipients} subscribed</span></div>
      <p class="muted">Goes to every active account with product updates turned on. Each email has an unsubscribe link.</p>
      ${data.mailEnabled ? '' : '<p class="form-error">Email sending isn’t set up on the server yet.</p>'}
      ${isSuper
        ? `<form data-form="admin-update" class="stack">
            <label class="field">Subject<input name="subject" maxlength="150" required placeholder="e.g. Edge functions are now in beta"${sending ? ' disabled' : ''} /></label>
            <label class="field">Message<textarea name="message" rows="6" maxlength="5000" required placeholder="Plain text. Blank lines start new paragraphs; https:// links become clickable."${sending ? ' disabled' : ''}></textarea></label>
            <div class="row"><button class="btn primary" type="submit"${sending || !data.mailEnabled ? ' disabled' : ''}>${sending ? esc(sending) : `Send to ${data.recipients} account${data.recipients === 1 ? '' : 's'}`}</button></div>
          </form>`
        : '<p class="muted">Only the super admin can send updates.</p>'}
      <h3>Sent</h3>
      ${history}
    </section>`;
}

// ------------------------------------------------------------------ Lyrcloud Projects

// Import any git repository, build it and host it at <name>.lyrcloud.app (the projects API).
const projects = { data: null, error: '', loading: false, repos: null, reposError: '', detail: null, detailError: '', logs: {}, openLog: null };
const adminProjects = { list: null, error: '', loading: false };
const adminGithubApp = { data: null, error: '', loading: false };
let projectsTimer = null;

const projectsApi = (path, options) => api(path, options, PROJECTS_API_BASE);
// Projects stays hidden until its API is deployed and PROJECTS_API_BASE (src/auth.js) points at it.
const PROJECTS_ENABLED = !PROJECTS_API_BASE.endsWith('.invalid');

const DEPLOY_STATUS = {
  queued: ['pending', '◌ Queued'], building: ['pending', '◌ Building'], live: ['ok', '● Live'], ready: ['', 'Ready'],
  failed: ['bad', '✕ Failed'], expired: ['', 'Expired'], disabled: ['bad', '✕ Disabled'],
};
const deployBadge = (status) => {
  const [cls, label] = DEPLOY_STATUS[status] || ['', esc(status || '—')];
  return `<span class="status ${cls}">${label}</span>`;
};
const SOURCE_LABELS = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket', codeberg: 'Codeberg', git: 'Git' };
const isWorking = (status) => status === 'queued' || status === 'building';

async function loadProjects() {
  projects.loading = true;
  try {
    projects.data = await projectsApi('/projects');
    projects.error = '';
  } catch (error) {
    projects.error = error.message;
  }
  projects.loading = false;
  if (currentRoute?.view.startsWith('project')) render();
}

async function loadProject(id) {
  try {
    projects.detail = await projectsApi(`/projects/${encodeURIComponent(id)}`);
    projects.detailError = '';
  } catch (error) {
    projects.detailError = error.message;
  }
  if (currentRoute?.view === 'project' && currentRoute.projectId === id) render();
}

async function loadRepos() {
  projects.repos = [];
  try {
    projects.repos = (await projectsApi('/projects/github/repos')).repos;
  } catch (error) {
    projects.reposError = error.message;
  }
  if (currentRoute?.view === 'projects' || currentRoute?.view === 'workspace') render();
}

// Loads what the current projects page needs, and polls while a build is running.
function projectsAfterRender(route) {
  clearTimeout(projectsTimer);
  if (!projects.data && !projects.loading && !projects.error) loadProjects();
  if (route.view === 'projects' && route.params.get('new') && projects.data?.github.connected && !projects.repos) loadRepos();
  const github = route.params.get('github');
  if (github) {
    toast(github === 'connected' ? 'GitHub connected' : 'GitHub wasn’t connected');
    history.replaceState(null, '', '#/projects');
    projects.data = null;
    loadProjects();
  }
  if (route.view === 'project') {
    if (projects.detail?.project.projectId !== route.projectId && !projects.detailError) {
      projects.detail = null;
      loadProject(route.projectId);
      return;
    }
    if (projects.detail?.deployments.some((item) => isWorking(item.status))) {
      projectsTimer = setTimeout(() => currentRoute?.projectId === route.projectId && loadProject(route.projectId), 4000);
    }
  } else if (projects.data?.projects.some((item) => isWorking(item.status))) {
    projectsTimer = setTimeout(() => currentRoute?.view === 'projects' && loadProjects(), 5000);
  }
}

function githubPanel(github) {
  if (!github.available) return '';
  return github.connected
    ? `<section class="panel github-panel">
        <div><h3>GitHub connected</h3><p class="muted">Signed in as <b>@${esc(github.login)}</b>${github.repositorySelection === 'selected' ? ' · access to selected repositories' : ''}. Pushes to linked repositories deploy automatically.</p></div>
        <div class="row"><button class="btn" data-action="github-connect">Change access</button><button class="btn" data-action="github-disconnect">Disconnect</button></div>
      </section>`
    : `<section class="panel github-panel">
        <div><h3>Connect GitHub</h3><p class="muted">Import your private repositories, copy or fork projects into your account, and redeploy on every push.</p></div>
        <button class="btn primary" data-action="github-connect">Connect GitHub</button>
      </section>`;
}

function importView() {
  const { github, domain, limits } = projects.data;
  const atLimit = limits.used >= limits.projects;
  const repoOptions = !github.connected ? '' : projects.repos === null || (!projects.repos.length && !projects.reposError)
    ? '<option value="">Loading your repositories…</option>'
    : projects.repos.length
      ? projects.repos.map((repo) => `<option value="${esc(repo.fullName)}" data-branch="${esc(repo.defaultBranch)}">${esc(repo.fullName)}${repo.private ? ' 🔒' : ''}</option>`).join('')
      : `<option value="">${esc(projects.reposError || 'No repositories shared with Lyrcloud yet')}</option>`;
  const needsGithub = github.connected ? '' : ' disabled';
  return `
    ${pageHead('Import a project', 'From GitHub, GitLab, Bitbucket or any public git URL.', '<a class="btn" href="#/projects">Cancel</a>')}
    ${atLimit ? `<p class="form-error">You’re using all ${limits.projects} projects on your plan. <a href="#/plans">Upgrade</a> or delete a project first.</p>` : ''}
    <form class="panel import-form" data-form="project-import" data-kind="url" data-mode="deploy">
      <fieldset class="choice-row">
        <legend>Source</legend>
        <label class="choice"><input type="radio" name="kind" value="url" checked data-action="import-kind" /> <span><b>Git URL</b><small>Any public repository</small></span></label>
        <label class="choice"><input type="radio" name="kind" value="repo" data-action="import-kind"${needsGithub} /> <span><b>My GitHub</b><small>${github.connected ? `@${esc(github.login)}’s repositories` : 'Connect GitHub first'}</small></span></label>
      </fieldset>

      <label class="field only-url">Repository URL
        <input name="url" id="import-url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://github.com/owner/repo" />
        <small class="muted">GitHub, GitLab, Bitbucket, Codeberg or any https git URL. A “/tree/branch” link picks that branch.</small>
      </label>
      <label class="field only-url">Bitbucket access token <span class="muted small">optional: private repositories, and deploy on every push</span>
        <input name="bitbucketToken" type="password" autocomplete="off" placeholder="Repository access token" />
        <small class="muted">In Bitbucket: Repository settings → Access tokens → Create, with <b>Repositories: Read</b> and <b>Webhooks: Read and write</b>. Lyrcloud stores it encrypted and adds a webhook that redeploys on push.</small>
      </label>
      <label class="field only-repo">Repository
        <select name="repo" id="import-repo">${repoOptions}</select>
      </label>

      <fieldset class="choice-row only-url">
        <legend>What should Lyrcloud do?</legend>
        <label class="choice"><input type="radio" name="mode" value="deploy" checked data-action="import-mode" /> <span><b>Deploy it</b><small>Build and host it as it is</small></span></label>
        <label class="choice"><input type="radio" name="mode" value="copy" data-action="import-mode"${needsGithub} /> <span><b>Copy to my GitHub</b><small>A new repository you own</small></span></label>
        <label class="choice"><input type="radio" name="mode" value="fork" data-action="import-mode"${needsGithub} /> <span><b>Fork on GitHub</b><small>GitHub sources only</small></span></label>
      </fieldset>
      ${github.connected ? '' : github.available ? '<p class="muted only-url">Copy and fork need GitHub. <button class="text-link" type="button" data-action="github-connect">Connect GitHub</button></p>' : ''}
      <div class="only-copy grid-2">
        <label class="field">New repository name<input name="copyName" id="import-copy-name" maxlength="100" placeholder="my-site" /></label>
        <label class="check-row"><input type="checkbox" name="copyPrivate" checked /> Make it private</label>
      </div>

      <label class="field">Project name
        <span class="name-field"><input name="name" id="import-name" required maxlength="40" pattern="[a-z0-9][a-z0-9-]{1,38}[a-z0-9]" placeholder="my-site" autocomplete="off" spellcheck="false" /><span class="suffix">.${esc(domain)}</span></span>
        <small class="muted">Your site’s address. Lower-case letters, numbers and hyphens.</small>
      </label>

      <details class="advanced">
        <summary>Build settings</summary>
        <p class="muted">Leave blank to detect them: Lyrcloud finds npm, pnpm or yarn, runs the build script and publishes dist, build, out or public.</p>
        <div class="grid-2">
          <label class="field">Branch<input name="branch" placeholder="default branch" /></label>
          <label class="field">Root folder<input name="rootDir" placeholder="e.g. apps/web" /></label>
          <label class="field">Install command<input name="installCommand" placeholder="e.g. npm ci" /></label>
          <label class="field">Build command<input name="buildCommand" placeholder="e.g. npm run build" /></label>
          <label class="field">Output folder<input name="outputDir" placeholder="e.g. dist" /></label>
        </div>
      </details>
      <p class="form-error" role="alert" hidden></p>
      <div class="row"><button class="btn primary" type="submit"${atLimit ? ' disabled' : ''}>Import and deploy</button></div>
    </form>`;
}

function projectsView(route) {
  if (projects.error) return `${pageHead('Projects')}<section class="panel"><p class="form-error">${esc(projects.error)}</p><button class="btn" data-action="projects-retry">Try again</button></section>`;
  if (!projects.data) return `${pageHead('Projects')}<section class="panel"><p class="muted">Loading projects…</p></section>`;
  if (route.params.get('new')) return importView();
  const { projects: list, limits, github } = projects.data;
  const rows = list.map((item) => `
    <tr>
      <td><a class="link" href="#/projects/${item.projectId}">${esc(item.name)}</a><div class="muted mono">${esc(item.url.replace('https://', ''))}</div></td>
      <td>${item.github ? `GitHub · ${esc(item.github.fullName)}` : item.bitbucket ? `Bitbucket · ${esc(item.bitbucket.fullName)} <span class="muted small">· deploys on push</span>` : item.source ? `${SOURCE_LABELS[item.source.provider] || 'Git'} · ${esc(item.source.url.replace(/^https:\/\/[^/]+\//, ''))}` : '—'}</td>
      <td>${deployBadge(item.status)}</td>
      <td>${item.lastDeployAt ? formatDate(item.lastDeployAt) : '<span class="muted">—</span>'}</td>
    </tr>`).join('');
  return `
    ${pageHead('Projects', `Import any git repository and put it live at <span class="mono">name.${esc(projects.data.domain)}</span>.`, '<a class="btn primary" href="#/projects?new=1">+ Import project</a>')}
    ${githubPanel(github)}
    ${jiraPanel()}
    ${list.length
      ? `<section class="panel"><div class="table-scroll"><table class="table">
          <thead><tr><th>Project</th><th>Source</th><th>Status</th><th>Last deploy</th></tr></thead>
          <tbody>${rows}</tbody></table></div></section>`
      : `<section class="panel empty">
          <span class="empty-icon" aria-hidden="true">⇪</span>
          <h2>Put your first project live</h2>
          <p>Paste a link to any git repository. Lyrcloud builds it and gives it an address in about a minute.</p>
          <div class="row center"><a class="btn primary" href="#/projects?new=1">Import project</a></div>
        </section>`}
    <p class="muted">${limits.used} of ${limits.projects} projects on your ${esc(PLAN_INFO[limits.plan]?.name || limits.plan)} plan · ${limits.buildsPerDay} builds a day.</p>`;
}

// Jira: comment on the issues in each commit message when a deploy goes live.
function jiraPanel() {
  if (projects.jira === undefined && !projects.jiraLoading) {
    projects.jiraLoading = true;
    projectsApi('/projects/jira').then(({ jira }) => { projects.jira = jira; }, () => { projects.jira = null; }).finally(() => { projects.jiraLoading = false; render(); });
  }
  const jira = projects.jira;
  if (jira) {
    return `<section class="panel">${settingRow('Jira', `Connected to <span class="mono">${esc(jira.site.replace('https://', ''))}</span> as ${esc(jira.accountName)}. When a deploy goes live, Lyrcloud comments on the issues named in its commit message (like SHOP-12) with the address.`, '<button class="btn" data-action="jira-disconnect">Disconnect</button>')}</section>`;
  }
  return `
    <details class="panel">
      <summary><b>Connect Jira</b> <span class="muted small">· live deploys comment on the issues in the commit message</span></summary>
      <form class="stack" data-form="jira-connect">
        <div class="field-grid">
          <label class="field">Jira site<input name="site" placeholder="yourteam.atlassian.net" required autocomplete="off" /></label>
          <label class="field">Atlassian email<input name="email" type="email" required autocomplete="email" /></label>
          <label class="field">API token<input name="token" type="password" required autocomplete="off" /></label>
        </div>
        <p class="muted small">Make the token at id.atlassian.com → Security → API tokens. Lyrcloud keeps it encrypted and only uses it to add those comments.</p>
        <div class="row"><button class="btn primary" type="submit">Connect Jira</button></div>
      </form>
    </details>`;
}

const shortCommit = (commit) => (commit ? `<code>${esc(commit.slice(0, 7))}</code>` : '');

function projectView(route) {
  if (projects.detailError) return `${pageHead('Project')}<section class="panel"><p class="form-error">${esc(projects.detailError)}</p><a class="btn" href="#/projects">All projects</a></section>`;
  const detail = projects.detail?.project.projectId === route.projectId ? projects.detail : null;
  if (!detail) return `${pageHead('Project')}<section class="panel"><p class="muted">Loading project…</p></section>`;
  const { project, deployments } = detail;
  const settings = project.settings || {};
  const sourceLink = project.github
    ? `<a class="link" href="${esc(project.github.url)}" target="_blank" rel="noopener">github.com/${esc(project.github.fullName)}</a>${project.github.mode === 'copy' ? ' <span class="muted">(your copy)</span>' : project.github.mode === 'fork' ? ' <span class="muted">(your fork)</span>' : ''}`
    : project.source ? `<a class="link" href="${esc(project.source.url)}" target="_blank" rel="noopener">${esc(project.source.url.replace('https://', ''))}</a>` : '—';
  const rows = deployments.map((item) => {
    const open = projects.openLog === item.deployId;
    const actions = [
      `<button class="btn small" data-action="project-log" data-id="${item.deployId}">${open ? 'Hide log' : 'Log'}</button>`,
      item.status === 'ready' ? `<button class="btn small" data-action="project-promote" data-id="${item.deployId}">Make live</button>` : '',
    ].join('');
    return `
      <tr>
        <td>${deployBadge(item.status)}${item.error ? `<div class="form-error small-text">${esc(item.error)}</div>` : ''}</td>
        <td>${shortCommit(item.commit)} ${esc(item.message || '')}<div class="muted">${esc({ create: 'First deploy', copy: 'Copied and deployed', push: 'Push', manual: 'Redeploy' }[item.trigger] || item.trigger || '')}${item.branch ? ` · ${esc(item.branch)}` : ''}${item.framework ? ` · ${esc(item.framework)}` : ''}</div></td>
        <td>${formatDate(item.createdAt)}${item.finishedAt ? `<div class="muted">${Math.max(1, Math.round((new Date(item.finishedAt) - new Date(item.createdAt)) / 1000))} s</div>` : ''}</td>
        <td><div class="row">${actions}</div></td>
      </tr>
      ${open ? `<tr class="log-row"><td colspan="4"><pre class="build-log">${esc(projects.logs[item.deployId] ?? 'Loading log…')}</pre></td></tr>` : ''}`;
  }).join('');
  return `
    ${pageHead(esc(project.name), `<a class="link" href="${esc(project.url)}" target="_blank" rel="noopener">${esc(project.url.replace('https://', ''))}</a> ${deployBadge(project.status)}`,
      `<a class="btn" href="#/projects">All projects</a>${project.liveDeployId ? `<a class="btn" href="${esc(project.url)}" target="_blank" rel="noopener">Visit ↗</a>` : ''}${project.source ? `<a class="btn" href="#/workspace?clone=${encodeURIComponent(project.github ? `https://github.com/${project.github.fullName}` : project.source.url)}">Open in workspace</a>` : ''}<button class="btn primary" data-action="project-redeploy"${project.disabled ? ' disabled' : ''}>Redeploy</button>`)}
    ${project.disabled ? '<p class="form-error">Lyrcloud has disabled this project, so it’s offline. Contact support@lyrcloud.com.</p>' : ''}
    <section class="panel">
      <dl class="facts">
        <dt>Source</dt><dd>${sourceLink}</dd>
        <dt>Branch</dt><dd>${esc(project.github?.branch || settings.branch || 'default')}</dd>
        <dt>Deploys</dt><dd>${project.github ? 'Automatically on every push to this branch, or with Redeploy' : 'When you press Redeploy (it fetches the latest commit)'}</dd>
        <dt>Created</dt><dd>${formatDate(project.createdAt)}</dd>
      </dl>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Deployments</h2><span class="muted">The last few stay ready, so you can roll back</span></div>
      ${deployments.length ? `<div class="table-scroll"><table class="table deploy-table"><thead><tr><th>Status</th><th>Commit</th><th>Started</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted">No deployments yet.</p>'}
    </section>
    <form class="panel" data-form="project-settings">
      <div class="panel-head"><h2>Build settings</h2></div>
      <p class="muted">Blank fields are detected automatically. Changes apply to the next deploy.</p>
      <div class="grid-2">
        ${[['branch', 'Branch', 'default branch'], ['rootDir', 'Root folder', 'e.g. apps/web'], ['installCommand', 'Install command', 'e.g. npm ci'], ['buildCommand', 'Build command', 'e.g. npm run build'], ['outputDir', 'Output folder', 'e.g. dist']]
          .map(([field, label, hint]) => `<label class="field">${label}<input name="${field}" value="${esc(field === 'branch' ? project.github?.branch || settings.branch || '' : settings[field] || '')}" placeholder="${hint}" /></label>`).join('')}
      </div>
      <div class="row"><button class="btn primary" type="submit">Save settings</button></div>
    </form>
    <section class="panel">
      ${settingRow('Delete project', `Takes ${esc(project.url.replace('https://', ''))} offline and frees the name. Your GitHub repository isn’t touched.`, '<button class="btn danger" data-action="project-delete">Delete</button>')}
    </section>`;
}

// ------------------------------------------------------------------ workspace
// VS Code and a terminal in the browser (api/projects/workspaces.mjs). Opens in its own tab.
const workspace = { data: null, error: '', loading: false, busy: false };
let workspaceTimer = null;

async function loadWorkspace() {
  workspace.loading = true;
  try {
    if (currentRoute?.params?.get('credit')) {
      history.replaceState(null, '', '#/workspace');
      const { credit } = await cloudApi('/cloud/credit/check', { method: 'POST' });
      toast(`Lyrcloud credit: ${money(credit)}`);
    }
    workspace.data = (await projectsApi('/projects/workspace')).workspace;
    workspace.error = '';
  } catch (error) {
    workspace.error = error.message;
  }
  workspace.loading = false;
  if (currentRoute?.view === 'workspace') render();
}

// Polls while the workspace is on its way up or down.
function workspaceAfterRender() {
  clearTimeout(workspaceTimer);
  if (!workspace.data && !workspace.loading && !workspace.error) return loadWorkspace();
  const w = workspace.data;
  if (w && (w.status === 'starting' || w.status === 'stopping' || (w.status === 'running' && !w.ready))) {
    workspaceTimer = setTimeout(() => currentRoute?.view === 'workspace' && loadWorkspace(), 3000);
  }
  if (w?.github.connected && !projects.repos) loadRepos();
}

const WORKSPACE_STATUS = {
  stopped: ['', 'Stopped'], starting: ['pending', '◌ Starting'], stopping: ['pending', '◌ Saving and stopping'],
};
const hours = (minutes) => (minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 6) / 10} h`);
const bytes = (n) => (n > 1024 ** 3 ? `${Math.round(n / 1024 ** 3 * 10) / 10} GB` : `${Math.max(1, Math.round(n / 1024 ** 2))} MB`);

const WORKSPACE_HEAD = () => pageHead('Workspace', 'VS Code and a terminal in your browser. Clone from any git host, push anywhere, and your files are kept between sessions.');

// Shown until the workspaces backend is deployed, so the page is visible (not a dead link) meanwhile.
function workspaceOffView() {
  const features = [
    ['⌨', 'VS Code in a tab', 'The full editor with extensions, search, git and debugging. Nothing to install.'],
    ['>_', 'Terminal in a tab', 'A Linux shell with Node 24, Python 3, git and sudo, in its own browser tab.'],
    ['⇣', 'Clone from anywhere', 'GitHub, GitLab, Bitbucket, Codeberg or any https git URL, private ones too.'],
    ['⇡', 'Push anywhere', 'Send a folder to a new GitHub repository or to any git host with a token.'],
  ];
  return `${WORKSPACE_HEAD()}
    <section class="panel">
      <div class="panel-head"><h2>Your workspace <span class="status pending">Coming soon</span></h2></div>
      <p class="muted">Workspaces aren’t switched on yet. You’ll pay only while yours runs, by the minute from Lyrcloud credit. Scale includes ${WORKSPACE_HOURS.scale} hours a month and Enterprise ${WORKSPACE_HOURS.enterprise}.</p>
      <div class="row"><button class="btn primary" disabled>Start workspace</button><button class="btn" disabled>Open VS Code ↗</button><button class="btn" disabled>Open terminal ↗</button></div>
    </section>
    <div class="grid-2">${features.map(([icon, title, text]) => `<section class="panel"><h3><span aria-hidden="true">${icon}</span> ${title}</h3><p class="muted">${text}</p></section>`).join('')}</div>`;
}

function workspaceView(route) {
  const head = WORKSPACE_HEAD();
  if (/switched on/.test(workspace.error)) return workspaceOffView();
  if (workspace.error) return `${head}<section class="panel"><p class="form-error">${esc(workspace.error)}</p><button class="btn" data-action="workspace-refresh">Try again</button></section>`;
  const w = workspace.data;
  if (!w) return `${head}<section class="panel"><p class="muted">Loading your workspace…</p></section>`;
  const { limits } = w;
  const price = `${money(limits.hourlyCents)} an hour`;
  if (!w.allowed && w.status === 'stopped') {
    return `${head}
      <section class="panel empty">
        <span class="empty-icon" aria-hidden="true">${icons.workspace}</span>
        <h2>${limits.hoursPerMonth ? `This month’s ${limits.hoursPerMonth} included hours are used` : 'Add credit to start your workspace'}</h2>
        <p>A full VS Code and terminal in a browser tab for ${price} (${esc(limits.label)}), paid by the minute from Lyrcloud credit, only while it runs. ${limits.hoursPerMonth ? '' : `Scale includes ${WORKSPACE_HOURS.scale} hours a month.`}</p>
        <p class="muted">Your credit: <b>${money(w.credit)}</b></p>
        <div class="row center">${creditButtons()}${limits.hoursPerMonth ? '' : '<a class="btn" href="#/plans">See plans</a>'}</div>
      </section>`;
  }
  const running = w.status === 'running';
  const ready = running && w.ready;
  const [cls, label] = running ? (ready ? ['ok', '● Running'] : ['pending', '◌ Getting ready']) : WORKSPACE_STATUS[w.status] || ['', esc(w.status)];
  const busy = workspace.busy ? ' disabled' : '';
  const notReady = ready ? busy : ' disabled';
  const left = w.budgetMinutes;
  const controls = running || w.status === 'starting'
    ? `<button class="btn primary" data-action="workspace-open" data-type="open"${notReady}>Open VS Code ↗</button>
       <button class="btn" data-action="workspace-open" data-type="terminal"${notReady}>Open terminal ↗</button>
       <button class="btn" data-action="workspace-stop"${busy}>Stop</button>`
    : `<button class="btn primary" data-action="workspace-start"${w.status === 'stopping' || left < 5 ? ' disabled' : busy}>Start workspace</button>`;
  const clone = route.params.get('clone') || '';
  const repos = projects.repos || [];
  const ghLogin = w.github.connected ? `@${esc(w.github.login)}` : '';
  return `
    ${head}
    <section class="panel">
      <div class="panel-head"><h2>Your workspace <span class="status ${cls}">${label}</span></h2></div>
      <div class="row">${controls}</div>
      ${w.status === 'starting' ? '<p class="muted">Starting takes about a minute. VS Code opens in a new tab when it’s ready.</p>' : ''}
      ${w.lastSaveError ? `<p class="form-error">${esc(w.lastSaveError)}</p>` : ''}
      <dl class="facts">
        <dt>Size</dt><dd>${limits.cpu / 1024} vCPU · ${limits.memory / 1024} GB memory · 50 GB disk</dd>
        <dt>Price</dt><dd>${limits.staff ? 'Free for Lyrcloud staff' : `${limits.hoursPerMonth ? `${limits.hoursPerMonth} h a month included, then ` : ''}${price}, by the minute, only while it runs`}</dd>
        <dt>This month</dt><dd>${hours(w.usedMinutes)} used${limits.hoursPerMonth ? ` of ${limits.hoursPerMonth} h included` : ''}</dd>
        ${limits.staff ? '' : `<dt>Credit</dt><dd><b>${money(w.credit)}</b> · next session can run up to ${hours(w.budgetMinutes)} <span class="row">${creditButtons()}</span></dd>`}
        <dt>Stops</dt><dd>After ${limits.idleMinutes} minutes with no tab open, or ${limits.maxSessionHours} hours in one go</dd>
        <dt>Your files</dt><dd>${w.lastSavedAt ? `Saved ${formatDate(w.lastSavedAt)}${w.lastSaveBytes ? ` · ${bytes(w.lastSaveBytes)}` : ''}` : 'Nothing saved yet'}. Everything in your home folder is kept; programs you install with apt are not.</dd>
        ${w.lastStopReason && !running ? `<dt>Last stop</dt><dd>${esc(w.lastStopReason)}${w.lastStoppedAt ? ` · ${formatDate(w.lastStoppedAt)}` : ''}</dd>` : ''}
        <dt>GitHub</dt><dd>${w.github.connected ? `${ghLogin}: git in the terminal and VS Code pushes to your repositories without a password` : '<a class="link" href="#/projects">Connect GitHub</a> to clone private repositories and push without a password'}</dd>
      </dl>
    </section>

    <form class="panel" data-form="workspace-clone">
      <div class="panel-head"><h2>Clone into your workspace</h2><span class="muted small">GitHub, GitLab, Bitbucket, Codeberg or any https git URL</span></div>
      <div class="grid-2">
        <label class="field">Repository URL
          <input name="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://github.com/owner/repo" value="${esc(clone)}" list="ws-repos" required />
          ${repos.length ? `<datalist id="ws-repos">${repos.map((repo) => `<option value="https://github.com/${esc(repo.fullName)}">${repo.private ? '🔒 ' : ''}${esc(repo.fullName)}</option>`).join('')}</datalist>` : ''}
        </label>
        <label class="field">Branch <span class="muted small">optional</span><input name="branch" autocomplete="off" placeholder="default branch" /></label>
        <label class="field">Folder <span class="muted small">optional, in ~/projects</span><input name="folder" autocomplete="off" placeholder="named after the repository" /></label>
        <label class="field">Access token <span class="muted small">private repositories not on your connected GitHub</span><input name="token" type="password" autocomplete="off" /></label>
      </div>
      <p class="form-error" role="alert" hidden></p>
      <div class="row"><button class="btn primary" type="submit"${notReady}>Clone and open ↗</button>${ready ? '' : '<span class="muted small">Start your workspace first.</span>'}</div>
    </form>

    <form class="panel ws-push" data-form="workspace-push" data-dest="${w.github.connected ? 'github' : 'url'}">
      <div class="panel-head"><h2>Push to another git host</h2><span class="muted small">Copy a folder from your workspace to GitHub, GitLab or anywhere</span></div>
      <fieldset class="choice-row">
        <legend>Destination</legend>
        <label class="choice"><input type="radio" name="dest" value="github" data-action="workspace-dest"${w.github.connected ? ' checked' : ' disabled'} /> <span><b>New GitHub repository</b><small>${w.github.connected ? `On ${ghLogin}` : 'Connect GitHub first'}</small></span></label>
        <label class="choice"><input type="radio" name="dest" value="url" data-action="workspace-dest"${w.github.connected ? '' : ' checked'} /> <span><b>Any git URL</b><small>An existing repository anywhere</small></span></label>
      </fieldset>
      <div class="grid-2">
        <label class="field">Folder in ~/projects<input name="folder" autocomplete="off" required placeholder="my-app" /></label>
        <label class="field">Branch <span class="muted small">optional</span><input name="branch" autocomplete="off" placeholder="the folder’s current branch" /></label>
        <label class="field only-github">Repository name<input name="repoName" autocomplete="off" maxlength="100" placeholder="my-app" /></label>
        <label class="field only-github choice-inline"><span><input type="checkbox" name="private" checked /> Private repository</span></label>
        <label class="field only-url">Repository URL<input name="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://gitlab.com/me/my-app.git" /></label>
        <label class="field only-url">Access token <span class="muted small">with write access</span><input name="token" type="password" autocomplete="off" /></label>
        <label class="field only-url">User name <span class="muted small">optional; only some hosts need it</span><input name="username" autocomplete="off" /></label>
      </div>
      <p class="muted small only-url">Tokens are passed to git for this push only. They’re never saved in the repository or your files.</p>
      <p class="form-error" role="alert" hidden></p>
      <div class="row"><button class="btn primary" type="submit"${notReady}>Push ↗</button></div>
    </form>
    <p class="muted">Want it live? Push it to GitHub, then <a class="link" href="#/projects?new=1">import it as a project</a>.</p>`;
}

const WORKSPACE_HOURS = { scale: 60, enterprise: 300 };
// Same as api/projects/workspace-rules.mjs (WORKSPACE_SIZES) and the cloud API's credit packs.
const WORKSPACE_PRICE = { standard: 15, large: 30 };
const CREDIT_PACKS = [1000, 2500, 5000];
const creditButtons = () => CREDIT_PACKS.map((c) => `<button class="btn small" data-action="workspace-credit" data-cents="${c}">+ ${money(c)}</button>`).join(' ');

// Opens a tab straight away (so pop-up blockers allow it), then points it at the one-time launch link.
async function openWorkspace(body, button) {
  const tab = window.open('about:blank', '_blank');
  if (button) button.disabled = true;
  try {
    const { url, repo } = await projectsApi('/projects/workspace/open', { method: 'POST', body: JSON.stringify(body) });
    if (tab) {
      tab.opener = null;
      tab.location.href = url;
    } else {
      location.href = url;
    }
    if (repo) toast(`Created github.com/${repo.fullName}`);
    return true;
  } catch (error) {
    tab?.close();
    toast(error.message);
    return false;
  } finally {
    if (button) button.disabled = false;
  }
}

async function workspaceCommand(path, message) {
  workspace.busy = true;
  render();
  try {
    workspace.data = (await projectsApi(path, { method: 'POST' })).workspace;
    if (message) toast(message);
  } catch (error) {
    toast(error.message);
  }
  workspace.busy = false;
  render();
}

// Fills the project and repository names from the URL while the person hasn't typed their own.
function suggestImportNames(form) {
  const url = form.querySelector('#import-url').value.trim();
  const repo = form.dataset.kind === 'repo' ? form.querySelector('#import-repo').value : '';
  const source = repo || url;
  const repoName = source.replace(/\.git$/, '').replace(/\/(-\/)?(tree|src)\/.*$/, '').split(/[/:]/).filter(Boolean).pop() || '';
  const name = form.querySelector('#import-name');
  if (!name.dataset.touched) name.value = repoName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  const copyName = form.querySelector('#import-copy-name');
  if (copyName && !copyName.dataset.touched) copyName.value = repoName.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 100);
}

async function importProject(form, data) {
  const errorNode = form.querySelector('.form-error');
  const button = form.querySelector('[type="submit"]');
  const kind = String(data.get('kind'));
  const mode = kind === 'repo' ? 'deploy' : String(data.get('mode'));
  const settings = Object.fromEntries(['branch', 'rootDir', 'installCommand', 'buildCommand', 'outputDir'].map((field) => [field, String(data.get(field) || '').trim()]).filter(([, value]) => value));
  const body = {
    name: String(data.get('name')).trim().toLowerCase(),
    source: kind === 'repo' ? { repo: String(data.get('repo')) } : { url: String(data.get('url')).trim(), ...(String(data.get('bitbucketToken') || '').trim() ? { token: String(data.get('bitbucketToken')).trim() } : {}) },
    mode,
    settings,
    ...(mode === 'copy' || mode === 'fork' ? { copy: { name: String(data.get('copyName') || '').trim() || undefined, private: data.get('copyPrivate') === 'on' } } : {}),
  };
  if (kind === 'url' && !body.source.url) return showFormError(form, 'Paste a repository URL.');
  if (kind === 'repo' && !body.source.repo) return showFormError(form, 'Pick a repository.');
  errorNode.hidden = true;
  button.disabled = true;
  button.textContent = mode === 'copy' ? 'Copying…' : mode === 'fork' ? 'Forking…' : 'Importing…';
  try {
    const result = await projectsApi('/projects', { method: 'POST', body: JSON.stringify(body) });
    projects.data = null;
    projects.detail = { project: result.project, deployments: result.deployment ? [result.deployment] : [] };
    if (result.warning) toast(result.warning);
    go(`#/projects/${result.project.projectId}`);
  } catch (error) {
    button.disabled = false;
    button.textContent = 'Import and deploy';
    showFormError(form, error.message);
  }
}

async function openLog(deployId) {
  projects.openLog = projects.openLog === deployId ? null : deployId;
  render();
  if (!projects.openLog) return;
  try {
    projects.logs[deployId] = (await projectsApi(`/projects/${projects.detail.project.projectId}/deployments/${deployId}/log`)).log || 'The log is empty.';
  } catch (error) {
    projects.logs[deployId] = error.message;
  }
  render();
  const log = app.querySelector('.build-log');
  if (log) log.scrollTop = log.scrollHeight;
}

async function connectGithubAccount(target) {
  target.disabled = true;
  try {
    location.href = (await projectsApi('/projects/github/connect', { method: 'POST' })).installUrl;
  } catch (error) {
    target.disabled = false;
    toast(error.message);
  }
}

// Admin: every project, with a switch to take one offline.
async function loadAdminProjects() {
  adminProjects.loading = true;
  try {
    adminProjects.list = (await projectsApi('/admin/projects')).projects;
    adminProjects.error = '';
  } catch (error) {
    adminProjects.error = error.message;
  }
  adminProjects.loading = false;
  if (isAdminView()) render();
}

async function loadAdminGithubApp() {
  adminGithubApp.loading = true;
  try {
    adminGithubApp.data = await projectsApi('/admin/github-app');
  } catch (error) {
    adminGithubApp.error = error.message;
  }
  adminGithubApp.loading = false;
  if (isAdminView()) render();
}

function adminProjectsTab() {
  if (adminProjects.error) return `<section class="panel"><p class="form-error">${esc(adminProjects.error)}</p></section>`;
  if (!adminProjects.list) return '<section class="panel"><p class="muted">Loading projects…</p></section>';
  const rows = adminProjects.list.map((item) => `
    <tr>
      <td><a class="link" href="${esc(item.url)}" target="_blank" rel="noopener">${esc(item.name)}</a><div class="muted">${esc(item.ownerEmail || '—')}</div></td>
      <td>${esc(item.github?.fullName || item.source?.url.replace('https://', '') || '—')}</td>
      <td>${deployBadge(item.status)}</td>
      <td>${formatDate(item.createdAt)}</td>
      <td><button class="btn small${item.disabled ? '' : ' danger'}" data-action="admin-project-toggle" data-id="${item.projectId}">${item.disabled ? 'Enable' : 'Disable'}</button></td>
    </tr>`).join('');
  return `
    <section class="panel">
      <div class="panel-head"><h2>Projects</h2><span class="muted">${adminProjects.list.length} total</span></div>
      <p class="muted">Disabling a project takes its site offline at once and stops new deploys. Use it for phishing, malware or abuse.</p>
      ${adminProjects.list.length ? `<div class="table-scroll"><table class="table"><thead><tr><th>Project</th><th>Source</th><th>Status</th><th>Created</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted">No projects yet.</p>'}
    </section>`;
}

function adminGithubAppPanel(isSuper) {
  const { data, error } = adminGithubApp;
  if (error) return `<section class="panel"><div class="panel-head"><h2>GitHub App</h2></div><p class="form-error">${esc(error)}</p></section>`;
  if (!data) return '';
  return `
    <section class="panel">
      <div class="panel-head"><h2>GitHub App</h2>${data.configured ? '<span class="status ok">● Ready</span>' : '<span class="status pending">◌ Not set up</span>'}</div>
      ${data.configured
        ? `<p class="muted">Customers connect GitHub through <a class="link" href="${esc(data.url)}" target="_blank" rel="noopener">${esc(data.name)}</a> to import private repositories, copy or fork projects, and deploy on push.</p>`
        : isSuper
          ? `<p class="muted">Projects need a GitHub App for private repositories, copies, forks and deploy-on-push. GitHub creates it from Lyrcloud’s settings in one step; you only confirm the name.</p>
            <form class="row" data-form="github-app">
              <input name="name" maxlength="34" value="Lyrcloud Deploy" aria-label="GitHub App name" />
              <button class="btn primary" type="submit">Create GitHub App</button>
            </form>
            <p class="muted">GitHub app names are unique across GitHub. If the name is taken, GitHub asks for another.</p>`
          : '<p class="muted">The super admin hasn’t set up the GitHub App yet.</p>'}
    </section>`;
}

// ------------------------------------------------------------------ Lyrcloud Domains

// Real: domains are bought from the registrar (DNA, Domain Name API) through the domains API once the
// customer has paid with Stripe. Registered domains get Lyrcloud DNS, edited here with real records.
const domainsApi = (path, options) => api(path, options, DOMAINS_API_BASE);
const DOMAINS_ENABLED = !DOMAINS_API_BASE.endsWith('.invalid');
const isDomainView = (view) => Boolean(view) && (view.startsWith('domain') || view === 'subdomain');

const domains = {
  data: null, error: '', loading: false,
  prices: null, pricesTried: false,
  checked: new Set(), // names the buy page already looked up, so a failed check isn't retried in a loop
  search: null, searchError: '', searching: false, query: '',
  check: {}, // domain -> search result for the buy page
  detail: null, detailError: '', detailFor: null, loadingDetail: false,
  sub: null, subError: '', subFor: null, loadingSub: false, // one name.lyr.cloud subdomain
  lyr: null, lyrError: '', lyrFor: null, loadingLyr: false, lyrCert: null, // one .lyr name you hold
  refreshTimer: null,
};
const adminDomains = { data: null, pricing: null, lyr: null, error: '', loading: false };

const money = (cents) => (Number.isFinite(cents) ? `$${(cents / 100).toFixed(2)}` : '—');
const DOMAIN_STATUS = {
  awaiting_payment: ['pending', 'Awaiting payment'],
  registering: ['pending', 'Registering…'],
  transferring: ['pending', 'Transferring…'],
  active: ['ok', 'Active'],
  failed: ['bad', 'Failed · refunded'],
  expired: ['bad', 'Expired'],
  cancelled: ['bad', 'Cancelled'],
};
const domainStatus = (status) => {
  const [cls, label] = DOMAIN_STATUS[status] || ['pending', status];
  return `<span class="status ${cls}">${cls === 'ok' ? '●' : cls === 'bad' ? '✕' : '◌'} ${esc(label)}</span>`;
};
// The registrar's latest word on an in-flight order, or why it failed.
const domainNote = (item) => (item.status === 'failed' ? item.failureReason
  : ['registering', 'transferring'].includes(item.status) ? item.operationMessage : null) || '';
const shortDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '—');

// Countries the registrar accepts (ISO 3166-1), named in the visitor's language.
const COUNTRY_CODES = ('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IS IT JE JM JO JP KE KG KH KI KM KN KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW').split(' ');
let countryOptionsCache;
function countryOptions(selected) {
  if (!countryOptionsCache) {
    let names;
    try {
      names = new Intl.DisplayNames(undefined, { type: 'region' });
    } catch {}
    countryOptionsCache = COUNTRY_CODES.map((code) => [code, names?.of(code) || code]).sort((a, b) => a[1].localeCompare(b[1]));
  }
  return countryOptionsCache.map(([code, name]) => `<option value="${code}"${code === selected ? ' selected' : ''}>${esc(name)}</option>`).join('');
}

async function loadDomains() {
  domains.loading = true;
  try {
    domains.data = await domainsApi('/domains');
    domains.error = '';
    syncDomainSites();
  } catch (error) {
    domains.error = error.message;
  }
  domains.loading = false;
  if (isDomainView(currentRoute?.view)) render();
}

async function loadDomainPrices() {
  if (domains.prices || domains.pricesTried) return;
  domains.pricesTried = true;
  try {
    const response = await fetch(`${DOMAINS_API_BASE}/public/domains/prices`);
    const data = await response.json();
    if (response.ok) domains.prices = Object.fromEntries(data.tlds.map((item) => [item.tld, item]));
  } catch {}
  if (currentRoute?.view === 'domain-buy') render();
}

async function loadDomainDetail(name) {
  domains.loadingDetail = true;
  domains.detailFor = name;
  try {
    domains.detail = await domainsApi(`/domains/${encodeURIComponent(name)}`);
    domains.detailError = '';
    if (domains.detail.domain.status === 'active') syncDomainSites([domains.detail.domain]);
  } catch (error) {
    domains.detail = null;
    domains.detailError = error.message;
  }
  domains.loadingDetail = false;
  if (currentRoute?.view === 'domain' && currentRoute.domain === name) render();
}

async function searchDomains(query) {
  domains.query = query;
  domains.searching = true;
  domains.searchError = '';
  render();
  try {
    const response = await fetch(`${DOMAINS_API_BASE}/public/domains/search?q=${encodeURIComponent(query)}`);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Search failed (${response.status})`);
    domains.search = data;
    for (const item of [...data.results, ...data.suggestions]) domains.check[item.domain] = item;
  } catch (error) {
    domains.searchError = error.message;
  }
  domains.searching = false;
  render();
}

// Domains registered here get their site (Lyrcloud DNS) on the server; refresh the list to show it.
function syncDomainSites(list = domains.data?.domains || []) {
  if (sites.list && list.some((item) => item.status === 'active' && item.lyrcloudDns && !findSite(item.domain))) loadSites();
}

function domainsAfterRender(route) {
  if (!DOMAINS_ENABLED) return;
  clearTimeout(domains.refreshTimer);
  if (!domains.data && !domains.loading && !domains.error) loadDomains();
  if (route.view === 'subdomain' && (domains.subFor !== route.label || (!domains.sub && !domains.subError)) && !domains.loadingSub) loadSubdomain(route.label);
  if (route.view === 'subdomain' && domains.sub?.subdomain?.status === 'awaiting_payment' && route.params.get('paid')) {
    domains.refreshTimer = setTimeout(() => currentRoute.view === 'subdomain' && loadSubdomain(currentRoute.label), 5000);
  }
  if (route.view === 'domain-lyr' && (domains.lyrFor !== route.lyr || (!domains.lyr && !domains.lyrError)) && !domains.loadingLyr) loadLyrName(route.lyr);
  if (route.view === 'domain-buy') {
    loadDomainPrices();
    const name = route.params.get('domain');
    if (name && route.params.get('action') !== 'transfer' && !domains.check[name] && !domains.checked.has(name) && !domains.searching) {
      domains.checked.add(name);
      searchDomains(name);
    }
  }
  if (route.view === 'domain' && (domains.detailFor !== route.domain || (!domains.detail && !domains.detailError)) && !domains.loadingDetail) loadDomainDetail(route.domain);
  if (route.view === 'domain' && domains.detail?.domain?.domain === route.domain && domains.detail.domain.dnsMove?.status === 'prepared'
    && domains.moveSite?.domain !== route.domain && !domains.moveLoading) loadMoveSite(route.domain);
  // Registrations finish within minutes; keep the page fresh while one is under way.
  const status = domains.detail?.domain?.status;
  const confirming = status === 'awaiting_payment' && route.params.get('paid');
  if (route.view === 'domain' && (status === 'registering' || status === 'transferring' || confirming || domains.detail?.domain?.renewing)) {
    domains.refreshTimer = setTimeout(() => {
      if (currentRoute.view === 'domain') loadDomainDetail(currentRoute.domain);
    }, 20_000);
  }
}

function domainResult(item) {
  const buy = `#/domains/buy?domain=${encodeURIComponent(item.domain)}`;
  const action = item.available
    ? `<a class="btn primary small" href="${buy}">Buy</a>`
    : item.status === 'UNAVAILABLE'
      ? `<a class="btn small" href="${buy}&action=transfer">Transfer in</a>`
      : ['NOT_SOLD', 'PREMIUM', 'DOCUMENTS'].includes(item.status) ? '' : `<button class="btn small" data-action="domain-search-again" data-q="${esc(item.domain)}">Check again</button>`;
  const unavailable = {
    UNAVAILABLE: 'Taken', NOT_SOLD: `We don’t sell .${esc(item.tld)} yet`, DONT_KNOW: 'Couldn’t check right now',
    PREMIUM: 'Premium name, not sold here', DOCUMENTS: 'Needs registry documents',
  };
  const note = item.available
    ? `<b>${money(item.price)}</b><small>first year · renews at ${money(item.renew)}/yr</small>`
    : `<span class="muted">${unavailable[item.status] || 'Not available'}</span>`;
  return `<li class="domain-result${item.available ? ' is-available' : ''}"><span class="domain-name mono">${esc(item.domain)}</span><span class="domain-price">${note}</span>${action}</li>`;
}

function domainSearchPanel() {
  const result = domains.search;
  return `
    <section class="panel">
      <form class="domain-search" data-form="domain-search" role="search">
        <input name="q" placeholder="Find your domain, like mybrand.com" aria-label="Domain name" autocomplete="off" value="${esc(domains.query)}" required />
        <button class="btn primary" type="submit"${domains.searching ? ' disabled' : ''}>${domains.searching ? 'Searching…' : 'Search'}</button>
      </form>
      ${domains.searchError ? `<p class="form-error">${esc(domains.searchError)}</p>` : ''}
      ${result ? `
        <ul class="domain-results">${result.results.map(domainResult).join('')}</ul>
        ${result.suggestions.length ? `<h3 class="domain-subhead">More ideas</h3><ul class="domain-results">${result.suggestions.map(domainResult).join('')}</ul>` : ''}` : ''}
    </section>`;
}

function domainsView(route) {
  if (!DOMAINS_ENABLED) return views.missing();
  const list = domains.data?.domains || [];
  const table = domains.error
    ? `<p class="form-error">${esc(domains.error)}</p><button class="btn" data-action="domains-retry">Try again</button>`
    : !domains.data
      ? '<p class="muted">Loading your domains…</p>'
      : list.length
        ? `<div class="table-scroll"><table class="table">
            <thead><tr><th>Domain</th><th>Status</th><th>Expires</th><th>Auto-renew</th><th>Renews at</th></tr></thead>
            <tbody>${list.map((item) => `<tr>
              <td><a class="link mono" href="#/domains/${encodeURIComponent(item.domain)}">${esc(item.domain)}</a></td>
              <td>${domainStatus(item.status)}</td>
              <td>${shortDate(item.expiresAt)}</td>
              <td>${item.status === 'active' || item.status === 'registering' || item.status === 'transferring' ? (item.autoRenew ? 'On' : 'Off') : '—'}</td>
              <td>${item.renewPrice ? `${money(item.renewPrice)}/yr` : '—'}</td>
            </tr>`).join('')}</tbody></table></div>`
        : '<p class="muted">No domains yet. Search above to register one, or transfer one you already own.</p>';
  return `
    ${pageHead('Domains', 'Register a new domain or bring one you own. Free WHOIS privacy and Lyrcloud DNS included.')}
    ${domains.data && !domains.data.paymentsReady ? '<p class="notice">Domain checkout opens soon — you can search and see prices now.</p>' : ''}
    ${domainSearchPanel()}
    <section class="panel">
      <div class="panel-head"><h2>Your domains</h2>${list.length ? `<span class="muted">${list.length} total</span>` : ''}</div>
      ${table}
    </section>
    ${subdomainsPanel(route)}
    <section class="panel">
      <div class="panel-head"><h2>Transfer a domain to Lyrcloud</h2></div>
      <p class="muted">Moving a domain adds a year to its registration. Unlock it at your current registrar and get its transfer (EPP) code first.</p>
      <form class="row" data-form="domain-transfer-start">
        <input class="grow" name="domain" placeholder="example.com" aria-label="Domain to transfer" required autocomplete="off" />
        <button class="btn" type="submit">Start transfer</button>
      </form>
    </section>
    ${lyrWaitlistPanel(route)}`;
}

const contactField = (name, label, value, attrs = '') =>
  `<label class="field">${label}<input name="${name}" value="${esc(value || '')}"${attrs} /></label>`;

function domainBuyView(route) {
  if (!DOMAINS_ENABLED) return views.missing();
  const domain = String(route.params.get('domain') || '').trim().toLowerCase();
  const action = route.params.get('action') === 'transfer' ? 'transfer' : 'register';
  if (!/^[a-z0-9-]+\.[a-z]{2,63}$/.test(domain)) return `${pageHead('Buy a domain')}<section class="panel"><p class="form-error">Pick a domain first.</p><a class="btn" href="#/domains">Search domains</a></section>`;
  const tld = domain.slice(domain.indexOf('.') + 1);
  const price = domains.prices?.[tld];
  const check = domains.check[domain];
  const saved = domains.data?.contact || {};
  const person = me();
  const [first = '', ...rest] = String(person.name || '').split(' ');
  const contact = { firstName: first, lastName: rest.join(' '), email: person.email || '', phoneCountry: '+1', country: 'US', ...saved };
  const paymentsReady = domains.data?.paymentsReady;
  const cancelled = route.params.get('cancelled');

  let status = '';
  if (action === 'register') {
    if (domains.searching && !check) status = '<p class="muted">Checking availability…</p>';
    else if (check && !check.available) {
      status = `<p class="form-error">${esc(domain)} isn’t available to register. ${check.status === 'UNAVAILABLE' ? `If it’s yours, <a href="#/domains/buy?domain=${encodeURIComponent(domain)}&action=transfer">transfer it in</a>.` : ''}</p>`;
    } else if (check) status = `<p class="status ok">● ${esc(domain)} is available</p>`;
  }
  const years = [1, 2, 3, 4, 5]
    .map((n) => `<option value="${n}">${n} year${n === 1 ? '' : 's'}${price ? ` · ${money(price.register + price.renew * (n - 1))}` : ''}</option>`).join('');
  const total = price ? (action === 'transfer' ? price.transfer : price.register) : null;
  const blocked = !paymentsReady || (action === 'register' && check && !check.available);

  return `
    ${pageHead(action === 'transfer' ? `Transfer ${esc(domain)}` : `Register ${esc(domain)}`,
      price ? `${action === 'transfer' ? `${money(price.transfer)} including one more year` : `${money(price.register)} for the first year`} · renews at ${money(price.renew)}/yr` : domains.prices ? `Lyrcloud doesn’t sell .${esc(tld)} domains yet` : 'Loading price…',
      '<a class="btn" href="#/domains">Back to domains</a>')}
    ${cancelled ? '<p class="notice">Payment was cancelled. Nothing was charged — you can try again below.</p>' : ''}
    ${domains.data && !paymentsReady ? '<p class="notice">Domain checkout opens soon. You can fill this in, but payment isn’t switched on yet.</p>' : ''}
    <form class="panel stack domain-checkout" data-form="domain-checkout">
      <input type="hidden" name="domain" value="${esc(domain)}" />
      <input type="hidden" name="action" value="${action}" />
      ${status}
      ${action === 'register'
        ? `<label class="field">Registration length<select name="years" data-action="domain-years">${years}</select></label>`
        : `<label class="field">Transfer (EPP) code<input name="authCode" required autocomplete="off" placeholder="From your current registrar" /></label>
           <p class="muted small">Before you start: unlock the domain at your current registrar and turn off its WHOIS privacy if they require it. Domains registered or transferred in the last 60 days can’t move yet. Transfers take 5–7 days; your site keeps working on its current DNS.</p>`}
      <label class="check-row"><input type="checkbox" name="autoRenew" checked /> Renew automatically every year with the card I pay with now</label>

      <fieldset class="contact-fields">
        <legend>Registrant contact</legend>
        <p class="muted small">Registries require the owner’s real details. They stay private: WHOIS privacy is on for free. Watch for a verification email to this address and click it within 15 days, or the registry suspends the domain.</p>
        <div class="field-grid">
          ${contactField('firstName', 'First name', contact.firstName, ' required autocomplete="given-name"')}
          ${contactField('lastName', 'Last name', contact.lastName, ' required autocomplete="family-name"')}
          ${contactField('organization', 'Company (optional)', contact.organization, ' autocomplete="organization"')}
          ${contactField('email', 'Email', contact.email, ' type="email" required autocomplete="email"')}
          <div class="field phone-field"><span>Phone</span><div class="row tight">
            <input name="phoneCountry" value="${esc(contact.phoneCountry || '+1')}" aria-label="Country calling code" size="4" required />
            <input name="phone" value="${esc(contact.phone || '')}" aria-label="Phone number" required autocomplete="tel-national" inputmode="tel" class="grow" />
          </div></div>
          ${contactField('address1', 'Address', contact.address1, ' required autocomplete="address-line1"')}
          ${contactField('address2', 'Address line 2 (optional)', contact.address2, ' autocomplete="address-line2"')}
          ${contactField('city', 'City', contact.city, ' required autocomplete="address-level2"')}
          ${contactField('state', 'State / region', contact.state, ' autocomplete="address-level1"')}
          ${contactField('zip', 'Postal code', contact.zip, ' required autocomplete="postal-code"')}
          <label class="field">Country<select name="country" required autocomplete="country">${countryOptions(contact.country)}</select></label>
        </div>
      </fieldset>
      <p class="form-error" hidden></p>
      <div class="row">
        ${domains.data?.lyrpayReady
          // Lyrpay is the Lyr apps' default way to pay (first, so Enter pays with it too); a card is the alternative
          ? `<button class="btn primary" type="submit" name="payWith" value="lyrpay"${blocked ? ' disabled' : ''}>Pay with Lyrpay<span id="domain-total">${total ? ` · ${money(total)}` : ''}</span></button>
             <button class="btn" type="submit"${blocked ? ' disabled' : ''}>Pay by card</button>`
          : `<button class="btn primary" type="submit"${blocked ? ' disabled' : ''}>Continue to payment<span id="domain-total">${total ? ` · ${money(total)}` : ''}</span></button>`}
        <span class="muted small">${domains.data?.lyrpayReady ? 'Pay from your Lyrpay balance (a free Lyrpay account takes a minute; renew Lyrpay domains from here, since auto-renew needs a card), or by card with Stripe' : 'Secure card payment with Stripe'}. If the registry refuses the domain, you’re refunded in full.</span>
      </div>
    </form>`;
}

function recordRows(records) {
  if (!records.length) return '<p class="muted">No records yet. Add an A record to point the domain at your server.</p>';
  return `<div class="table-scroll"><table class="table">
    <thead><tr><th>Type</th><th>Name</th><th>Value</th><th>TTL</th><th></th></tr></thead>
    <tbody>${records.map((record) => `<tr>
      <td><span class="type-tag">${record.type}</span></td>
      <td class="mono">${esc(record.label)}</td>
      <td class="mono wrap">${record.values.map(esc).join('<br>')}</td>
      <td>${record.ttl ?? '—'}</td>
      <td class="row tight">
        <button class="btn small" data-action="record-edit" data-type="${record.type}" data-name="${esc(record.label)}">Edit</button>
        <button class="btn small danger" data-action="record-delete" data-type="${record.type}" data-name="${esc(record.label)}">Delete</button>
      </td>
    </tr>`).join('')}</tbody></table></div>`;
}

function domainView(route) {
  if (!DOMAINS_ENABLED) return views.missing();
  const name = route.domain;
  if (domains.detailError && domains.detailFor === name) {
    return `${pageHead(esc(name))}<section class="panel"><p class="form-error">${esc(domains.detailError)}</p><a class="btn" href="#/domains">All domains</a></section>`;
  }
  const detail = domains.detailFor === name ? domains.detail : null;
  if (!detail) return `${pageHead(esc(name))}<section class="panel"><p class="muted">Loading domain…</p></section>`;
  const item = detail.domain;
  const live = item.status === 'active';
  const paid = route.params.get('paid');
  const progress = item.status === 'registering'
    ? 'Payment received. Registration usually finishes within 15 minutes — this page updates by itself.'
    : item.status === 'transferring'
      ? `Payment received. Transfers take 5–7 days. Your current registrar may email the owner to approve it; approving it there makes it faster.${item.operationMessage ? ` <span class="muted">(${esc(item.operationMessage)})</span>` : ''}`
      : item.status === 'awaiting_payment' && paid
        ? 'Confirming your payment with Stripe… this page updates by itself.'
        : item.status === 'awaiting_payment'
        ? `This domain is held for you until ${formatDate(item.holdUntil)}.${item.checkoutUrl ? ` <a href="${esc(item.checkoutUrl)}">Finish paying</a>` : ''}`
        : '';
  const years = [1, 2, 3].map((n) => `<option value="${n}">${n} year${n === 1 ? '' : 's'} · ${money(item.renewPrice * n)}</option>`).join('');
  return `
    ${pageHead(`<span class="mono">${esc(item.domain)}</span>`, `${domainStatus(item.status)}${item.expiresAt ? ` · expires ${shortDate(item.expiresAt)}` : ''}${detail.owner ? ` · owner ${esc(detail.owner)}` : ''}`,
      `${live ? `<a class="btn" href="https://${esc(item.domain)}" target="_blank" rel="noopener">Visit ↗</a>` : ''}<a class="btn" href="#/domains">All domains</a>`)}
    ${paid && item.status !== 'active' ? '<p class="notice">Thanks — your payment went through.</p>' : ''}
    ${progress ? `<section class="panel callout"><p>${progress}</p></section>` : ''}
    ${item.failureReason ? `<section class="panel"><p class="form-error">The registry didn’t accept this ${item.action === 'transfer' ? 'transfer' : 'registration'}: ${esc(item.failureReason)}. Your payment was refunded in full.</p></section>` : ''}
    ${item.lastRenewalError ? `<section class="panel"><p class="form-error">${esc(item.lastRenewalError)}</p></section>` : ''}
    ${item.testRegistry ? '<section class="panel callout"><p>Bought with a Stripe test card, so this domain lives in the registrar’s test registry. It isn’t real and doesn’t resolve.</p></section>' : ''}
    ${detail.verification?.pending ? `
      <section class="panel callout">
        <p><b>Confirm the owner’s e-mail address.</b> The registry sent a link to <b>${esc(detail.verification.email || 'the registrant')}</b>.
        ${detail.verification.expired ? 'The link has expired and the domain may be suspended — send a new one.' : `If nobody clicks it by ${detail.verification.deadline ? formatDate(detail.verification.deadline) : 'its deadline'}, the registry suspends the domain and it stops working until it’s confirmed.`}</p>
        <button class="btn small" data-action="domain-verify-email">Send the e-mail again</button>
      </section>` : ''}
    ${live ? `
      <div class="grid-2">
        <section class="panel">
          <div class="panel-head"><h2>Renewal</h2></div>
          ${settingRow('Auto-renew', `Charges ${money(item.renewPrice)} to your saved card 30 days before the domain expires.`, toggle('domain-autorenew', item.autoRenew, 'Auto-renew'))}
          <form class="row" data-form="domain-renew">
            <select name="years" aria-label="Renew for">${years}</select>
            <button class="btn" type="submit"${item.renewing ? ' disabled' : ''}>${item.renewing ? 'Renewing…' : 'Renew now'}</button>
          </form>
        </section>
        <section class="panel">
          <div class="panel-head"><h2>Nameservers</h2>${item.lyrcloudDns ? '<span class="status ok">● Lyrcloud DNS</span>' : ''}</div>
          <ul class="ns-list">${item.nameservers.map((ns) => `<li><code>${esc(ns)}</code></li>`).join('') || '<li class="muted">—</li>'}</ul>
          ${findSite(item.domain) ? `<a class="link" href="#/zones/${encodeURIComponent(item.domain)}/overview">CDN & HTTPS for this domain →</a>` : ''}
        </section>
      </div>
      ${dnsMovePanel(item)}
      ${item.lyrcloudDns && item.dnsMove?.status !== 'prepared' ? `
        <section class="panel">
          <div class="panel-head"><h2>DNS records</h2><span class="muted">Live on Lyrcloud DNS</span></div>
          ${recordEditor(detail.records || [])}
        </section>`
        : ''}` : ''}
    ${detail.orders.length ? `
      <section class="panel">
        <div class="panel-head"><h2>Payments</h2></div>
        <div class="table-scroll"><table class="table">
          <thead><tr><th>Date</th><th>What</th><th>Amount</th><th>Status</th></tr></thead>
          <tbody>${detail.orders.map((order) => `<tr><td>${shortDate(order.createdAt)}</td><td>${esc(order.action)}${order.auto ? ' (auto)' : ''} · ${order.years} yr</td><td>${money(order.amount)}</td><td>${esc(order.status)}${order.failureReason ? ` <span class="muted">${esc(order.failureReason)}</span>` : ''}</td></tr>`).join('')}</tbody>
        </table></div>
      </section>` : ''}`;
}

// Moving a domain registered here onto Lyrcloud DNS (Route 53): copy the records, check them, then switch the
// name servers at the registrar (api/domains/index.mjs dnsMove).
function dnsMovePanel(item) {
  const move = item.dnsMove;
  if (move?.status === 'switched') {
    if (Date.now() - new Date(move.at).getTime() > 3 * DAY) return '';
    return `<section class="panel callout"><h2>Moved to Lyrcloud DNS</h2><p>The name servers changed on ${formatDate(move.at)}. The registry publishes them within minutes; resolvers that cached the old ones catch up within 48 hours. Both answer the same records meanwhile, so nothing goes down.</p>
      <a class="btn" href="#/zones/${encodeURIComponent(item.domain)}/overview">Security, CDN, email and more for ${esc(item.domain)} →</a></section>`;
  }
  if (!item.canMoveDns) return '';
  const elsewhere = item.dnsProvider === 'dna' ? 'the registrar’s basic DNS' : `${esc((item.nameservers[0] || '').split('.').slice(-2).join('.') || 'another provider')}`;
  if (move?.status !== 'prepared') {
    return `
      <section class="panel callout">
        <div class="panel-head"><h2>Use Lyrcloud DNS</h2><span class="status">DNS at ${elsewhere}</span></div>
        <p>Run ${esc(item.domain)}’s DNS here too, and unlock the CDN, firewall, redirects, email forwarding, DNSSEC and traffic statistics. First we copy every record we can find into Lyrcloud DNS. You check the copy, then switch with one click. Nothing changes until you do.</p>
        <button class="btn primary" data-action="dns-move-prepare">Copy the records</button>
      </section>`;
  }
  const copy = domains.moveSite?.domain === item.domain ? domains.moveSite : null;
  const rows = copy ? (copy.records || []).map((record) => `<tr><td><span class="type-tag">${esc(record.type)}</span></td><td class="mono">${esc(record.label)}</td><td class="mono wrap">${record.values.map(esc).join('<br>')}</td></tr>`).join('') : '';
  return `
    <section class="panel callout">
      <div class="panel-head"><h2>Check the copy, then switch</h2><span class="status pending">◌ Not switched yet</span></div>
      <p>These records are ready on Lyrcloud DNS. Compare them with your current DNS provider, especially mail (MX, SPF, DKIM). A provider can’t be read in full from outside, so add anything missing first: <a class="link" href="#/zones/${encodeURIComponent(item.domain)}/dns">edit the copy</a>.</p>
      ${copy ? `<div class="table-scroll"><table class="table"><thead><tr><th>Type</th><th>Name</th><th>Value</th></tr></thead><tbody>${rows || '<tr><td colspan="3" class="muted">No records were found.</td></tr>'}</tbody></table></div>` : '<p class="muted">Loading the copy…</p>'}
      <div class="row">
        <button class="btn primary" data-action="dns-move-switch"${domains.moveConfirm ? ' data-confirmed="1"' : ''}>${domains.moveConfirm ? 'Click again to switch the name servers' : 'Switch to Lyrcloud DNS'}</button>
        <button class="btn" data-action="dns-move-cancel">Cancel</button>
      </div>
      <p class="muted small">Switching replaces the name servers at the registrar with Lyrcloud’s. Any DNSSEC record is removed first so the domain can’t go dark; you can turn DNSSEC on again here afterwards.</p>
    </section>`;
}

async function loadMoveSite(name) {
  domains.moveLoading = true;
  try {
    domains.moveSite = (await domainsApi(`/domains/sites/${encodeURIComponent(name)}`)).site;
  } catch (error) {
    toast(error.message);
  }
  domains.moveLoading = false;
  if (currentRoute?.view === 'domain' && currentRoute.domain === name) render();
}

// The record form and table, shared by domains and subdomains.
function recordEditor(records, { apexHint = 'Name (@ for root)' } = {}) {
  return `
    <form class="dns-form" data-form="record-save" id="record-form">
      <select name="type" aria-label="Type">${['A', 'AAAA', 'CNAME', 'MX', 'TXT'].map((type) => `<option>${type}</option>`).join('')}</select>
      <input name="name" placeholder="${apexHint}" value="@" required aria-label="Name" />
      <textarea name="values" rows="1" placeholder="Value (one per line)" required aria-label="Values"></textarea>
      <select name="ttl" aria-label="TTL">${[[300, '5 min'], [3600, '1 hour'], [86400, '1 day'], [60, '1 min']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
      <button class="btn primary" type="submit">Save record</button>
    </form>
    <p class="form-error" hidden></p>
    <p class="muted small">Saving a type and name that already exist replaces them. Changes reach resolvers within the TTL.</p>
    ${recordRows(records)}`;
}

// ---- name.lyr.cloud subdomains (switched on once lyr.cloud is registered)

async function loadSubdomain(label) {
  domains.loadingSub = true;
  domains.subFor = label;
  try {
    domains.sub = await domainsApi(`/domains/subdomains/${encodeURIComponent(label)}`);
    domains.subError = '';
  } catch (error) {
    domains.sub = null;
    domains.subError = error.message;
  }
  domains.loadingSub = false;
  if (currentRoute?.view === 'subdomain' && currentRoute.label === label) render();
}

function subdomainsPanel(route) {
  const info = domains.data?.subdomains;
  if (!info?.enabled) return '';
  const price = info.freeWithPlan ? `Included with your ${esc(planName(state.plan))} plan` : `${money(info.price)}/year · free on ${info.freePlans.map(planName).join(' and ')}`;
  const cancelled = route.params.get('cancelled');
  return `
    <section class="panel">
      <div class="panel-head"><h2>Your name.${esc(info.zone)}</h2><span class="muted">${price}</span></div>
      <p class="muted">A free-to-remember address that works everywhere, with HTTPS-ready DNS. Point it at a Lyrcloud project, your server, or any site.</p>
      ${cancelled ? `<p class="notice">Payment for ${esc(cancelled)}.${esc(info.zone)} was cancelled. Nothing was charged.</p>` : ''}
      <form class="domain-search" data-form="subdomain-claim">
        <div class="suffix-input"><input name="label" placeholder="my-shop" aria-label="Name" autocomplete="off" required maxlength="63" /><span>.${esc(info.zone)}</span></div>
        <button class="btn primary" type="submit">${info.freeWithPlan ? 'Claim it' : `Claim for ${money(info.price)}/yr`}</button>
      </form>
      ${info.items.length ? `<ul class="domain-results">${info.items.map((item) => `
        <li class="domain-result is-available">
          <a class="domain-name mono link" href="#/domains/sub/${encodeURIComponent(item.label)}">${esc(item.name)}</a>
          <span class="domain-price">${domainStatus(item.status)}<small>${item.free ? 'Included with your plan' : item.expiresAt ? `Renews ${shortDate(item.expiresAt)}` : ''}</small></span>
          <a class="btn small" href="#/domains/sub/${encodeURIComponent(item.label)}">DNS</a>
        </li>`).join('')}</ul>` : ''}
    </section>`;
}

function subdomainView(route) {
  if (!DOMAINS_ENABLED) return views.missing();
  const label = route.label;
  if (domains.subError && domains.subFor === label) return `${pageHead(esc(label))}<section class="panel"><p class="form-error">${esc(domains.subError)}</p><a class="btn" href="#/domains">All domains</a></section>`;
  const detail = domains.subFor === label ? domains.sub : null;
  if (!detail) return `${pageHead(esc(label))}<section class="panel"><p class="muted">Loading…</p></section>`;
  const item = detail.subdomain;
  const active = item.status === 'active';
  return `
    ${pageHead(`<span class="mono">${esc(item.name)}</span>`, `${domainStatus(item.status)}${item.free ? ' · included with your plan' : item.expiresAt ? ` · renews ${shortDate(item.expiresAt)} at ${money(item.renewPrice)}` : ''}`,
      `${active ? `<a class="btn" href="https://${esc(item.name)}" target="_blank" rel="noopener">Visit ↗</a>` : ''}<a class="btn" href="#/domains">All domains</a>`)}
    ${item.status === 'awaiting_payment' ? `<section class="panel callout"><p>${route.params.get('paid') ? 'Confirming your payment… this page updates by itself.' : `Held for you until ${formatDate(item.holdUntil)}.${item.checkoutUrl ? ` <a href="${esc(item.checkoutUrl)}">Finish paying</a>` : ''}`}</p></section>` : ''}
    ${item.failureReason ? `<section class="panel"><p class="form-error">${esc(item.failureReason)} Your payment was refunded.</p></section>` : ''}
    ${item.lastRenewalError ? `<section class="panel"><p class="form-error">${esc(item.lastRenewalError)}</p></section>` : ''}
    ${active ? `
      <section class="panel">
        <div class="panel-head"><h2>DNS records</h2><span class="muted">Live everywhere</span></div>
        <p class="muted small">Tip: to use it for a Lyrcloud project or another site, add a CNAME for @ pointing at that site’s address.</p>
        ${recordEditor(detail.records || [], { apexHint: `Name (@ for ${esc(item.name)})` })}
      </section>
      <section class="panel">
        ${item.free ? '' : settingRow('Auto-renew', `Charges ${money(item.renewPrice)} to your saved card 30 days before it renews.`, toggle('subdomain-autorenew', item.autoRenew, 'Auto-renew'))}
        ${settingRow('Release this name', 'Deletes its DNS records and lets someone else claim it.', `<button class="btn danger" data-action="subdomain-release">Release ${esc(item.name)}</button>`)}
      </section>` : ''}`;
}

// ---- .lyr names: claimed for free during the preview, then run from the dashboard

function lyrWaitlistPanel(route) {
  const list = domains.data?.lyrReservations || [];
  const prefill = route.params.get('reserve') || '';
  return `
    <section class="panel" id="lyr-waitlist">
      <div class="panel-head"><h2>Your .lyr names</h2><span class="status pending">◌ Free · preview</span></div>
      <p class="muted">.lyr is Lyrcloud’s own extension, <a href="/lyr/" target="_blank" rel="noopener">in preview</a>. Claim up to three names for free, point them anywhere and get HTTPS certificates. They open on devices using Lyrcloud DNS, and you keep first claim if .lyr becomes official.</p>
      <form class="domain-search" data-form="lyr-reserve">
        <div class="suffix-input"><input name="name" placeholder="mybrand" value="${esc(prefill.replace(/\.lyr$/, ''))}" aria-label=".lyr name" autocomplete="off" required maxlength="63" /><span>.lyr</span></div>
        <button class="btn primary" type="submit"${list.length >= 3 ? ' disabled' : ''}>Claim</button>
      </form>
      ${list.length ? `<ul class="domain-results">${list.map((item) => `
        <li class="domain-result"><span class="domain-name mono">${esc(item.name)}</span>
          <span class="domain-price">${item.live ? '<span class="status ok">● Live</span>' : `<small>Claimed ${shortDate(item.createdAt)}</small>`}</span>
          <a class="btn small primary" href="#/domains/lyr/${encodeURIComponent(item.name)}">Manage</a>
          <button class="btn small" data-action="lyr-unreserve" data-name="${esc(item.name)}">Give up</button></li>`).join('')}</ul>` : ''}
    </section>`;
}

async function loadLyrName(name) {
  domains.loadingLyr = true;
  if (domains.lyrFor !== name) domains.lyrCert = null;
  domains.lyrFor = name;
  try {
    domains.lyr = (await domainsApi(`/domains/lyr/${encodeURIComponent(name)}`)).lyr;
    domains.lyrError = '';
  } catch (error) {
    domains.lyr = null;
    domains.lyrError = error.message;
  }
  domains.loadingLyr = false;
  if (currentRoute?.view === 'domain-lyr' && currentRoute.lyr === name) render();
}

const pemLink = (pem, file, label) => `<a class="btn small" download="${file}" href="data:application/x-pem-file;charset=utf-8,${encodeURIComponent(pem)}">${label}</a>`;

function lyrNameView(route) {
  const back = '<a class="link" href="#/domains">← Domains</a>';
  if (domains.lyrError && domains.lyrFor === route.lyr) return `${back}<section class="panel"><p class="form-error">${esc(domains.lyrError)}</p></section>`;
  const item = domains.lyrFor === route.lyr ? domains.lyr : null;
  if (!item) return `${back}<section class="panel"><p class="muted">Loading…</p></section>`;
  const issued = domains.lyrCert;
  const cert = item.certificate;
  return `
    ${back}
    <section class="panel">
      <div class="panel-head"><h2 class="mono">${esc(item.name)}</h2>${item.live ? '<span class="status ok">● Live on Lyrcloud DNS</span>' : '<span class="status pending">◌ Not switched on</span>'}</div>
      <p class="muted">${item.live ? 'Changes are live within a minute for everyone using Lyrcloud DNS.' : 'Add records and save to switch this name on.'} One record per line, like <code>@ A 203.0.113.10</code>, <code>www CNAME mysite.lyrcloud.app</code> or <code>@ TXT "hello"</code>. Add <code>ttl=60</code> at the end to change how long it’s cached.</p>
      <form class="stack" data-form="lyr-records">
        <textarea name="records" rows="6" class="mono" placeholder="Empty. Type your records here, for example:&#10;@ A 1.2.3.4   (your server’s IP address)&#10;www CNAME ${esc(item.name)}" aria-label="DNS records">${esc(lyrRecordLines(item))}</textarea>
        <div class="row"><button class="btn primary" type="submit">${item.live ? 'Save records' : 'Switch on'}</button></div>
      </form>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>HTTPS certificate</h2>${cert ? `<span class="status ok">● Valid until ${shortDate(cert.notAfter)}</span>` : ''}</div>
      <p class="muted">Signed by the Lyr Root CA for <code>${esc(item.name)}</code> and <code>*.${esc(item.name)}</code>, valid for 90 days. Visitors who <a href="/lyr/" target="_blank" rel="noopener">installed the Lyr root</a> see the padlock.</p>
      ${item.live ? `
      <form class="stack" data-form="lyr-cert">
        <label class="field">Your certificate signing request or public key (optional)<textarea name="csr" rows="4" class="mono" placeholder="Leave empty and Lyrcloud makes a key for you. Or paste one starting with -----BEGIN CERTIFICATE REQUEST-----"></textarea></label>
        <div class="row"><button class="btn primary" type="submit">Get a certificate</button><span class="muted small">Up to 5 a day.</span></div>
      </form>` : '<p class="muted">Switch the name on first.</p>'}
      ${issued ? `
      <div class="stack">
        <p><b>Your certificate is ready.</b>${issued.keyPem ? ' <span class="form-error">Download the private key now: Lyrcloud doesn’t keep it, so it can’t be shown again.</span>' : ''}</p>
        <div class="row">
          ${pemLink(issued.chainPem, `${item.name}.fullchain.pem`, 'Certificate chain')}
          ${issued.keyPem ? pemLink(issued.keyPem, `${item.name}.key.pem`, 'Private key') : ''}
          ${pemLink(issued.rootPem, 'lyr-root.crt', 'Lyr root')}
        </div>
        <p class="muted small">Point your web server’s certificate at the chain file and its key at the private key (nginx: <code>ssl_certificate</code> / <code>ssl_certificate_key</code>; Caddy: <code>tls cert.pem key.pem</code>).</p>
      </div>` : ''}
    </section>`;
}

// ---- admin

async function loadAdminDomains() {
  adminDomains.loading = true;
  try {
    const [data, pricing, lyr, registrar] = await Promise.all([
      domainsApi('/admin/domains'), domainsApi('/admin/domain-pricing'), domainsApi('/admin/lyr'),
      // The DNA balance is extra: if DNA can't be reached, the rest of the tab still loads.
      domainsApi('/admin/registrar').catch((error) => ({ problem: error.message })),
    ]);
    Object.assign(adminDomains, { data, pricing, lyr: lyr.names, lyrReservations: lyr.reservations || [], registrar, error: '' });
  } catch (error) {
    adminDomains.error = error.message;
  }
  adminDomains.loading = false;
  if (isAdminView()) render();
}

const overridesText = (overrides) => Object.entries(overrides || {})
  .map(([tld, rule]) => `${tld} ${rule.percent ?? ''}${rule.percent !== undefined ? '%' : ''}${rule.flatCents !== undefined ? ` +${(rule.flatCents / 100).toFixed(2)}` : ''}`.trim()).join('\n');

function parseOverrides(text) {
  const overrides = {};
  for (const line of String(text).split('\n').map((value) => value.trim()).filter(Boolean)) {
    const match = line.match(/^\.?([a-z]{2,63})\s+(?:(\d+(?:\.\d+)?)%)?\s*(?:\+\s*\$?(\d+(?:\.\d+)?))?$/i);
    if (!match || (match[2] === undefined && match[3] === undefined)) throw new Error(`Couldn’t read “${line}”. Use lines like “io 5% +2.00”.`);
    overrides[match[1].toLowerCase()] = {
      ...(match[2] !== undefined ? { percent: Number(match[2]) } : {}),
      ...(match[3] !== undefined ? { flatCents: Math.round(Number(match[3]) * 100) } : {}),
    };
  }
  return overrides;
}

// Lyrcloud's prepaid DNA balance, which pays for every registration, transfer and renewal. DNA's API
// can't add funds, so this shows it and sets the level for the low-balance email.
function registrarPanel(registrar, isSuper) {
  if (!registrar) return '';
  const balance = registrar.balanceCents;
  const threshold = registrar.thresholdCents ?? 5000;
  const low = balance !== null && balance !== undefined && balance < threshold;
  const status = balance === null || balance === undefined
    ? '<span class="status pending">◌ Unknown</span>'
    : low ? '<span class="status error">● Low: top up</span>' : '<span class="status ok">● OK</span>';
  const rows = (registrar.transactions || []).map((tx) => `<tr>
      <td>${formatDate(tx.at)}</td><td>${esc(tx.type)}</td><td class="mono">${esc(tx.description)}</td>
      <td class="mono">${tx.credit ? '+' : '−'}${tx.amount.toFixed(2)} ${esc(tx.currency)}</td><td>${esc(tx.status)}</td>
      <td class="mono">${tx.balance === null ? '' : Number(tx.balance).toFixed(2)}</td></tr>`).join('');
  return `
    <section class="panel">
      <div class="panel-head"><h2>Main registrar balance (DNA)</h2>${status}</div>
      ${registrar.problem ? `<p class="form-error">${esc(registrar.problem)}</p>` : ''}
      <div class="stat-grid">
        <div class="stat"><span>Balance</span><strong>${balance === null || balance === undefined ? '—' : money(balance)}</strong></div>
        <div class="stat"><span>Email me below</span><strong>${money(threshold)}</strong></div>
        <div class="stat"><span>Checked</span><strong>${registrar.checkedAt ? formatDate(registrar.checkedAt) : '—'}</strong></div>
        <div class="stat"><span>Last alert</span><strong>${registrar.alertedAt ? formatDate(registrar.alertedAt) : 'None'}</strong></div>
      </div>
      <p class="muted">Every registration, transfer and renewal is paid from this prepaid balance. DNA’s API can’t add funds: top up in the DNA reseller panel at domainnameapi.com. When the balance can’t cover an order, checkout pauses without charging the customer${registrar.alertsTo ? `, and ${esc(registrar.alertsTo)} gets an email (at most once a day)` : ''}.</p>
      ${isSuper ? `
        <form class="row" data-form="admin-registrar-alert">
          <label class="field grow">Email me when the balance drops below ($)<input name="threshold" type="number" min="0" step="1" value="${(threshold / 100).toFixed(0)}" /></label>
          <button class="btn" type="submit">Save</button>
        </form>` : ''}
      ${rows ? `<div class="table-scroll"><table class="table">
        <thead><tr><th>When</th><th>Type</th><th>For</th><th>Amount</th><th>Status</th><th>Balance after</th></tr></thead>
        <tbody>${rows}</tbody></table></div>` : '<p class="muted small">No balance movements yet.</p>'}
    </section>`;
}

// OpenSRS, the second registrar: whether it's connected, its balance, and which TLDs it sells (the rest,
// and everything while it isn't connected, are sold by DNA, each registrar the other's backup).
function opensrsPanel(registrar, isSuper) {
  const osrs = registrar?.opensrs;
  if (!osrs) return '';
  const routing = registrar.routing || { primary: 'opensrs', dnaOnly: [] };
  const status = osrs.live
    ? (osrs.problem ? '<span class="status error">● Live, with a problem</span>' : '<span class="status ok">● Live</span>')
    : osrs.test ? '<span class="status pending">◌ Test system only</span>' : '<span class="status pending">◌ Not connected</span>';
  const lock = isSuper ? '' : ' disabled';
  return `
    <section class="panel">
      <div class="panel-head"><h2>Second registrar (OpenSRS)</h2>${status}</div>
      ${osrs.problem ? `<p class="form-error">${esc(osrs.problem)}</p>` : ''}
      ${osrs.pricesProblem ? `<p class="form-error">Prices: ${esc(osrs.pricesProblem)}</p>` : ''}
      <div class="stat-grid">
        <div class="stat"><span>Balance</span><strong>${osrs.balanceCents === null || osrs.balanceCents === undefined ? (osrs.testBalanceCents !== undefined ? `${money(osrs.testBalanceCents)} (test)` : '—') : money(osrs.balanceCents)}</strong></div>
        <div class="stat"><span>TLDs priced</span><strong>${osrs.prices || 0}</strong></div>
        <div class="stat"><span>Prices read</span><strong>${osrs.pricesAt ? formatDate(osrs.pricesAt) : '—'}</strong></div>
        <div class="stat"><span>Main registrar</span><strong>${routing.primary === 'opensrs' ? 'OpenSRS' : 'DNA'}</strong></div>
      </div>
      <p class="muted">${osrs.live
        ? 'OpenSRS sells every TLD it prices that needs no extra registry details; DNA sells the rest. If one registrar can’t take an order (no funds, key or IP refused, outage), the other takes it when it costs no more than the customer paid; otherwise the customer is refunded. Renewals stay with the registrar that holds the domain. Prices are read again every 12 hours.'
        : 'Until a live OpenSRS key is stored, DNA sells every domain exactly as before. To connect it, rerun scripts/deploy-domains.sh with OPENSRS_USERNAME and OPENSRS_API_KEY (or OPENSRS_TEST_API_KEY to try the free Horizon test system), and allow the domains API’s outbound IP in the OpenSRS panel under Account Settings → IP Access Rules.'}</p>
      <form class="stack" data-form="admin-registrar-routing">
        <div class="field-grid">
          <label class="field">Main registrar<select name="primary"${lock}>
            <option value="opensrs"${routing.primary === 'opensrs' ? ' selected' : ''}>OpenSRS (DNA as backup)</option>
            <option value="dna"${routing.primary === 'dna' ? ' selected' : ''}>DNA (OpenSRS as backup)</option>
          </select></label>
          <label class="field">Always sell on DNA (comma separated TLDs)<input name="dnaOnly" class="mono" value="${esc((routing.dnaOnly || []).join(', '))}" placeholder="e.g. io, ai"${lock} /></label>
        </div>
        ${isSuper ? '<div class="row"><button class="btn primary" type="submit">Save routing</button></div>' : ''}
      </form>
    </section>`;
}

function adminDomainsTab(isSuper) {
  if (adminDomains.error) return `<section class="panel"><p class="form-error">${esc(adminDomains.error)}</p><button class="btn" data-action="admin-refresh">Try again</button></section>`;
  if (!adminDomains.data) return '<section class="panel"><p class="muted">Loading domains…</p></section>';
  const { data, pricing } = adminDomains;
  const { config, stripe } = pricing;
  const lock = isSuper ? '' : ' disabled';
  const stat = (label, value) => `<div class="stat"><span>${label}</span><strong>${value}</strong></div>`;
  return `
    <div class="stat-grid">
      ${stat('Domain sales', money(data.totals.revenue))}
      ${stat('Registrar cost', money(data.totals.cost))}
      ${stat('Card fees (est.)', money(data.totals.fees))}
      ${stat('Profit (est.)', money(data.totals.profit))}
    </div>
    ${registrarPanel(adminDomains.registrar, isSuper)}
    ${opensrsPanel(adminDomains.registrar, isSuper)}
    <section class="panel">
      <div class="panel-head"><h2>Payments</h2>${stripe.connected ? `<span class="status ok">● Stripe ${esc(stripe.mode)} mode</span>` : '<span class="status pending">◌ Not connected</span>'}</div>
      ${stripe.connected
        ? `<p class="muted">Connected${stripe.account ? ` to <b>${esc(stripe.account)}</b>` : ''} on ${formatDate(stripe.connectedAt)}. ${stripe.mode === 'test' ? 'Test mode: pay with card 4242 4242 4242 4242 to try the whole checkout. Test orders are refunded automatically and never buy a real domain.' : 'Live mode: customers are charged for real and domains are registered.'}</p>`
        : '<p class="muted">Customers can search and see prices, but checkout stays closed until Stripe is connected.</p>'}
      ${isSuper ? `
        <form class="row" data-form="admin-stripe">
          <input class="grow mono" name="secretKey" type="password" autocomplete="off" placeholder="${stripe.connected ? 'Paste a new key to replace it' : 'Stripe secret key (sk_live_… or sk_test_…)'}" aria-label="Stripe secret key" required />
          <button class="btn primary" type="submit">${stripe.connected ? 'Replace key' : 'Connect Stripe'}</button>
          ${stripe.connected ? '<button class="btn danger" type="button" data-action="admin-stripe-disconnect">Disconnect</button>' : ''}
        </form>
        <p class="muted small">Find it in Stripe → Developers → API keys. Lyrcloud stores it in AWS Secrets Manager and registers its own webhook.</p>` : ''}
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Commission</h2></div>
      <form class="stack" data-form="admin-domain-pricing">
        <div class="field-grid">
          <label class="field">Commission (%)<input name="percent" type="number" min="0" max="500" step="0.1" value="${config.percent}"${lock} /></label>
          <label class="field">Plus flat fee ($ per year)<input name="flat" type="number" min="0" step="0.01" value="${(config.flatCents / 100).toFixed(2)}"${lock} /></label>
          <label class="field">DNS hosting cost ($ per year)<input name="dns" type="number" min="0" step="0.01" value="${(config.dnsCentsPerYear / 100).toFixed(2)}"${lock} /></label>
          <label class="field">name.${esc(pricing.subdomains?.zone || 'lyr.cloud')} price ($ per year)${pricing.subdomains?.enabled ? '' : ' · <span class="muted">off until registered</span>'}<input name="subdomain" type="number" min="0.5" step="0.01" value="${((config.subdomainCents ?? 499) / 100).toFixed(2)}"${lock} /></label>
          <label class="field">…free on plans (comma separated)<input name="subdomainFree" value="${esc((config.subdomainFreePlans || []).join(', '))}"${lock} /></label>
          <label class="check-row"><input type="checkbox" name="round99"${config.round99 ? ' checked' : ''}${lock} /> Round prices up to .99</label>
        </div>
        <label class="field">TLDs for sale (comma separated)<input name="tlds" class="mono" value="${esc(config.tlds.join(', '))}"${lock} /></label>
        <label class="field">Per-TLD commission (one per line, e.g. “io 5% +2.00”)<textarea name="overrides" rows="3" class="mono"${lock}>${esc(overridesText(config.overrides))}</textarea></label>
        ${isSuper ? '<div class="row"><button class="btn primary" type="submit">Save prices</button></div>' : '<p class="muted">Only the super admin can change prices.</p>'}
      </form>
      <p class="muted small">Price = (registrar cost + DNS hosting) × (1 + commission) + flat fee. Each TLD is bought from the registrar shown, paid from Lyrcloud’s prepaid balance there; transfers keep their own DNS, so they never include it. Stripe’s fee is paid out of the commission.</p>
      <div class="table-scroll"><table class="table">
        <thead><tr><th>TLD</th><th>Registrar</th><th>Your cost</th><th>Register</th><th>Renew</th><th>Transfer</th><th>Card fee</th><th>Margin / yr</th></tr></thead>
        <tbody>${pricing.tlds.map((row) => `<tr${row.sold ? '' : ' class="muted"'}>
          <td class="mono">.${esc(row.tld)}${row.sold ? '' : ' <small>(no registrar price)</small>'}</td>
          <td>${row.registrar === 'opensrs' ? 'OpenSRS' : row.registrar === 'dna' ? 'DNA' : '—'}${row.backup ? ` <small class="muted">(backup ${row.backup === 'opensrs' ? 'OpenSRS' : 'DNA'})</small>` : ''}</td>
          <td>${money(row.cost.register)}</td><td><b>${money(row.register)}</b></td><td>${money(row.renew)}</td><td>${money(row.transfer)}</td>
          <td>${money(row.fee)}</td><td>${Number.isFinite(row.register) ? money(row.register - row.cost.register - row.fee) : '—'}</td>
        </tr>`).join('')}</tbody>
      </table></div>
    </section>
    ${adminLyrPanel(isSuper)}
    <section class="panel">
      <div class="panel-head"><h2>All domains</h2><span class="muted">${data.domains.length}</span></div>
      ${data.domains.length ? `<div class="table-scroll"><table class="table">
        <thead><tr><th>Domain</th><th>Owner</th><th>Status</th><th>Expires</th><th>Auto-renew</th></tr></thead>
        <tbody>${data.domains.map((item) => `<tr><td><a class="link mono" href="#/domains/${encodeURIComponent(item.domain)}">${esc(item.domain)}</a></td><td>${esc(item.ownerEmail || '—')}</td><td>${domainStatus(item.status)}${domainNote(item) ? `<br><small class="muted">${esc(domainNote(item))}</small>` : ''}</td><td>${shortDate(item.expiresAt)}</td><td>${item.autoRenew ? 'On' : 'Off'}</td></tr>`).join('')}</tbody>
      </table></div>` : '<p class="muted">No domains sold yet.</p>'}
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Recent payments</h2></div>
      ${data.orders.length ? `<div class="table-scroll"><table class="table">
        <thead><tr><th>Date</th><th>Domain</th><th>What</th><th>Paid</th><th>Cost</th><th>Status</th></tr></thead>
        <tbody>${data.orders.map((order) => `<tr><td>${shortDate(order.createdAt)}</td><td class="mono">${esc(order.domain)}</td><td>${esc(order.action)}${order.auto ? ' (auto)' : ''} · ${order.years} yr</td><td>${money(order.amount)}</td><td>${money(order.cost)}</td><td>${esc(order.status)}</td></tr>`).join('')}</tbody>
      </table></div>` : '<p class="muted">No payments yet.</p>'}
    </section>`;
}

// ---- actions

// The DNS editor serves both registered domains and name.lyr.cloud subdomains.
const recordTarget = () => (currentRoute.view === 'zone'
  ? { base: `/domains/sites/${encodeURIComponent(currentRoute.zone)}`, records: sites.detail?.records, reload: () => loadSite(currentRoute.zone) }
  : currentRoute.view === 'subdomain'
    ? { base: `/domains/subdomains/${encodeURIComponent(currentRoute.label)}`, records: domains.sub?.records, reload: () => loadSubdomain(currentRoute.label) }
    : { base: `/domains/${encodeURIComponent(currentRoute.domain)}`, records: domains.detail?.records, reload: () => loadDomainDetail(currentRoute.domain) });
const recordFor = (type, label) => recordTarget().records?.find((record) => record.type === type && record.label === label);

// ---- .lyr registry (preview): names Lyrcloud answers for itself through its own DNS resolver.

// Records as editable lines: "@ A 203.0.113.10", "www CNAME target.example.net ttl=60".
function lyrRecordLines(entry) {
  return (entry.records || []).flatMap((record) => {
    const label = record.name === entry.name ? '@' : record.name.slice(0, -(entry.name.length + 1));
    return record.values.map((value) => `${label} ${record.type} ${record.type === 'TXT' ? `"${value}"` : value}${record.ttl && record.ttl !== 300 ? ` ttl=${record.ttl}` : ''}`);
  }).join('\n');
}

function parseLyrRecords(text) {
  const sets = new Map();
  for (const raw of String(text).split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))) {
    const match = raw.match(/^(\S+)\s+(A|AAAA|CNAME|MX|TXT)\s+(.+?)(?:\s+ttl=(\d+))?$/i);
    if (!match) throw new Error(`Couldn’t read “${raw}”. Use lines like “@ A 203.0.113.10”.`);
    const [, name, type, value, ttl] = match;
    const key = `${name.toLowerCase()}|${type.toUpperCase()}`;
    const set = sets.get(key) || { name: name.toLowerCase(), type: type.toUpperCase(), values: [], ttl: ttl ? Number(ttl) : 300 };
    set.values.push(type.toUpperCase() === 'TXT' ? value.replace(/^"([\s\S]*)"$/, '$1') : value);
    if (ttl) set.ttl = Number(ttl);
    sets.set(key, set);
  }
  return [...sets.values()];
}

function adminLyrPanel(isSuper) {
  const names = adminDomains.lyr || [];
  return `
    <section class="panel">
      <div class="panel-head"><h2>.lyr names</h2><span class="status pending">◌ Preview · not for sale</span></div>
      <p class="muted small">.lyr is Lyrcloud’s own extension. It isn’t an ICANN TLD, so these names only open on devices using Lyrcloud DNS (see <a href="/lyr/" target="_blank" rel="noopener">lyrcloud.com/lyr</a>). Changes are live within a minute.</p>
      ${names.length ? `<div class="table-scroll"><table class="table">
        <thead><tr><th>Name</th><th>Records</th><th>Owner</th><th></th></tr></thead>
        <tbody>${names.map((entry) => `<tr>
          <td class="mono"><b>${esc(entry.name)}</b>${entry.note ? `<div class="muted small">${esc(entry.note)}</div>` : ''}</td>
          <td class="mono wrap small">${esc(lyrRecordLines(entry)).replace(/\n/g, '<br>') || '<span class="muted">none</span>'}</td>
          <td>${esc(entry.owner || '—')}</td>
          <td class="row tight">${isSuper ? `<button class="btn small" data-action="lyr-edit" data-name="${esc(entry.name)}">Edit</button><button class="btn small danger" data-action="lyr-delete" data-name="${esc(entry.name)}">Delete</button>` : ''}</td>
        </tr>`).join('')}</tbody>
      </table></div>` : '<p class="muted">No .lyr names yet.</p>'}
      <h3 class="domain-subhead">Waitlist${adminDomains.lyrReservations?.length ? ` (${adminDomains.lyrReservations.length})` : ''}</h3>
      ${adminDomains.lyrReservations?.length ? `<div class="table-scroll"><table class="table"><thead><tr><th>Name</th><th>Reserved by</th><th>Since</th></tr></thead><tbody>${adminDomains.lyrReservations.map((item) => `<tr><td class="mono">${esc(item.name)}</td><td>${esc(item.ownerEmail || '—')}</td><td>${shortDate(item.createdAt)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted small">Nobody has reserved a .lyr name yet.</p>'}
      ${isSuper ? `
        <form class="stack" data-form="admin-lyr-save" id="lyr-form">
          <div class="field-grid">
            <label class="field">Name<input name="name" class="mono" placeholder="hello.lyr" required autocomplete="off" /></label>
            <label class="field">Owner email (optional)<input name="owner" type="email" autocomplete="off" /></label>
            <label class="field">Note (optional)<input name="note" maxlength="300" /></label>
          </div>
          <label class="field">Records, one per line<textarea name="records" rows="4" class="mono" placeholder="@ A 203.0.113.10&#10;www CNAME mysite.lyrcloud.app&#10;@ TXT &quot;hello from .lyr&quot;"></textarea></label>
          <div class="row"><button class="btn primary" type="submit">Save .lyr name</button><span class="muted small">Saving an existing name replaces its records.</span></div>
        </form>` : '<p class="muted">Only the super admin can add .lyr names.</p>'}
    </section>`;
}

const domainClickActions = {
  'subdomain-release': async (target) => {
    if (!confirmed(target, `Release ${domains.sub.subdomain.name}? Its DNS records are deleted and anyone can claim it.`)) return;
    target.disabled = true;
    try {
      await domainsApi(`/domains/subdomains/${encodeURIComponent(currentRoute.label)}`, { method: 'DELETE' });
      toast(`${domains.sub.subdomain.name} released`);
      domains.data = null;
      go('#/domains');
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'lyr-unreserve': async (target) => {
    if (!confirmed(target, `Give up ${target.dataset.name}? It stops working on Lyrcloud DNS and someone else can claim it.`)) return;
    target.disabled = true;
    try {
      await domainsApi(`/domains/lyr-waitlist/${encodeURIComponent(target.dataset.name)}`, { method: 'DELETE' });
      domains.data.lyrReservations = domains.data.lyrReservations.filter((item) => item.name !== target.dataset.name);
      render();
      toast(`${target.dataset.name} released`);
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'lyr-edit': (target) => {
    const entry = adminDomains.lyr?.find((item) => item.name === target.dataset.name);
    const form = document.getElementById('lyr-form');
    if (!entry || !form) return;
    form.elements.name.value = entry.name;
    form.elements.owner.value = entry.owner || '';
    form.elements.note.value = entry.note || '';
    form.elements.records.value = lyrRecordLines(entry);
    form.scrollIntoView({ behavior: 'smooth', block: 'center' });
    form.elements.records.focus();
  },
  'lyr-delete': async (target) => {
    if (!confirmed(target, `Delete ${target.dataset.name}? It stops resolving right away.`)) return;
    target.disabled = true;
    try {
      await domainsApi(`/admin/lyr/${encodeURIComponent(target.dataset.name)}`, { method: 'DELETE' });
      adminDomains.lyr = adminDomains.lyr.filter((item) => item.name !== target.dataset.name);
      render();
      toast(`${target.dataset.name} deleted`);
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'domains-retry': () => {
    domains.error = '';
    domains.data = null;
    render();
  },
  'domain-search-again': (target) => searchDomains(target.dataset.q),
  'record-edit': (target) => {
    const record = recordFor(target.dataset.type, target.dataset.name);
    const form = document.getElementById('record-form');
    if (!record || !form) return;
    form.elements.type.value = record.type;
    form.elements.name.value = record.label;
    form.elements.values.value = record.values.join('\n');
    form.elements.values.rows = Math.min(6, record.values.length);
    if ([...form.elements.ttl.options].some((option) => Number(option.value) === record.ttl)) form.elements.ttl.value = String(record.ttl);
    form.scrollIntoView({ behavior: 'smooth', block: 'center' });
    form.elements.values.focus();
  },
  'record-delete': async (target) => {
    if (!confirmed(target, `Delete the ${target.dataset.type} record for ${target.dataset.name}?`)) return;
    target.disabled = true;
    try {
      const where = recordTarget();
      await domainsApi(`${where.base}/records?type=${encodeURIComponent(target.dataset.type)}&name=${encodeURIComponent(target.dataset.name)}`, { method: 'DELETE' });
      toast('Record deleted');
      where.reload();
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'admin-stripe-disconnect': async (target) => {
    if (!confirmed(target, 'Disconnect Stripe? Checkout closes and auto-renewals stop charging until you connect again.')) return;
    target.disabled = true;
    try {
      await domainsApi('/admin/stripe', { method: 'DELETE' });
      toast('Stripe disconnected');
      loadAdminDomains();
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
};

const domainChangeActions = {
  'subdomain-autorenew': async (target) => {
    target.disabled = true;
    try {
      const { subdomain } = await domainsApi(`/domains/subdomains/${encodeURIComponent(currentRoute.label)}`, { method: 'PUT', body: JSON.stringify({ autoRenew: target.checked }) });
      domains.sub.subdomain = subdomain;
      toast(`Auto-renew ${target.checked ? 'on' : 'off'}`);
    } catch (error) {
      target.checked = !target.checked;
      toast(error.message);
    }
    target.disabled = false;
  },
  'dns-move-prepare': async (target) => {
    target.disabled = true;
    target.textContent = 'Copying records…';
    try {
      const { site } = await domainsApi(`/domains/${encodeURIComponent(currentRoute.domain)}/dns-move`, { method: 'POST', body: JSON.stringify({ step: 'prepare' }) });
      domains.moveSite = site;
      domains.moveConfirm = false;
      sites.list = null;
      await loadDomainDetail(currentRoute.domain);
      toast(`Copied ${site.records?.length || 0} records. Check them, then switch.`);
    } catch (error) {
      target.disabled = false;
      target.textContent = 'Copy the records';
      toast(error.message);
    }
  },
  'dns-move-switch': async (target) => {
    if (!target.dataset.confirmed) {
      domains.moveConfirm = true;
      render();
      return;
    }
    target.disabled = true;
    target.textContent = 'Switching…';
    try {
      await domainsApi(`/domains/${encodeURIComponent(currentRoute.domain)}/dns-move`, { method: 'POST', body: JSON.stringify({ step: 'switch' }) });
      domains.moveConfirm = false;
      domains.moveSite = null;
      sites.list = null;
      await loadDomainDetail(currentRoute.domain);
      toast('Switched. Lyrcloud DNS takes over as the registry publishes the change.');
    } catch (error) {
      target.disabled = false;
      domains.moveConfirm = false;
      render();
      toast(error.message);
    }
  },
  'dns-move-cancel': async (target) => {
    target.disabled = true;
    try {
      await domainsApi(`/domains/${encodeURIComponent(currentRoute.domain)}/dns-move`, { method: 'POST', body: JSON.stringify({ step: 'cancel' }) });
      domains.moveSite = null;
      domains.moveConfirm = false;
      sites.list = null;
      await loadDomainDetail(currentRoute.domain);
      toast('Called off. The copy was deleted and nothing changed.');
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'domain-verify-email': async (target) => {
    target.disabled = true;
    try {
      const result = await domainsApi(`/domains/${encodeURIComponent(currentRoute.domain)}/verify-email`, { method: 'POST' });
      toast(result.verified ? 'Already confirmed — nothing to send.' : 'Sent. Check the inbox, and the spam folder.');
    } catch (error) {
      toast(error.message);
    }
    target.disabled = false;
  },
  'domain-autorenew': async (target) => {
    target.disabled = true;
    try {
      const { domain } = await domainsApi(`/domains/${encodeURIComponent(currentRoute.domain)}`, { method: 'PUT', body: JSON.stringify({ autoRenew: target.checked }) });
      domains.detail.domain = { ...domains.detail.domain, ...domain };
      toast(`Auto-renew ${target.checked ? 'on' : 'off'}`);
    } catch (error) {
      target.checked = !target.checked;
      toast(error.message);
    }
    target.disabled = false;
  },
  'domain-years': (target) => {
    const tld = target.form.elements.domain.value.split('.').slice(1).join('.');
    const price = domains.prices?.[tld];
    const node = document.getElementById('domain-total');
    if (price && node) node.textContent = ` · ${money(price.register + price.renew * (Number(target.value) - 1))}`;
  },
};

const domainFormActions = {
  'subdomain-claim': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    const label = String(data.get('label') || '').trim().toLowerCase();
    button.disabled = true;
    try {
      const result = await domainsApi('/domains/subdomains', { method: 'POST', body: JSON.stringify({ label }) });
      if (result.url) {
        location.href = result.url;
        return;
      }
      domains.data = null;
      toast(`${result.subdomain.name} is yours`);
      go(`#/domains/sub/${encodeURIComponent(result.subdomain.label)}`);
    } catch (error) {
      button.disabled = false;
      toast(error.message);
    }
  },
  'lyr-reserve': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    const name = String(data.get('name') || '').trim().toLowerCase();
    button.disabled = true;
    try {
      const { reservation } = await domainsApi('/domains/lyr-waitlist', { method: 'POST', body: JSON.stringify({ name }) });
      const list = domains.data.lyrReservations.filter((item) => item.name !== reservation.name);
      domains.data.lyrReservations = [...list, { createdAt: new Date().toISOString(), ...reservation }];
      render();
      toast(`${reservation.name} is yours`);
    } catch (error) {
      button.disabled = false;
      toast(error.message);
    }
  },
  'lyr-records': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    let records;
    try {
      records = parseLyrRecords(data.get('records'));
    } catch (error) {
      return toast(error.message);
    }
    if (!records.length && !confirmed(button, 'There are no records, so this name won’t point anywhere. Save it empty anyway?')) return;
    button.disabled = true;
    try {
      const name = currentRoute.lyr;
      const { lyr } = await domainsApi(`/domains/lyr/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify({ records }) });
      domains.lyr = lyr;
      const reservation = domains.data?.lyrReservations?.find((item) => item.name === lyr.name);
      if (reservation) reservation.live = true;
      render();
      toast(`${lyr.name} saved`);
    } catch (error) {
      button.disabled = false;
      toast(error.message);
    }
  },
  'lyr-cert': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    const csr = String(data.get('csr') || '').trim();
    button.disabled = true;
    try {
      const { certificate } = await domainsApi(`/domains/lyr/${encodeURIComponent(currentRoute.lyr)}/certificate`, { method: 'POST', body: JSON.stringify(csr ? { csr } : {}) });
      domains.lyrCert = certificate;
      domains.lyr = { ...domains.lyr, certificate: { serial: certificate.serial, notAfter: certificate.notAfter, issuedAt: certificate.issuedAt, ownKey: certificate.ownKey } };
      render();
      toast('Certificate issued');
    } catch (error) {
      button.disabled = false;
      toast(error.message);
    }
  },
  'admin-lyr-save': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    const name = String(data.get('name') || '').trim().toLowerCase().replace(/\.lyr$/, '');
    let records;
    try {
      records = parseLyrRecords(data.get('records'));
    } catch (error) {
      return toast(error.message);
    }
    button.disabled = true;
    try {
      const { name: saved } = await domainsApi(`/admin/lyr/${encodeURIComponent(name)}`, {
        method: 'PUT',
        body: JSON.stringify({ records, owner: String(data.get('owner') || '').trim() || null, note: String(data.get('note') || '').trim() || null }),
      });
      adminDomains.lyr = [...(adminDomains.lyr || []).filter((item) => item.name !== saved.name), saved].sort((a, b) => a.name.localeCompare(b.name));
      render();
      toast(`${saved.name} saved`);
    } catch (error) {
      button.disabled = false;
      toast(error.message);
    }
  },
  'domain-search': (form, data) => {
    const q = String(data.get('q') || '').trim();
    if (q) searchDomains(q);
  },
  'domain-transfer-start': (form, data) => {
    const domain = String(data.get('domain') || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
    if (!/^[a-z0-9-]+\.[a-z]{2,63}$/.test(domain)) return toast('Enter a domain like example.com');
    go(`#/domains/buy?domain=${encodeURIComponent(domain)}&action=transfer`);
  },
  'domain-checkout': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    const action = String(data.get('action'));
    const contact = Object.fromEntries(['firstName', 'lastName', 'organization', 'email', 'phoneCountry', 'phone', 'address1', 'address2', 'city', 'state', 'zip', 'country']
      .map((key) => [key, String(data.get(key) || '').trim()]).filter(([, value]) => value));
    const body = {
      action,
      domain: String(data.get('domain')),
      years: action === 'register' ? Number(data.get('years')) : 1,
      autoRenew: data.get('autoRenew') === 'on',
      contact,
      ...(action === 'transfer' ? { authCode: String(data.get('authCode') || '').trim() } : {}),
      ...(data.get('payWith') === 'lyrpay' ? { payWith: 'lyrpay' } : {}),
    };
    button.disabled = true;
    const label = button.innerHTML;
    button.textContent = 'Opening secure payment…';
    try {
      const { url } = await domainsApi('/domains/checkout', { method: 'POST', body: JSON.stringify(body) });
      domains.data = null; // the hold and saved contact show up when they come back
      location.href = url;
    } catch (error) {
      button.disabled = false;
      button.innerHTML = label;
      showFormError(form, error.message);
    }
  },
  'domain-renew': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const { url } = await domainsApi('/domains/checkout', { method: 'POST', body: JSON.stringify({ action: 'renew', domain: currentRoute.domain, years: Number(data.get('years')) }) });
      location.href = url;
    } catch (error) {
      button.disabled = false;
      toast(error.message);
    }
  },
  'record-save': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    const record = {
      type: String(data.get('type')),
      name: String(data.get('name') || '@').trim(),
      values: String(data.get('values') || '').split('\n').map((value) => value.trim()).filter(Boolean),
      ttl: Number(data.get('ttl')),
    };
    button.disabled = true;
    try {
      const where = recordTarget();
      await domainsApi(`${where.base}/records`, { method: 'PUT', body: JSON.stringify(record) });
      toast(`${record.type} record saved`);
      where.reload();
    } catch (error) {
      button.disabled = false;
      showFormError(form, error.message);
    }
  },
  'admin-stripe': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const result = await domainsApi('/admin/stripe', { method: 'PUT', body: JSON.stringify({ secretKey: String(data.get('secretKey')).trim() }) });
      toast(`Stripe connected in ${result.mode} mode`);
      loadAdminDomains();
    } catch (error) {
      button.disabled = false;
      toast(error.message);
    }
  },
  'admin-registrar-alert': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    const dollars = Number(data.get('threshold'));
    if (!Number.isFinite(dollars) || dollars < 0) return toast('Enter an amount in dollars, such as 50.');
    button.disabled = true;
    try {
      adminDomains.registrar = await domainsApi('/admin/registrar', { method: 'PUT', body: JSON.stringify({ thresholdCents: Math.round(dollars * 100) }) });
      render();
      toast('Balance alert saved');
    } catch (error) {
      button.disabled = false;
      toast(error.message);
    }
  },
  'admin-registrar-routing': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    const dnaOnly = String(data.get('dnaOnly') || '').split(/[\s,]+/).map((tld) => tld.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
    button.disabled = true;
    try {
      adminDomains.registrar = await domainsApi('/admin/registrar', { method: 'PUT', body: JSON.stringify({ routing: { primary: data.get('primary'), dnaOnly } }) });
      adminDomains.pricing = await domainsApi('/admin/domain-pricing');
      render();
      toast('Registrar routing saved');
    } catch (error) {
      button.disabled = false;
      toast(error.message);
    }
  },
  'admin-domain-pricing': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    let body;
    try {
      body = {
        percent: Number(data.get('percent')),
        flatCents: Math.round(Number(data.get('flat')) * 100),
        dnsCentsPerYear: Math.round(Number(data.get('dns')) * 100),
        round99: data.get('round99') === 'on',
        tlds: String(data.get('tlds')).split(/[\s,]+/).map((tld) => tld.replace(/^\./, '').toLowerCase()).filter(Boolean),
        overrides: parseOverrides(data.get('overrides')),
        subdomainCents: Math.round(Number(data.get('subdomain')) * 100),
        subdomainFreePlans: String(data.get('subdomainFree') || '').split(/[\s,]+/).map((plan) => plan.toLowerCase()).filter(Boolean),
      };
    } catch (error) {
      return toast(error.message);
    }
    button.disabled = true;
    try {
      adminDomains.pricing = await domainsApi('/admin/domain-pricing', { method: 'PUT', body: JSON.stringify(body) });
      domains.prices = null;
      domains.pricesTried = false;
      render();
      toast('Domain prices saved');
    } catch (error) {
      button.disabled = false;
      toast(error.message);
    }
  },
};

adminTabs.domains = adminDomainsTab;

// ------------------------------------------------------------------ Lyrcloud Cloud

// Real: clusters and services are built with CloudFormation in the customer's own AWS account, through
// the LyrcloudAccess role they create. The region map covers every major provider (src/clouds.js).
const cloudApi = (path, options) => api(path, options, CLOUD_API_BASE);
const CLOUD_ENABLED = !CLOUD_API_BASE.endsWith('.invalid');
const isCloudView = (view) => view === 'cloud' || view === 'cloud-cluster';

const cloud = { data: null, error: '', loading: false, detail: null, detailError: '', detailFor: null, loadingDetail: false, editing: null, timer: null };
const adminCloud = { data: null, error: '', loading: false };

const usd = (value) => (Number.isFinite(value) ? `$${value.toFixed(2)}` : '—');
const CLOUD_BUSY = ['creating', 'updating', 'deleting'];
const CLOUD_STATUS = {
  creating: ['pending', 'Creating…'], updating: ['pending', 'Updating…'], deleting: ['pending', 'Deleting…'],
  ready: ['ok', 'Ready'], failed: ['bad', 'Failed'], delete_failed: ['bad', 'Couldn’t delete'], deleted: ['bad', 'Deleted'],
  awaiting_payment: ['pending', 'Waiting for payment'],
};
const cloudStatus = (status) => {
  const [cls, label] = CLOUD_STATUS[status] || ['pending', status];
  return `<span class="status ${cls}">${cls === 'ok' ? '●' : cls === 'bad' ? '✕' : '◌'} ${esc(label)}</span>`;
};
const regionLabel = (provider, code) => {
  const region = findRegion(provider, code);
  return region ? `${region.city} · <span class="mono">${esc(code)}</span>` : `<span class="mono">${esc(code)}</span>`;
};
const estimateLines = (estimate) => `
  <ul class="estimate-lines">${estimate.lines.map(([label, value]) => `<li><span>${esc(label)}</span><b>${usd(value)}</b></li>`).join('')}
    <li class="estimate-total"><span>About per month</span><b>${usd(estimate.monthly)}</b></li></ul>`;

async function loadCloud() {
  cloud.loading = true;
  try {
    cloud.data = await cloudApi('/cloud');
    cloud.error = '';
  } catch (error) {
    cloud.error = error.message;
  }
  cloud.loading = false;
  if (isCloudView(currentRoute?.view)) render();
}

// ------------------------------------------------------------------ AWS Marketplace sign-up
// AWS sends new buyers to #/marketplace/<code> (through the cloud API); signed in, we link the subscription.
const marketplace = { code: null, state: 'idle', message: '', result: null };
const MARKETPLACE_ERRORS = {
  missing: 'AWS didn’t send a sign-up token. Open Lyrcloud again from your AWS Marketplace subscriptions (Set up product).',
  token: 'AWS couldn’t confirm this subscription. It may have expired: open Lyrcloud again from your AWS Marketplace subscriptions.',
};
views.marketplace = (route) => {
  const failed = MARKETPLACE_ERRORS[route.params.get('error')] || (marketplace.state === 'error' ? marketplace.message : '');
  const linked = marketplace.state === 'done' && marketplace.code === route.code ? marketplace.result : null;
  const planName = { scale: 'Scale', enterprise: 'Enterprise' }[linked?.plan] || 'Launch';
  return `
    <section class="panel">
      <div class="panel-head"><h2>AWS Marketplace</h2></div>
      ${failed ? `<p class="form-error">${esc(failed)}</p>`
        : linked ? `<p><b>Your AWS Marketplace subscription is linked.</b> This account is on the <b>${planName}</b> plan, billed on your AWS invoice (AWS account <span class="mono">${esc(linked.awsAccountId)}</span>).</p>
          <p class="muted">Kubernetes clusters you create from now on are billed by the hour on your AWS invoice too, instead of a monthly Lyrpay payment.</p>
          <div class="row"><a class="btn primary" href="#/cloud">Go to Cloud</a><a class="btn" href="#/plans">See your plan</a></div>`
        : route.code ? '<p class="muted">Linking your AWS Marketplace subscription to this Lyrcloud account…</p>'
        : '<p class="muted">Subscribe to Lyrcloud in AWS Marketplace, then choose “Set up your account” there to come back here.</p>'}
    </section>`;
};
function marketplaceAfterRender(route) {
  if (!route.code || route.params.get('error') || marketplace.code === route.code) return;
  marketplace.code = route.code;
  marketplace.state = 'linking';
  cloudApi('/cloud/marketplace/link', { method: 'POST', body: JSON.stringify({ code: route.code }) })
    .then((data) => { marketplace.state = 'done'; marketplace.result = data.marketplace; })
    .catch((error) => { marketplace.state = 'error'; marketplace.message = error.message; })
    .finally(() => { if (currentRoute?.view === 'marketplace') render(); });
}

async function loadCloudCluster(id) {
  cloud.loadingDetail = true;
  cloud.detailFor = id;
  try {
    cloud.detail = await cloudApi(`/cloud/clusters/${encodeURIComponent(id)}`);
    cloud.detailError = '';
  } catch (error) {
    cloud.detail = null;
    cloud.detailError = error.message;
  }
  cloud.loadingDetail = false;
  if (currentRoute?.view === 'cloud-cluster' && currentRoute.clusterId === id) render();
}

function cloudAfterRender(route) {
  if (!CLOUD_ENABLED) return;
  clearTimeout(cloud.timer);
  if (!cloud.data && !cloud.loading && !cloud.error) loadCloud();
  if (route.view === 'cloud-cluster' && (cloud.detailFor !== route.clusterId || (!cloud.detail && !cloud.detailError)) && !cloud.loadingDetail) loadCloudCluster(route.clusterId);
  // CloudFormation takes minutes; refresh while anything is changing.
  const busy = route.view === 'cloud-cluster'
    ? cloud.detail && (CLOUD_BUSY.includes(cloud.detail.cluster.status) || cloud.detail.services.some((s) => CLOUD_BUSY.includes(s.status)))
    : cloud.data?.clusters.some((c) => CLOUD_BUSY.includes(c.status)) || cloud.data?.servers?.some((s) => CLOUD_BUSY.includes(s.status));
  if (busy) {
    cloud.timer = setTimeout(() => {
      if (currentRoute.view === 'cloud-cluster') loadCloudCluster(currentRoute.clusterId);
      else if (currentRoute.view === 'cloud') loadCloud();
    }, 15_000);
  }
  updateClusterEstimate();
}

const DEFAULT_REGION = { aws: 'us-east-1', gcp: 'us-central1', azure: 'eastus', alibaba: 'ap-southeast-1' };
const CLOUD_NAMES = { aws: 'AWS', gcp: 'Google Cloud', azure: 'Azure', alibaba: 'Alibaba Cloud' };
const CLOUD_IDS = ['aws', 'gcp', 'azure', 'alibaba'];
const CLOUD_KINDS = {
  aws: { serverless: ['Serverless containers', 'ECS on Fargate. Pay only for running containers; Lyrcloud deploys your images with a load balancer.'], kubernetes: ['Kubernetes', 'Amazon EKS with worker nodes. Full Kubernetes; you deploy with kubectl or Helm.'] },
  gcp: { serverless: ['Serverless containers', 'Cloud Run. Scales to zero, HTTPS address included; Lyrcloud deploys your images.'], kubernetes: ['Kubernetes', 'GKE Autopilot. Google runs the nodes and bills per pod; deploy with kubectl or Helm.'] },
  azure: { serverless: ['Serverless containers', 'Azure Container Apps. Scales to zero, HTTPS address included; Lyrcloud deploys your images.'], kubernetes: ['Kubernetes', 'AKS with a node pool you size. Deploy with kubectl or Helm.'] },
  alibaba: { serverless: ['Serverless containers', 'Function Compute. Scales to zero, HTTPS address included; Lyrcloud deploys your images.'], kubernetes: ['Kubernetes', 'ACK managed (Pro) with a node pool you size. Deploy with kubectl or Helm.'] },
};

function regionOptions(provider = 'aws') {
  const list = REGIONS.filter((region) => region.provider === provider);
  return CONTINENT_NAMES.map((continent) => {
    const here = list.filter((region) => continentOf(region.country) === continent);
    return here.length ? `<optgroup label="${esc(continent)}">${here.map((region) => `<option value="${region.code}"${region.code === DEFAULT_REGION[provider] ? ' selected' : ''}>${esc(region.city)} (${region.code})${region.optIn ? ' · opt-in' : ''}</option>`).join('')}</optgroup>` : '';
  }).join('');
}

const nodeOptions = (provider) => Object.entries(nodeTypesFor(provider)).map(([type, spec]) => `<option value="${type}"${type === defaultNodeType(provider) ? ' selected' : ''}>${type} · ${spec.vcpu} vCPU · ${spec.memory} GB</option>`).join('');

// Google Cloud, Azure and Alibaba Cloud: a setup script for the provider's Cloud Shell, then paste back what it prints.
function federatedPanel(provider, connection) {
  const name = CLOUD_NAMES[provider];
  if (!connection) {
    return `
      <div class="cloud-connect-card">
        <h3>${name}</h3>
        <p class="muted small">${{ gcp: 'Cloud Run and GKE Autopilot in your own project.', azure: 'Container Apps and AKS in your own subscription.', alibaba: 'Function Compute, ACK and ECS servers in your own account.' }[provider]} No keys are shared: your cloud trusts Lyrcloud’s signed sign-in, for your connection only.</p>
        <button class="btn primary" data-action="cloud-connect" data-provider="${provider}">Connect ${name}</button>
      </div>`;
  }
  if (connection.status === 'connected') {
    const id = { gcp: connection.projectId, azure: connection.subscriptionId, alibaba: connection.accountId }[provider];
    return `
      <div class="cloud-connect-card">
        <h3>${name} <span class="status ok">● Connected</span></h3>
        <p class="muted small">${{ gcp: 'Project', azure: 'Subscription', alibaba: 'Account' }[provider]} <span class="mono">${esc(id)}</span>${provider === 'azure' ? ` · resource group <span class="mono">lyrcloud-${esc(connection.connectionId)}</span>` : ''}</p>
        <button class="btn small" data-action="cloud-disconnect" data-provider="${provider}">Disconnect</button>
      </div>`;
  }
  const shell = { gcp: 'https://shell.cloud.google.com/?show=terminal', azure: 'https://shell.azure.com/bash', alibaba: 'https://shell.alibabacloud.com/' }[provider];
  return `
    <div class="cloud-connect-card wide">
      <h3>Connect ${name} <span class="status pending">◌ Waiting for you</span></h3>
      <ol class="steps-list">
        <li><b>Open ${{ gcp: 'Google Cloud Shell in the project to use', azure: 'Azure Cloud Shell (Bash) in the subscription to use', alibaba: 'Alibaba Cloud Shell, signed in to the account to use' }[provider]}.</b> <a class="btn small primary" href="${shell}" target="_blank" rel="noopener">Open Cloud Shell ↗</a>
          <br><span class="muted small">${{ gcp: 'Pick the project first: <code>gcloud config set project YOUR-PROJECT</code>. You need Owner (or IAM Admin) on it.', azure: 'You need Owner on the subscription and permission to create app registrations.', alibaba: 'Use the main account or a RAM user with RAM admin rights (it creates an OIDC provider and a role).' }[provider]}</span></li>
        <li><b>Paste and run this script.</b> <button class="btn small" data-action="cloud-copy-script" data-provider="${provider}">Copy script</button>
          <pre class="preview-output setup-script">${esc(connection.setupScript || '')}</pre></li>
        <li><b>Paste what it printed.</b>
          <form class="stack" data-form="cloud-connect-finish" data-provider="${provider}">
            ${provider === 'alibaba'
              ? `<div class="field-grid"><label class="field">Account ID<input name="accountId" class="mono" required inputmode="numeric" placeholder="5123456789012345" autocomplete="off" /></label></div>`
              : provider === 'gcp'
              ? `<div class="field-grid"><label class="field">Project ID<input name="projectId" class="mono" required placeholder="my-project" autocomplete="off" /></label><label class="field">Project number<input name="projectNumber" class="mono" required inputmode="numeric" placeholder="123456789012" autocomplete="off" /></label></div>`
              : `<div class="field-grid"><label class="field">Tenant ID<input name="tenantId" class="mono" required autocomplete="off" /></label><label class="field">Subscription ID<input name="subscriptionId" class="mono" required autocomplete="off" /></label><label class="field">Client ID<input name="clientId" class="mono" required autocomplete="off" /></label></div>`}
            <div class="row"><button class="btn primary" type="submit">Connect</button><button class="btn ghost" type="button" data-action="cloud-disconnect" data-provider="${provider}">Cancel</button></div>
          </form></li>
      </ol>
      <p class="muted small">${provider === 'alibaba'
        ? `The script switches on Function Compute and Container Service (pay-as-you-go, nothing runs until you create it), makes an OIDC provider that only accepts Lyrcloud sign-ins for this connection, and the role <span class="mono">lyrcloud-${esc(connection.connectionId)}</span> with Function Compute, ACK, ECS, VPC and load balancer rights. Delete the role to cut access.`
        : provider === 'gcp'
        ? 'The script makes a workload identity provider that only accepts Lyrcloud sign-ins carrying your connection ID, and a service account <span class="mono">lyrcloud-access</span> with Cloud Run and GKE admin roles. Delete either to cut access.'
        : `The script makes the resource group <span class="mono">lyrcloud-${esc(connection.connectionId)}</span> and an app that trusts Lyrcloud’s sign-in, with Contributor on that group only. Delete the app to cut access.`}</p>
    </div>`;
}

function connectionsPanel(data) {
  const all = data.connections || {};
  const connected = CLOUD_IDS.filter((p) => all[p]?.status === 'connected');
  return `
    <section class="panel">
      <div class="panel-head"><h2>Your clouds</h2><span class="muted">${connected.length ? `${connected.map((p) => CLOUD_NAMES[p]).join(', ')} connected` : 'Connect at least one'}</span></div>
      <p class="muted">Lyrcloud builds in <b>your</b> accounts: you own everything, and each cloud bills you directly.</p>
      <div class="cloud-connect-grid">
        ${awsCard(all.aws || data.connection)}
        ${federatedPanel('gcp', all.gcp)}
        ${federatedPanel('azure', all.azure)}
        ${all.alibaba || data.features?.alibaba || data.staff ? federatedPanel('alibaba', all.alibaba) : ''}
      </div>
    </section>`;
}

function awsCard(connection) {
  if (connection && connection.status !== 'connected') return `<div class="cloud-connect-card wide">${connectionPanel(connection).replace(/<\/?section[^>]*>/g, '')}</div>`;
  if (connection) return `
      <div class="cloud-connect-card">
        <h3>AWS <span class="status ok">● Connected</span></h3>
        <p class="muted small">Account <span class="mono">${esc(connection.accountId)}</span> · signs in through the <span class="mono">LyrcloudAccess</span> role.</p>
        <button class="btn small" data-action="cloud-disconnect" data-provider="aws">Disconnect</button>
      </div>`;
  return `
      <div class="cloud-connect-card">
        <h3>AWS</h3>
        <p class="muted small">ECS Fargate and EKS in your own account, through one role you create (and can delete) to let Lyrcloud in.</p>
        <button class="btn primary" data-action="cloud-connect" data-provider="aws">Connect AWS</button>
      </div>`;
}

function connectionPanel(connection) {
  if (!connection) {
    return `
      <section class="panel">
        <div class="panel-head"><h2>Connect your AWS account</h2></div>
        <p class="muted">Lyrcloud builds clusters in <b>your</b> AWS account, so you own them and AWS bills you directly. You create one role that lets Lyrcloud in; delete it any time to cut access.</p>
        <button class="btn primary" data-action="cloud-connect">Connect AWS</button>
      </section>`;
  }
  if (connection.status === 'connected') {
    return `
      <section class="panel">
        <div class="panel-head"><h2>AWS account</h2><span class="status ok">● Connected</span></div>
        ${settingRow('Account', `Lyrcloud signs in through the <span class="mono">LyrcloudAccess</span> role with your connection ID.`, `<span class="mono">${esc(connection.accountId)}</span>`)}
        ${settingRow('Disconnect', 'Delete your clusters first. To cut access completely, also delete the lyrcloud-access stack in your AWS account.', '<button class="btn" data-action="cloud-disconnect">Disconnect</button>')}
      </section>`;
  }
  return `
    <section class="panel">
      <div class="panel-head"><h2>Connect your AWS account</h2><span class="status pending">◌ Waiting for you</span></div>
      <ol class="steps-list">
        <li><b>Create the access role.</b> <a class="btn small primary" href="${esc(connection.launchUrl)}" target="_blank" rel="noopener">Open AWS setup ↗</a><br>
          <span class="muted small">Sign in to your AWS account, tick “I acknowledge that AWS CloudFormation might create IAM resources with custom names”, and click <b>Create stack</b>. Your connection ID <code>${esc(connection.externalId)}</code> is already filled in.</span></li>
        <li><b>Paste the role here</b> once the stack says CREATE_COMPLETE: its <b>Outputs</b> tab shows <span class="mono">RoleArn</span>, or just enter your 12-digit account ID.
          <form class="row" data-form="cloud-connect-finish">
            <input class="grow mono" name="roleArn" placeholder="arn:aws:iam::123456789012:role/LyrcloudAccess" required autocomplete="off" />
            <button class="btn primary" type="submit">Connect</button>
          </form>
        </li>
      </ol>
      <p class="muted small">What the role can do: create and manage EKS, ECS, VPC, load balancer and log resources, and IAM roles named <span class="mono">lyrcloud-*</span> only. It trusts Lyrcloud’s AWS account, and only with your connection ID.</p>
    </section>`;
}

function clusterForm(connections) {
  const ready = CLOUD_IDS.filter((p) => connections?.[p]?.status === 'connected');
  const provider = ready.includes(cloud.formProvider) ? cloud.formProvider : ready[0];
  const kinds = CLOUD_KINDS[provider];
  return `
    <section class="panel">
      <div class="panel-head"><h2>Create a cluster</h2></div>
      <form class="stack" data-form="cloud-create-cluster" id="cluster-form">
        <div class="field-grid">
          <label class="field">Name<input name="name" placeholder="prod" required pattern="[a-z][a-z0-9-]{1,30}[a-z0-9]" maxlength="32" autocomplete="off" /></label>
          <label class="field">Cloud<select name="provider" data-action="cloud-provider">${ready.map((p) => `<option value="${p}"${p === provider ? ' selected' : ''}>${CLOUD_NAMES[p]}</option>`).join('')}</select></label>
          <label class="field">Region<select name="region">${regionOptions(provider)}</select></label>
        </div>
        <div class="plan-options cluster-kinds">
          <label class="plan-option"><input type="radio" name="kind" value="serverless" checked data-action="cloud-estimate" /><span><b>${kinds.serverless[0]}</b><small>${kinds.serverless[1]}</small></span></label>
          <label class="plan-option"><input type="radio" name="kind" value="kubernetes" data-action="cloud-estimate" /><span><b>${kinds.kubernetes[0]}</b><small>${kinds.kubernetes[1]}</small></span></label>
        </div>
        <fieldset class="contact-fields kube-only" hidden>
          <legend>Kubernetes</legend>
          ${provider === 'gcp' ? '<p class="muted small">Autopilot has no nodes to pick: Google sizes the cluster to your pods. Anyone with Kubernetes Engine access in your project can use it.</p>' : `
          <div class="field-grid">
            <label class="field">${provider === 'aws' ? 'Worker size' : 'Node size'}<select name="nodeType" data-action="cloud-estimate">${nodeOptions(provider)}</select></label>
            <label class="field">${provider === 'aws' ? 'Workers' : 'Nodes'}<input name="nodes" type="number" min="1" max="20" value="2" data-action="cloud-estimate" /></label>
          </div>`}
          ${provider === 'aws' ? `<label class="field">Cluster admin (your IAM user or role ARN)<input name="adminArn" class="mono" placeholder="arn:aws:iam::123456789012:user/you" autocomplete="off" /></label>
          <p class="muted small">Find it with <code>aws sts get-caller-identity</code>. This identity gets kubectl admin access.</p>` : ''}
          ${provider === 'azure' ? '<p class="muted small">Anyone with access to the lyrcloud resource group can get kubectl credentials.</p>' : ''}
          ${provider === 'alibaba' ? '<p class="muted small">First Kubernetes cluster on this account? Open <a class="link" href="https://cs.console.alibabacloud.com/" target="_blank" rel="noopener">the Container Service console</a> once and accept the roles it asks for. Nodes get public IPs, so there’s no NAT gateway to pay for.</p>' : ''}
        </fieldset>
        <div class="estimate" id="cluster-estimate"></div>
        <p class="form-error" hidden></p>
        <div class="row"><button class="btn primary" type="submit">Create cluster</button><span class="muted small">Serverless is ready in a minute; Kubernetes takes about 5–15. ${CLOUD_NAMES[provider]} bills your account.</span></div>
      </form>
    </section>`;
}

function updateClusterEstimate() {
  const form = document.getElementById('cluster-form');
  const box = document.getElementById('cluster-estimate');
  if (!form || !box) return;
  const kind = form.elements.kind.value;
  const provider = form.elements.provider?.value || 'aws';
  form.querySelector('.kube-only').hidden = kind !== 'kubernetes';
  const estimate = clusterEstimate({ provider, kind, nodeType: form.elements.nodeType?.value, nodes: Math.max(1, Math.min(20, Number(form.elements.nodes?.value) || 1)) });
  box.innerHTML = kind === 'serverless'
    ? (provider === 'aws'
      ? `<p class="muted small">The cluster itself is free. Each service costs about ${usd(serviceEstimate({ size: 'small', count: 1 }).monthly)}/month at the smallest size (one container plus its load balancer).</p>`
      : '<p class="muted small">The region itself is free. Services that scale to zero cost only for requests; one always-on small copy is about ' + usd(serviceEstimate({ provider, size: 'small', count: 1 }).monthly) + '/month.</p>')
    : `${estimateLines(estimate)}<p class="muted small">List prices in the cheapest US regions; others cost more. Data transfer is extra.</p>`;
}

function cloudView() {
  if (!CLOUD_ENABLED) return views.missing();
  const data = cloud.data;
  const clusters = data?.clusters || [];
  const highlight = new Set(clusters.map((c) => `${c.provider}:${c.region}`));
  return `
    ${pageHead('Cloud', `Container clusters in ${REGIONS.length} regions of ${PROVIDERS.length} clouds, run in your own account.`)}
    ${cloud.error ? `<section class="panel"><p class="form-error">${esc(cloud.error)}</p><button class="btn" data-action="cloud-retry">Try again</button></section>` : ''}
    <section class="panel">
      <div class="panel-head"><h2>Data centers</h2><span class="muted">${clusters.length ? 'Rings show your clusters' : `Regions as of ${CATALOG_DATE}`}</span></div>
      <div class="cloud-map dash-map">${worldMapSvg(REGIONS, { highlight })}</div>
      <div class="provider-legend">${PROVIDERS.map((p) => `<span><i style="background:${p.color}"></i>${esc(p.name)} <small>${p.regions.length}${p.provisioning ? '' : ' · soon'}</small></span>`).join('')}</div>
    </section>
    ${!data ? '<section class="panel"><p class="muted">Loading…</p></section>' : `
      ${connectionsPanel(data)}
      <section class="panel">
        <div class="panel-head"><h2>Your clusters</h2>${clusters.length ? `<span class="muted">${clusters.length}</span>` : ''}</div>
        ${data.limits ? `<p class="muted small">Your ${esc(planName(data.plan))} plan: Lyrcloud manages up to ${data.limits.clusters} cluster${data.limits.clusters === 1 ? '' : 's'} and ${data.limits.services} services${data.limits.kubernetes ? `, Kubernetes at ${usd(data.kubernetesFeeCents / 100)}/month per cluster (paid with Lyrpay)` : '; Kubernetes needs Scale'}. <a class="link" href="#/plans">Plans</a></p>` : ''}
        ${clusters.length ? `<div class="table-scroll"><table class="table">
          <thead><tr><th>Name</th><th>Region</th><th>Type</th><th>Status</th><th>About / month</th></tr></thead>
          <tbody>${clusters.map((c) => `<tr>
            <td><a class="link mono" href="#/cloud/clusters/${c.id}">${esc(c.name)}</a></td>
            <td>${regionLabel(c.provider, c.region)}</td>
            <td>${CLOUD_NAMES[c.provider] || c.provider} · ${c.kind === 'kubernetes' ? (c.nodes ? `Kubernetes · ${c.nodes} × ${esc(c.nodeType)}` : 'Kubernetes (Autopilot)') : 'Serverless'}</td>
            <td>${cloudStatus(c.status)}</td>
            <td>${usd(c.estimate.monthly)}${c.kind === 'serverless' ? ' + services' : ''}</td>
          </tr>`).join('')}</tbody></table></div>` : '<p class="muted">No clusters yet.</p>'}
      </section>
      ${Object.values(data.connections || {}).some((c) => c?.status === 'connected') || data.connection?.status === 'connected' ? clusterForm(data.connections || { aws: data.connection }) : ''}
      ${data.features?.hosting ? hostingPanel() : ''}
      ${serversPanel(data)}
      <section class="panel">
        <div class="panel-head"><h2>Other clouds</h2></div>
        <p class="muted">Their regions are on the map. Clusters there come later.</p>
        <div class="provider-legend">${PROVIDERS.filter((p) => !p.provisioning).map((p) => `<span><i style="background:${p.color}"></i>${esc(p.fullName)} <small>coming soon</small></span>`).join('')}</div>
      </section>`}`;
}

// Managed hosting: apps on Lyrcloud's own cloud (shown when the super admin switches it on).
function hostingPanel() {
  if (!cloud.hosting && !cloud.hostingLoading) {
    cloud.hostingLoading = true;
    const params = currentRoute?.params;
    const after = params?.get('credit') ? cloudApi('/cloud/hosting/credit/check', { method: 'POST' }) : params?.get('app') ? cloudApi(`/cloud/hosting/apps/${params.get('app')}/payment`, { method: 'POST' }) : Promise.resolve();
    after.catch(() => {}).then(() => cloudApi('/cloud/hosting')).then((data) => { cloud.hosting = data; }, (error) => { cloud.hosting = { error: error.message }; }).finally(() => { cloud.hostingLoading = false; render(); });
  }
  const h = cloud.hosting;
  if (!h) return '<section class="panel"><p class="muted">Loading Lyrcloud hosting…</p></section>';
  if (h.error) return '';
  const money = (cents) => `$${(cents / 100).toFixed(2)}`;
  const billingLabel = { monthly: 'Monthly', plan: 'Included with your plan', payg: 'Pay as you go' };
  const sizes = Object.entries(h.sizes);
  return `
    <section class="panel">
      <div class="panel-head"><h2>Lyrcloud hosting</h2><span class="muted">No cloud account needed · runs on Lyrcloud</span></div>
      ${settingRow('Credit', `For pay-as-you-go apps. Balance <b>${money(h.credit)}</b>.`, h.creditPacks.map((c) => `<button class="btn small" data-action="hosting-credit" data-cents="${c}">+ ${money(c)}</button>`).join(' '))}
      ${h.apps.length ? `<ul class="service-list">${h.apps.map((a) => `
        <li class="service-card"><div class="service-main">
          <div><b class="mono">${esc(a.name)}</b> ${a.status === 'stopped' ? '<span class="status bad">■ Stopped</span>' : cloudStatus(a.status)}
            <div class="muted small mono">${esc(a.image)} · ${esc(a.sizeLabel)} × ${a.count} · ${billingLabel[a.billing]}${a.billing === 'monthly' ? ` ${money(a.monthlyCents)}/mo${a.paidThrough ? `, paid through ${formatDate(a.paidThrough)}` : ''}` : a.billing === 'payg' ? ` ${money(a.hourlyCents)}/hour` : ''}</div>
            ${a.url ? `<a class="link" href="${esc(a.url)}" target="_blank" rel="noopener">${esc(a.url)} ↗</a>` : ''}
            ${a.stoppedReason ? `<p class="form-error">${esc(a.stoppedReason)}</p>` : ''}${a.failureReason ? `<p class="form-error">${esc(a.failureReason)}</p>` : ''}</div>
          <div class="row tight">${a.billing === 'monthly' ? `<button class="btn small${a.status === 'awaiting_payment' || a.status === 'stopped' ? ' primary' : ''}" data-action="hosting-pay" data-id="${a.id}">${a.status === 'awaiting_payment' ? 'Pay to start' : 'Pay a month'}</button>` : ''}
            <button class="btn small danger" data-action="hosting-delete" data-id="${a.id}" data-name="${esc(a.name)}">Delete</button></div>
        </div></li>`).join('')}</ul>` : '<p class="muted">Deploy a container and Lyrcloud runs it for you, with an HTTPS address. Put it on your own domain later from Sites.</p>'}
      <form class="stack" data-form="hosting-create">
        <div class="field-grid">
          <label class="field">Name<input name="name" required pattern="[a-z][a-z0-9-]{1,30}[a-z0-9]" maxlength="32" placeholder="web" autocomplete="off" /></label>
          <label class="field">Container image<input name="image" class="mono" required placeholder="nginx:latest" autocomplete="off" /></label>
          <label class="field">Port<input name="port" type="number" min="1" max="65535" value="80" /></label>
          <label class="field">Size<select name="size">${sizes.map(([id, s]) => `<option value="${id}">${s.label} · ${money(s.monthlyCents)}/mo or ${money(s.hourlyCents)}/h</option>`).join('')}</select></label>
          <label class="field">Copies<input name="count" type="number" min="1" max="3" value="1" /></label>
        </div>
        <div class="plan-options">
          <label class="plan-option"><input type="radio" name="billing" value="monthly" checked /><span><b>Monthly</b><small>A fixed price, paid with Lyrpay before it starts.</small></span></label>
          <label class="plan-option"><input type="radio" name="billing" value="plan"${['scale', 'enterprise'].includes(h.plan) ? '' : ' disabled'} /><span><b>Included with your plan</b><small>One small app with Scale or Enterprise.</small></span></label>
          <label class="plan-option"><input type="radio" name="billing" value="payg" /><span><b>Pay as you go</b><small>By the hour, from your credit. Stops when the credit runs out.</small></span></label>
        </div>
        <label class="field">Environment variables (NAME=value, one per line)<textarea name="env" rows="2" class="mono"></textarea></label>
        <div class="row"><button class="btn primary" type="submit">Deploy</button></div>
      </form>
    </section>`;
}

const SERVER_IMAGES = { ubuntu: 'Ubuntu 24.04 LTS', debian: 'Debian 12', 'amazon-linux': 'Amazon Linux 2023 (AWS)' };
const SERVER_SIZE_LABELS = { small: '2 vCPU · 2 GB', medium: '2 vCPU · 4 GB', large: '2 vCPU · 8 GB' };

function serversPanel(data) {
  const servers = data.servers || [];
  const ready = CLOUD_IDS.filter((p) => (data.connections || {})[p]?.status === 'connected' || (p === 'aws' && data.connection?.status === 'connected'));
  const provider = ready.includes(cloud.serverProvider) ? cloud.serverProvider : ready[0];
  return `
    <section class="panel">
      <div class="panel-head"><h2>Linux servers</h2><span class="muted">${servers.length}${data.serverLimit ? ` of ${data.serverLimit} on your plan` : ''}</span></div>
      ${servers.length ? `<ul class="service-list">${servers.map((s) => `
        <li class="service-card"><div class="service-main">
          <div><b class="mono">${esc(s.name)}</b> ${cloudStatus(s.status)}<div class="muted small">${CLOUD_NAMES[s.provider]} · ${regionLabel(s.provider, s.region)} · ${esc(s.imageLabel || s.image)} · ${esc(s.sizeLabel || s.size)} · SSH from <span class="mono">${esc(s.sshFrom)}</span></div>
            ${s.ssh ? `<code class="ssh-line">${esc(s.ssh)}</code>` : ''}${s.failureReason ? `<p class="form-error">${esc(s.failureReason)}</p>` : ''}</div>
          <div class="row tight"><span class="muted small">≈ ${usd(s.estimate.monthly)}/mo</span>${s.ssh ? `<button class="btn small" data-action="cloud-copy" data-text="${esc(s.ssh)}">Copy SSH</button>` : ''}<button class="btn small danger" data-action="cloud-delete-server" data-id="${s.id}" data-name="${esc(s.name)}"${s.status === 'deleting' ? ' disabled' : ''}>Delete</button></div>
        </div></li>`).join('')}</ul>` : '<p class="muted">No servers yet. A server is a Linux machine you reach with SSH: for databases, workers, or anything that isn’t a container.</p>'}
      ${provider ? `
      <form class="stack" data-form="cloud-create-server">
        <div class="field-grid">
          <label class="field">Name<input name="name" placeholder="db" required pattern="[a-z][a-z0-9-]{1,30}[a-z0-9]" maxlength="32" autocomplete="off" /></label>
          <label class="field">Cloud<select name="provider" data-action="cloud-server-provider">${ready.map((p) => `<option value="${p}"${p === provider ? ' selected' : ''}>${CLOUD_NAMES[p]}</option>`).join('')}</select></label>
          <label class="field">Region<select name="region">${regionOptions(provider)}</select></label>
          <label class="field">System<select name="image">${Object.entries(SERVER_IMAGES).filter(([id]) => id !== 'amazon-linux' || provider === 'aws').map(([id, label]) => `<option value="${id}">${label}</option>`).join('')}</select></label>
          <label class="field">Size<select name="size">${Object.entries(SERVER_SIZE_LABELS).map(([id, label]) => `<option value="${id}">${label}</option>`).join('')}</select></label>
          <label class="field">SSH from<input name="sshFrom" class="mono" value="0.0.0.0/0" placeholder="203.0.113.7/32" /></label>
        </div>
        <label class="field">Your SSH public key<textarea name="sshKey" rows="2" class="mono" required placeholder="ssh-ed25519 AAAA… you@laptop"></textarea></label>
        <p class="muted small">Find it with <code>cat ~/.ssh/id_ed25519.pub</code> (make one with <code>ssh-keygen -t ed25519</code>). Ports 80 and 443 are open to everyone; SSH only from the range above. 30 GB disk. Your cloud bills the server.</p>
        <div class="row"><button class="btn primary" type="submit">Create server</button></div>
      </form>` : '<p class="muted small">Connect a cloud above to create servers.</p>'}
    </section>`;
}

function serviceRow(service) {
  const editing = cloud.editing === service.id;
  return `
    <li class="service-card">
      <div class="service-main">
        <div><b class="mono">${esc(service.name)}</b> ${cloudStatus(service.status)}<div class="muted small mono">${esc(service.image)} · port ${service.port} · ${service.count} × ${esc(SERVICE_SIZES[service.size]?.label || service.size)}</div>
          ${service.url ? `<a class="link" href="${esc(service.url)}" target="_blank" rel="noopener">${esc(service.url)} ↗</a>` : ''}
          ${service.url && service.status === 'ready' && cloud.data?.features?.upsell ? `<div class="upsell"><button class="btn small primary" data-action="cloud-upsell" data-url="${esc(service.url)}">Put it on your own domain with the CDN →</button><span class="muted small">HTTPS, caching and DDoS protection in front of it. <a class="link" href="#/domains">Need a domain?</a></span></div>` : ''}
          ${service.failureReason ? `<p class="form-error">${esc(service.failureReason)}</p>` : ''}</div>
        <div class="row tight"><span class="muted small">≈ ${usd(service.estimate.monthly)}/mo</span>
          <button class="btn small" data-action="cloud-edit-service" data-id="${service.id}"${CLOUD_BUSY.includes(service.status) ? ' disabled' : ''}>${editing ? 'Close' : 'Change'}</button>
          <button class="btn small danger" data-action="cloud-delete-service" data-id="${service.id}"${service.status === 'deleting' ? ' disabled' : ''}>Remove</button></div>
      </div>
      ${editing ? serviceForm(service) : ''}
    </li>`;
}

const KIND_LABELS = {
  aws: { kubernetes: 'Kubernetes (EKS)', serverless: 'Serverless (ECS Fargate)' },
  gcp: { kubernetes: 'Kubernetes (GKE Autopilot)', serverless: 'Serverless (Cloud Run)' },
  azure: { kubernetes: 'Kubernetes (AKS)', serverless: 'Serverless (Container Apps)' },
  alibaba: { kubernetes: 'Kubernetes (ACK)', serverless: 'Serverless (Function Compute)' },
};
const IMAGE_HELP = {
  aws: 'Public images (Docker Hub, GHCR, ECR Public) and private ECR images in your account work.',
  gcp: 'Docker Hub and Artifact Registry images work (Cloud Run doesn’t pull from GHCR).',
  azure: 'Public images from Docker Hub, GHCR and other registries work.',
  alibaba: 'Images from Alibaba Container Registry work best; for other registries, add the login under private registry.',
};
const envText = (env) => Object.entries(env || {}).map(([key, value]) => `${key}=${value}`).join('\n');

function serviceForm(service) {
  const edit = Boolean(service);
  return `
    <form class="stack service-form" data-form="${edit ? 'cloud-update-service' : 'cloud-create-service'}"${edit ? ` data-id="${service.id}"` : ''}>
      <div class="field-grid">
        ${edit ? '' : '<label class="field">Name<input name="name" placeholder="web" required pattern="[a-z][a-z0-9-]{1,30}[a-z0-9]" maxlength="32" autocomplete="off" /></label>'}
        <label class="field">Container image<input name="image" class="mono" placeholder="nginx:latest or ghcr.io/you/app:1.0" value="${esc(service?.image || '')}" required autocomplete="off" /></label>
        <label class="field">Port<input name="port" type="number" min="1" max="65535" value="${service?.port ?? 80}" /></label>
        <label class="field">Size<select name="size">${Object.entries(SERVICE_SIZES).map(([id, size]) => `<option value="${id}"${id === (service?.size || 'small') ? ' selected' : ''}>${size.label}</option>`).join('')}</select></label>
        <label class="field">Copies<input name="count" type="number" min="0" max="20" value="${service?.count ?? 1}" /></label>
        <label class="field">Health check path<input name="healthPath" value="${esc(service?.healthPath || '/')}" /></label>
      </div>
      <label class="field">Environment variables (NAME=value, one per line)<textarea name="env" rows="3" class="mono">${esc(envText(service?.env))}</textarea></label>
      <details class="registry-box"${service?.privateRegistry ? ' open' : ''}>
        <summary>Private image (Docker Hub, GHCR, GitLab, Quay…)${service?.privateRegistry ? ` · signed in as <span class="mono">${esc(service.registryUser)}</span> at ${esc(service.registryServer)}` : ''}</summary>
        <div class="field-grid">
          <label class="field">Registry user<input name="registryUser" autocomplete="off" value="${esc(service?.registryUser || '')}" placeholder="your Docker Hub or GitHub user" /></label>
          <label class="field">Password or access token<input name="registryPassword" type="password" autocomplete="new-password" placeholder="${service?.privateRegistry ? 'leave blank to keep the saved one' : 'a read-only token is best'}" /></label>
        </div>
        ${service?.privateRegistry ? '<label class="inline-check"><input type="checkbox" name="registryOff" /> The image is public now: forget the login</label>' : ''}
        <p class="muted small">The login is stored only in your own cloud account (AWS Secrets Manager or the container app’s secrets), never by Lyrcloud. Google Cloud: use Artifact Registry in your project instead; it needs no password.</p>
      </details>
      <div class="row"><button class="btn primary" type="submit">${edit ? 'Redeploy' : 'Deploy'}</button><span class="muted small">${IMAGE_HELP[cloud.detail?.cluster?.provider || 'aws']}</span></div>
    </form>`;
}

function cloudClusterView(route) {
  if (!CLOUD_ENABLED) return views.missing();
  const id = route.clusterId;
  if (cloud.detailError && cloud.detailFor === id) return `${pageHead('Cluster')}<section class="panel"><p class="form-error">${esc(cloud.detailError)}</p><a class="btn" href="#/cloud">All clusters</a></section>`;
  const detail = cloud.detailFor === id ? cloud.detail : null;
  if (!detail) return `${pageHead('Cluster')}<section class="panel"><p class="muted">Loading…</p></section>`;
  const { cluster, services } = detail;
  const ready = cluster.status === 'ready';
  const kube = cluster.kind === 'kubernetes';
  if (route.params.get('paid') && !cloud.paidChecked?.has(id)) {
    (cloud.paidChecked ||= new Set()).add(id);
    cloudApi(`/cloud/clusters/${id}/payment`, { method: 'POST' }).then(() => { history.replaceState(null, '', `#/cloud/clusters/${id}`); loadCloudCluster(id); }, (error) => toast(error.message));
  }
  const fee = cluster.fee || {};
  const feePanel = !fee.needsFee ? '' : cluster.status === 'awaiting_payment' ? `
    <section class="panel callout">
      <p><b>Waiting for payment.</b> Kubernetes management is ${usd(fee.monthlyCents / 100)}/month, paid with Lyrpay. Lyrcloud builds the cluster as soon as the first month is paid; an unpaid order is dropped after 30 minutes.</p>
      <div class="row"><button class="btn primary" data-action="cloud-pay">Pay with Lyrpay</button><button class="btn" data-action="cloud-payment-check">I’ve paid</button></div>
    </section>` : `
    <section class="panel${fee.active ? '' : ' callout'}">
      ${settingRow('Kubernetes management', fee.active
        ? `${usd(fee.monthlyCents / 100)}/month, paid through ${formatDate(fee.paidThrough)}. It doesn’t renew by itself.`
        : '<b>Not paid.</b> The cluster keeps running in your account, but Lyrcloud won’t change it until you renew. You can still delete it.',
        `<button class="btn${fee.active && !fee.renewSoon ? '' : ' primary'}" data-action="cloud-pay">${fee.active ? 'Add a month' : 'Renew'} · Lyrpay</button>`)}
    </section>`;
  return `
    ${pageHead(`<span class="mono">${esc(cluster.name)}</span>`, `${cloudStatus(cluster.status)} · ${KIND_LABELS[cluster.provider]?.[cluster.kind] || cluster.kind} · ${regionLabel(cluster.provider, cluster.region)}`, '<a class="btn" href="#/cloud">All clusters</a>')}
    ${feePanel}
    ${cluster.status === 'creating' ? `<section class="panel callout"><p>Building in your ${CLOUD_NAMES[cluster.provider]} account… ${kube ? 'Kubernetes clusters take about 5–15 minutes.' : 'This takes about a minute.'} This page updates by itself.</p></section>` : ''}
    ${cluster.failureReason ? `<section class="panel"><p class="form-error">${esc(cluster.failureReason)}</p>${cluster.status === 'failed' ? '<p class="muted small">Nothing keeps running from a failed cluster; delete it to try again with the same name.</p>' : ''}</section>` : ''}
    <div class="grid-2">
      <section class="panel">
        <div class="panel-head"><h2>Cost estimate</h2></div>
        ${estimateLines(cluster.estimate)}
        ${services.length ? `<p class="muted small">Plus services: about ${usd(services.reduce((sum, s) => sum + s.estimate.monthly, 0))}/month.</p>` : ''}
        <p class="muted small">${CLOUD_NAMES[cluster.provider]} bills your account directly. Rough list prices; data transfer extra.</p>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Details</h2></div>
        <dl class="facts">
          ${cluster.stackName ? `<dt>Stack</dt><dd class="mono">${esc(cluster.stackName)}</dd>` : ''}
          ${cluster.outputs.Project ? `<dt>Project</dt><dd class="mono">${esc(cluster.outputs.Project)}</dd>` : ''}
          ${cluster.outputs.ResourceGroup ? `<dt>Resource group</dt><dd class="mono">${esc(cluster.outputs.ResourceGroup)}</dd>` : ''}
          ${cluster.outputs.ClusterName ? `<dt>Cluster</dt><dd class="mono">${esc(cluster.outputs.ClusterName)}</dd>` : ''}
          ${cluster.outputs.VpcId ? `<dt>VPC</dt><dd class="mono">${esc(cluster.outputs.VpcId)}</dd>` : ''}
          ${kube && cluster.adminArn ? `<dt>Admin</dt><dd class="mono wrap">${esc(cluster.adminArn)}</dd>` : ''}
          <dt>Created</dt><dd>${formatDate(cluster.createdAt)}</dd>
        </dl>
      </section>
    </div>
    ${kube && ready ? `
      <section class="panel">
        <div class="panel-head"><h2>Use it with kubectl</h2></div>
        <pre class="preview-output">${cluster.provider === 'aws' ? `aws eks update-kubeconfig --region ${esc(cluster.region)} --name ${esc(cluster.outputs.ClusterName || `lyrcloud-${cluster.name}`)}
kubectl get nodes` : esc(detail.kubectl || '')}</pre>
        <p class="muted small">${cluster.provider === 'aws' ? `Run these as <span class="mono">${esc(cluster.adminArn)}</span>. Services of type LoadBalancer get a public AWS load balancer.` : `Run these in ${cluster.provider === 'gcp' ? 'Google' : 'Azure'} Cloud Shell, or anywhere their CLI is signed in to your account.`}</p>
        ${cluster.provider === 'gcp' ? '' : `<form class="row" data-form="cloud-resize"><label class="inline-check">${cluster.provider === 'aws' ? 'Workers' : 'Nodes'} <input name="nodes" type="number" min="1" max="20" value="${cluster.nodes}" /></label><button class="btn" type="submit">Resize</button></form>`}
      </section>` : ''}
    ${kube && ready ? `
      <section class="panel">
        <div class="panel-head"><h2>Deploy to Kubernetes</h2><span class="muted small">YAML or JSON · several manifests separated by ---</span></div>
        <form class="stack" data-form="cloud-apply">
          <textarea name="manifests" rows="10" class="mono" placeholder="apiVersion: apps/v1&#10;kind: Deployment&#10;metadata:&#10;  name: web&#10;spec: …">${esc(cloud.manifests || '')}</textarea>
          <div class="row"><button class="btn primary" type="submit">Apply</button><span class="muted small">Deployments, Services, Ingresses, ConfigMaps, Secrets, Jobs and more, applied with server-side apply. For Helm, paste the output of <code>helm template</code>.</span></div>
        </form>
        ${cloud.applyResults ? `<ul class="apply-results">${cloud.applyResults.map((r) => `<li class="${r.ok ? 'ok' : 'bad'}">${r.ok ? '✓' : '✕'} <b>${esc(r.kind)}</b> <span class="mono">${r.namespace ? `${esc(r.namespace)}/` : ''}${esc(r.name)}</span> · ${esc(r.result)}</li>`).join('')}</ul>` : ''}
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Running</h2><button class="btn small" data-action="cloud-workloads">${cloud.workloads ? 'Refresh' : 'Show what’s running'}</button></div>
        ${cloud.workloads ? `
          ${cloud.workloads.deployments.length ? `<div class="table-scroll"><table class="table"><thead><tr><th>Deployment</th><th>Ready</th><th>Image</th></tr></thead><tbody>${cloud.workloads.deployments.map((d) => `<tr><td class="mono">${esc(d.namespace)}/${esc(d.name)}</td><td>${d.ready} / ${d.wanted}</td><td class="mono small">${esc(d.image)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No deployments yet.</p>'}
          ${cloud.workloads.services.length ? `<div class="table-scroll"><table class="table"><thead><tr><th>Service</th><th>Type</th><th>Address</th></tr></thead><tbody>${cloud.workloads.services.map((v) => `<tr><td class="mono">${esc(v.namespace)}/${esc(v.name)}</td><td>${esc(v.type)} · ${esc(v.ports)}</td><td class="mono small">${v.address ? esc(v.address) : '<span class="muted">—</span>'}</td></tr>`).join('')}</tbody></table></div>` : ''}` : ''}
      </section>` : ''}
    ${!kube && ready ? `
      <section class="panel">
        <div class="panel-head"><h2>Services</h2><span class="muted">${services.length}</span></div>
        ${services.length ? `<ul class="service-list">${services.map(serviceRow).join('')}</ul>` : '<p class="muted">No services yet. Deploy a container image below.</p>'}
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Deploy a container</h2><span class="muted small">${cluster.provider === 'aws' ? `≈ ${usd(serviceEstimate({ size: 'small', count: 1 }).monthly)}/month at the smallest size` : 'Copies 0 = scale to zero: pay only when it’s used'}</span></div>
        ${serviceForm(null)}
      </section>` : ''}
    <section class="panel">
      ${settingRow('Delete this cluster', services.length ? 'Remove its services first.' : 'Takes down everything Lyrcloud built for it in your account.', `<button class="btn danger" data-action="cloud-delete-cluster"${services.length || cluster.status === 'deleting' ? ' disabled' : ''}>Delete cluster</button>`)}
    </section>`;
}

// ---- admin

async function loadAdminCloud() {
  adminCloud.loading = true;
  try {
    adminCloud.data = await cloudApi('/admin/cloud');
    adminCloud.error = '';
  } catch (error) {
    adminCloud.error = error.message;
  }
  adminCloud.loading = false;
  if (isAdminView()) render();
}

function adminCloudTab() {
  if (adminCloud.error) return `<section class="panel"><p class="form-error">${esc(adminCloud.error)}</p></section>`;
  if (!adminCloud.data) return '<section class="panel"><p class="muted">Loading…</p></section>';
  const { connections, clusters, services, features = {} } = adminCloud.data;
  const isSuper = profile?.role === 'superadmin';
  const toggle = (name, label, help) => settingRow(label, help, `<label class="inline-check"><input type="checkbox" data-action="cloud-feature" data-feature="${name}"${features[name] ? ' checked' : ''}${isSuper ? '' : ' disabled'} /> ${features[name] ? 'On' : 'Off'}</label>`);
  const stat = (label, value) => `<div class="stat"><span>${label}</span><strong>${value}</strong></div>`;
  return `
    <div class="stat-grid">
      ${stat('Connected accounts', connections.filter((c) => c.status === 'connected').length)}
      ${stat('Clusters', clusters.length)}
      ${stat('Services', services.length)}
      ${stat('Customer spend (est. / mo)', usd(clusters.reduce((s, c) => s + c.estimate.monthly, 0) + services.reduce((s, v) => s + v.estimate.monthly, 0)))}
    </div>
    <section class="panel">
      <div class="panel-head"><h2>Cloud features</h2></div>
      ${toggle('alibaba', 'Alibaba Cloud for customers', 'Shows the Alibaba Cloud connect card to everyone (staff always see it). Switch on once a real account has connected and built a service.')}
      ${toggle('upsell', 'Domain + CDN offer on services', 'Each running service shows “Put it on your own domain with the Lyrcloud CDN”, which opens Sites with the service as a cloud-app origin. Needs the lyrcloud-sites AppDistribution (deploy-sites.sh, then deploy-domains.sh).')}
      ${toggle('hosting', 'Managed hosting', 'Customers deploy apps on Lyrcloud’s own AWS account, without a cloud account of their own, paid with Lyrpay. Needs the hosting account set up first (scripts/deploy-hosting.sh).')}
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Clusters</h2></div>
      ${clusters.length ? `<div class="table-scroll"><table class="table"><thead><tr><th>Name</th><th>Owner</th><th>Region</th><th>Type</th><th>Status</th></tr></thead>
        <tbody>${clusters.map((c) => `<tr><td><a class="link mono" href="#/cloud/clusters/${c.id}">${esc(c.name)}</a></td><td>${esc(c.ownerEmail || '—')}</td><td>${regionLabel(c.provider, c.region)}</td><td>${esc(c.kind)}</td><td>${cloudStatus(c.status)}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="muted">No clusters yet.</p>'}
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Connections</h2></div>
      ${connections.length ? `<ul class="recent-list">${connections.map((c) => `<li><b>${esc(c.ownerEmail || '—')}</b> <span class="muted">${c.status}${c.accountId ? ` · ${esc(c.accountId)}` : ''}</span></li>`).join('')}</ul>` : '<p class="muted">Nobody has connected a cloud account yet.</p>'}
    </section>`;
}
adminTabs.cloud = adminCloudTab;

// ---- actions

const parseEnv = (text) => {
  const env = {};
  for (const line of String(text || '').split('\n').map((value) => value.trim()).filter(Boolean)) {
    const at = line.indexOf('=');
    if (at < 1) throw new Error(`Write “${line}” as NAME=value.`);
    env[line.slice(0, at).trim()] = line.slice(at + 1);
  }
  return env;
};
const serviceBody = (data) => {
  const body = {
    image: String(data.get('image') || '').trim(),
    port: Number(data.get('port')),
    size: String(data.get('size')),
    count: Number(data.get('count')),
    healthPath: String(data.get('healthPath') || '/').trim() || '/',
    env: parseEnv(data.get('env')),
  };
  const user = String(data.get('registryUser') || '').trim();
  const password = String(data.get('registryPassword') || '');
  if (data.get('registryOff')) body.registry = null;
  else if (password) body.registry = { username: user, password };
  else if (user && !document.querySelector('.registry-box summary .mono')) throw new Error('Add the registry password or token too.');
  return body;
};
const findCloudService = (id) => cloud.detail?.services.find((s) => s.id === id);

async function cloudRun(target, request, message, after) {
  if (target) target.disabled = true;
  try {
    const result = await request();
    if (message) toast(message);
    await after?.(result);
  } catch (error) {
    if (target) target.disabled = false;
    toast(error.message);
  }
}

const cloudClickActions = {
  'cloud-retry': () => {
    cloud.error = '';
    cloud.data = null;
    render();
  },
  'cloud-connect': (target) => cloudRun(target, () => cloudApi(`/cloud/connections/${target.dataset.provider || 'aws'}`, { method: 'POST' }), '', loadCloud),
  'cloud-disconnect': (target) => {
    const provider = target.dataset.provider || 'aws';
    if (!confirmed(target, `Disconnect ${CLOUD_NAMES[provider]} from Lyrcloud?`)) return;
    const after = { aws: 'Delete the lyrcloud-access stack in AWS to remove the role.', gcp: 'Delete the lyrcloud workload identity provider in Google Cloud to remove access.', azure: 'Delete the Lyrcloud app registration in Azure to remove access.', alibaba: 'Delete the lyrcloud-… role and OIDC provider in Alibaba Cloud RAM to remove access.' }[provider];
    cloudRun(target, () => cloudApi(`/cloud/connections/${provider}`, { method: 'DELETE' }), `Disconnected. ${after}`, loadCloud);
  },
  'cloud-pay': (target) => cloudRun(target, () => cloudApi(`/cloud/clusters/${currentRoute.clusterId}/pay`, { method: 'POST' }), '', ({ payUrl }) => { location.href = payUrl; }),
  'cloud-payment-check': (target) => cloudRun(target, () => cloudApi(`/cloud/clusters/${currentRoute.clusterId}/payment`, { method: 'POST' }), '', ({ cluster }) => {
    if (cluster.status === 'awaiting_payment') toast('Lyrpay hasn’t confirmed the payment yet. Try again in a moment.');
    cloud.data = null;
    return cluster.status === 'deleted' ? go('#/cloud') : loadCloudCluster(currentRoute.clusterId);
  }),
  'cloud-upsell': (target) => {
    sessionStorage.setItem('lyr.appOrigin', new URL(target.dataset.url).host);
    toast('Pick the domain (or add one), then open CDN & HTTPS: the app is filled in.');
    go('#/');
  },
  'cloud-workloads': (target) => cloudRun(target, () => cloudApi(`/cloud/clusters/${currentRoute.clusterId}/workloads`), '', (result) => { cloud.workloads = result; render(); }),
  'hosting-credit': (target) => cloudRun(target, () => cloudApi('/cloud/hosting/credit', { method: 'POST', body: JSON.stringify({ cents: Number(target.dataset.cents) }) }), '', ({ payUrl }) => { location.href = payUrl; }),
  'hosting-pay': (target) => cloudRun(target, () => cloudApi(`/cloud/hosting/apps/${target.dataset.id}/pay`, { method: 'POST' }), '', ({ payUrl }) => { location.href = payUrl; }),
  'hosting-delete': (target) => {
    if (!confirmed(target, `Delete ${target.dataset.name}? It stops and its address goes away.`)) return;
    cloudRun(target, () => cloudApi(`/cloud/hosting/apps/${target.dataset.id}`, { method: 'DELETE' }), 'Deleting…', () => { cloud.hosting = null; render(); });
  },
  'cloud-delete-server': (target) => {
    if (!confirmed(target, `Delete ${target.dataset.name}? The server and its disk are erased.`)) return;
    cloudRun(target, () => cloudApi(`/cloud/servers/${target.dataset.id}`, { method: 'DELETE' }), `Deleting ${target.dataset.name}…`, loadCloud);
  },
  'cloud-copy': async (target) => {
    try {
      await navigator.clipboard.writeText(target.dataset.text);
      toast('Copied');
    } catch {
      toast('Couldn’t copy. Select it and copy it yourself.');
    }
  },
  'cloud-copy-script': async (target) => {
    const script = cloud.data?.connections?.[target.dataset.provider]?.setupScript || '';
    try {
      await navigator.clipboard.writeText(script);
      toast('Script copied. Paste it into Cloud Shell and press Enter.');
    } catch {
      toast('Couldn’t copy. Select the script and copy it yourself.');
    }
  },
  'cloud-delete-cluster': (target) => {
    if (!confirmed(target, `Delete ${cloud.detail.cluster.name}? Everything Lyrcloud built for it in your AWS account is removed.`)) return;
    cloudRun(target, () => cloudApi(`/cloud/clusters/${currentRoute.clusterId}`, { method: 'DELETE' }), 'Deleting the cluster…', () => { cloud.data = null; return loadCloudCluster(currentRoute.clusterId); });
  },
  'cloud-edit-service': (target) => {
    cloud.editing = cloud.editing === target.dataset.id ? null : target.dataset.id;
    render();
  },
  'cloud-delete-service': (target) => {
    const service = findCloudService(target.dataset.id);
    if (!confirmed(target, `Remove ${service.name}? Its containers and load balancer are deleted.`)) return;
    cloudRun(target, () => cloudApi(`/cloud/services/${service.id}`, { method: 'DELETE' }), `Removing ${service.name}…`, () => loadCloudCluster(currentRoute.clusterId));
  },
};

const cloudChangeActions = {
  'cloud-estimate': () => updateClusterEstimate(),
  'cloud-feature': (target) => cloudRun(target, () => cloudApi('/admin/cloud/settings', { method: 'PUT', body: JSON.stringify({ [target.dataset.feature]: target.checked }) }),
    `${{ upsell: 'Domain + CDN offer', hosting: 'Managed hosting', alibaba: 'Alibaba Cloud' }[target.dataset.feature]} ${target.checked ? 'on' : 'off'}`, () => { adminCloud.data = null; cloud.data = null; loadAdminCloud(); }),
  'cloud-server-provider': (target) => {
    cloud.serverProvider = target.value;
    render();
  },
  'cloud-provider': (target) => {
    cloud.formProvider = target.value;
    render();
  },
};

const cloudFormActions = {
  'cloud-connect-finish': (form, data) => {
    const provider = form.dataset.provider || 'aws';
    const body = provider === 'aws' ? { roleArn: String(data.get('roleArn')).trim() } : Object.fromEntries([...data.entries()].map(([k, v]) => [k, String(v).trim()]));
    cloudRun(form.querySelector('[type="submit"]'), () => cloudApi(`/cloud/connections/${provider}`, { method: 'PUT', body: JSON.stringify(body) }), `${CLOUD_NAMES[provider]} connected`, loadCloud);
  },
  'cloud-create-cluster': (form, data) => {
    const kind = String(data.get('kind'));
    const body = {
      name: String(data.get('name')).trim().toLowerCase(), provider: String(data.get('provider')), region: String(data.get('region')), kind,
      ...(kind === 'kubernetes' && data.get('nodeType') ? { nodeType: String(data.get('nodeType')), nodes: Number(data.get('nodes')) } : {}),
      ...(kind === 'kubernetes' && data.get('adminArn') !== null ? { adminArn: String(data.get('adminArn') || '').trim() } : {}),
    };
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    cloudApi('/cloud/clusters', { method: 'POST', body: JSON.stringify(body) }).then(({ cluster, payUrl }) => {
      cloud.data = null;
      if (payUrl) {
        toast('Pay the first month of Kubernetes management in Lyrpay; Lyrcloud builds the cluster as soon as it’s paid.');
        location.href = payUrl;
        return;
      }
      toast(`Building ${cluster.name}…`);
      go(`#/cloud/clusters/${cluster.id}`);
    }, (error) => {
      button.disabled = false;
      showFormError(form, error.message);
    });
  },
  'hosting-create': (form, data) => {
    let env;
    try {
      env = parseEnv(data.get('env'));
    } catch (error) {
      return toast(error.message);
    }
    const body = { name: String(data.get('name')).trim(), image: String(data.get('image')).trim(), port: Number(data.get('port')), size: String(data.get('size')), count: Number(data.get('count')), billing: String(data.get('billing')), env };
    cloudRun(form.querySelector('[type="submit"]'), () => cloudApi('/cloud/hosting/apps', { method: 'POST', body: JSON.stringify(body) }), '', ({ payUrl }) => {
      if (payUrl) { location.href = payUrl; return; }
      toast('Deploying… your address is ready in about 5 minutes');
      cloud.hosting = null;
      render();
    });
  },
  'cloud-create-server': (form, data) => cloudRun(form.querySelector('[type="submit"]'),
    () => cloudApi('/cloud/servers', { method: 'POST', body: JSON.stringify(Object.fromEntries([...data.entries()].map(([k, v]) => [k, String(v).trim()]))) }),
    'Creating the server… it’s ready in a few minutes', () => { form.reset(); return loadCloud(); }),
  'cloud-apply': (form, data) => {
    cloud.manifests = String(data.get('manifests') || '');
    cloudRun(form.querySelector('[type="submit"]'), () => cloudApi(`/cloud/clusters/${currentRoute.clusterId}/apply`, { method: 'POST', body: JSON.stringify({ manifests: cloud.manifests }) }),
      '', ({ results }) => {
        cloud.applyResults = results;
        toast(results.every((r) => r.ok) ? `Applied ${results.length} manifest${results.length === 1 ? '' : 's'}` : 'Some manifests weren’t applied; see why below.');
        render();
      });
  },
  'cloud-resize': (form, data) => cloudRun(form.querySelector('[type="submit"]'),
    () => cloudApi(`/cloud/clusters/${currentRoute.clusterId}`, { method: 'PUT', body: JSON.stringify({ nodes: Number(data.get('nodes')) }) }), 'Resizing…', () => loadCloudCluster(currentRoute.clusterId)),
  'cloud-create-service': (form, data) => {
    let body;
    try {
      body = { name: String(data.get('name')).trim().toLowerCase(), ...serviceBody(data) };
    } catch (error) {
      return toast(error.message);
    }
    cloudRun(form.querySelector('[type="submit"]'), () => cloudApi(`/cloud/clusters/${currentRoute.clusterId}/services`, { method: 'POST', body: JSON.stringify(body) }),
      `Deploying ${body.name}… load balancers take about 5 minutes`, () => loadCloudCluster(currentRoute.clusterId));
  },
  'cloud-update-service': (form, data) => {
    let body;
    try {
      body = serviceBody(data);
    } catch (error) {
      return toast(error.message);
    }
    cloudRun(form.querySelector('[type="submit"]'), () => cloudApi(`/cloud/services/${form.dataset.id}`, { method: 'PUT', body: JSON.stringify(body) }),
      'Redeploying…', () => { cloud.editing = null; return loadCloudCluster(currentRoute.clusterId); });
  },
};

// ---- affiliates and partners (account API, api/account/affiliates.mjs)
// Affiliates use their page in Lyrsoft (lyrsoft.com/app/#/affiliate); staff manage the program here, in the
// admin console's Affiliates tab.

const LYRSOFT_AFFILIATE_URL = 'https://lyrsoft.com/app/#/affiliate';
const adminAffiliates = { data: null, error: '', loading: false, filter: 'all' };
const cents = (n) => `${n < 0 ? '−' : ''}$${(Math.abs(n || 0) / 100).toFixed(2)}`;
const pct = (n) => `${Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 1 })}%`;
const COMMISSION_STATUS = { pending: '<span class="status pending">◌ Held</span>', paid: '<span class="status ok">● Paid</span>', reversed: '<span class="status error">✕ Reversed</span>' };
const PARTNER_STATUS = { pending: '<span class="status pending">◌ In review</span>', approved: '<span class="status ok">● Approved</span>', rejected: '<span class="status error">✕ Not approved</span>', suspended: '<span class="status error">✕ Suspended</span>' };

async function loadAdminAffiliates() {
  adminAffiliates.loading = true;
  try {
    adminAffiliates.data = await api('/admin/affiliates');
    adminAffiliates.error = '';
  } catch (error) {
    adminAffiliates.error = error.message;
  }
  adminAffiliates.loading = false;
  if (isAdminView()) render();
}

function commissionStatus(c) {
  if (c.status === 'pending' && c.payoutId) return '<span class="status pending">◌ In payout</span>';
  if (c.status === 'pending' && c.commissionCents > 0 && Date.parse(c.availableAt) > Date.now()) return `<span class="status pending">◌ Held to ${esc(new Date(c.availableAt).toLocaleDateString())}</span>`;
  if (c.status === 'pending') return '<span class="status ok">● Available</span>';
  return COMMISSION_STATUS[c.status] || esc(c.status);
}

function adminAffiliatesTab() {
  if (adminAffiliates.error) return `<section class="panel"><p class="form-error">${esc(adminAffiliates.error)}</p></section>`;
  if (!adminAffiliates.data) return '<section class="panel"><p class="muted">Loading…</p></section>';
  const { settings, terms, affiliates, payouts, recent } = adminAffiliates.data;
  const isSuper = profile?.role === 'superadmin';
  const lock = isSuper ? '' : ' disabled';
  const stat = (label, value) => `<div class="stat"><span>${label}</span><strong>${value}</strong></div>`;
  const sum = (key) => affiliates.reduce((t, a) => t + (a.balances[key] || 0), 0);
  const applications = affiliates.filter((a) => a.partner?.status === 'pending');
  const waiting = payouts.filter((p) => p.status === 'requested');
  const filter = adminAffiliates.filter;
  const shown = affiliates
    .filter((a) => filter === 'all' ? a.referrals || a.partner || a.sales : filter === 'partners' ? a.partner?.status === 'approved' : filter === 'everyone' ? true : a.status === 'suspended')
    .sort((a, b) => b.balances.lifetimeCents - a.balances.lifetimeCents || b.referrals - a.referrals);
  const partnerControls = (a) => `
    <select data-action="affiliate-admin" data-user="${esc(a.userId)}" data-field="tier" aria-label="Tier">${Object.entries(terms.tiers).map(([id, name]) => `<option value="${id}"${a.partner?.tier === id ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select>`;
  return `
    <div class="stat-grid">
      ${stat('Affiliates with referrals', affiliates.filter((a) => a.referrals).length)}
      ${stat('Approved partners', affiliates.filter((a) => a.partner?.status === 'approved').length)}
      ${stat('Owed (held + available)', cents(sum('pendingCents') + Math.max(0, sum('availableCents')) + sum('requestedCents')))}
      ${stat('Paid out', cents(sum('paidCents')))}
    </div>
    ${waiting.length ? `<section class="panel">
      <div class="panel-head"><h2>Payouts to send (${waiting.length})</h2></div>
      <p class="muted small">Send the money yourself (Lyrpay, PayPal or bank), then mark it paid with the reference. “Reject” puts the amount back in their balance and emails them.</p>
      <div class="table-scroll"><table class="table"><thead><tr><th>Affiliate</th><th>Amount</th><th>Pay to</th><th>Asked</th><th></th></tr></thead><tbody>
      ${waiting.map((p) => `<tr><td>${esc(p.affiliateEmail || p.affiliateId)}</td><td><b>${cents(p.amountCents)}</b></td><td>${esc(terms.payoutMethods[p.method?.method] || '—')}<br><span class="mono small">${esc(p.method?.details || p.email || '')}</span></td><td>${esc(new Date(p.requestedAt).toLocaleDateString())}</td>
        <td>${isSuper ? `<form class="row" data-form="affiliate-payout-decide" data-user="${esc(p.affiliateId)}" data-id="${esc(p.payoutId)}"><input name="reference" placeholder="Reference or reason" maxlength="200" /><button class="btn primary small" name="status" value="paid">Mark paid</button><button class="btn small" name="status" value="rejected">Reject</button></form>` : '<span class="muted">Super admin pays</span>'}</td></tr>`).join('')}
      </tbody></table></div>
    </section>` : ''}
    ${applications.length ? `<section class="panel">
      <div class="panel-head"><h2>Partner applications (${applications.length})</h2></div>
      ${applications.map((a) => `
        <article class="affiliate-app">
          <h3>${esc(a.partner.company)} <span class="muted small">${esc(a.email || '')}</span></h3>
          <p><a class="link" href="${esc(a.partner.website)}" target="_blank" rel="noopener">${esc(a.partner.website)}</a> · ${esc(a.partner.country)} · ${esc(terms.partnerTypes[a.partner.type] || a.partner.type)}${a.partner.audience ? ` · ${esc(a.partner.audience)}` : ''}</p>
          <p>${esc(a.partner.about)}</p>
          <p class="muted small">Applied ${esc(new Date(a.partner.appliedAt).toLocaleDateString())} · ${a.referrals} referred · ${cents(a.balances.lifetimeCents)} earned so far</p>
          <div class="row">${partnerControls(a)}<button class="btn primary" data-action="affiliate-decide" data-user="${esc(a.userId)}" data-value="approved">Approve</button><button class="btn" data-action="affiliate-decide" data-user="${esc(a.userId)}" data-value="rejected">Decline</button></div>
        </article>`).join('')}
    </section>` : ''}
    <section class="panel">
      <div class="panel-head"><h2>Affiliates</h2>
        <select data-action="affiliate-filter" aria-label="Show">${[['all', 'With referrals or partners'], ['partners', 'Approved partners'], ['suspended', 'Suspended'], ['everyone', 'Everyone with a code']].map(([id, label]) => `<option value="${id}"${filter === id ? ' selected' : ''}>${label}</option>`).join('')}</select></div>
      ${shown.length ? `<div class="table-scroll"><table class="table"><thead><tr><th>Affiliate</th><th>Code</th><th>Referred</th><th>Sales</th><th>Earned</th><th>Available</th><th>Partner</th><th></th></tr></thead><tbody>
      ${shown.map((a) => `<tr>
        <td>${esc(a.name || a.email || a.userId)}${a.name && a.email ? `<br><span class="muted small">${esc(a.email)}</span>` : ''}</td>
        <td class="mono">${esc(a.code)}</td><td>${a.referrals}</td><td>${a.sales} · ${cents(a.salesCents)}</td><td>${cents(a.balances.lifetimeCents)}</td><td>${cents(a.balances.availableCents)}</td>
        <td>${a.partner ? `${PARTNER_STATUS[a.partner.status] || ''}${a.partner.status === 'approved' ? `<br>${partnerControls(a)}` : ''}` : '<span class="muted">—</span>'}</td>
        <td>${a.partner?.status === 'approved' ? `<button class="btn small" data-action="affiliate-decide" data-user="${esc(a.userId)}" data-value="suspended">Remove partner</button> ` : a.partner?.status === 'suspended' || a.partner?.status === 'rejected' ? `<button class="btn small" data-action="affiliate-decide" data-user="${esc(a.userId)}" data-value="approved">Approve</button> ` : ''}
          ${a.status === 'suspended' ? `<button class="btn small" data-action="affiliate-status" data-user="${esc(a.userId)}" data-value="active">Reinstate</button>` : `<button class="btn small danger" data-action="affiliate-status" data-user="${esc(a.userId)}" data-value="suspended">Suspend</button>`}</td>
      </tr>`).join('')}
      </tbody></table></div>` : '<p class="muted">No affiliates here yet. Share lyrcloud.com/partners to get people started.</p>'}
    </section>
    ${recent.length ? `<section class="panel"><div class="panel-head"><h2>Latest commissions</h2></div><div class="table-scroll"><table class="table"><thead><tr><th>Date</th><th>Affiliate</th><th>Order</th><th>Sale</th><th>Commission</th><th>Status</th></tr></thead><tbody>
      ${recent.map((c) => `<tr><td>${esc(new Date(c.createdAt).toLocaleDateString())}</td><td>${esc(c.affiliateEmail || '—')}</td><td>${esc(c.description || c.source)}</td><td>${c.saleCents ? cents(c.saleCents) : '—'}</td><td>${cents(c.commissionCents)}</td><td>${commissionStatus(c)}</td></tr>`).join('')}
    </tbody></table></div></section>` : ''}
    <section class="panel">
      <div class="panel-head"><h2>Program settings</h2>${isSuper ? '' : '<span class="muted small">Only the super admin can change these</span>'}</div>
      <form class="stack" data-form="affiliate-settings">
        <label class="inline-check"><input type="checkbox" name="enabled"${settings.enabled ? ' checked' : ''}${lock} /> Program on (new referrals and commissions count)</label>
        <div class="field-grid">
          ${Object.entries(terms.sources).map(([id, label]) => `<label class="field">${esc(label)} commission (%${id === 'lyrcloud-domain' ? ' of margin' : ''})<input name="rate:${id}" type="number" min="0" max="90" step="0.5" value="${settings.rates[id]}"${lock} /></label>`).join('')}
          ${Object.entries(terms.tiers).map(([id, name]) => `<label class="field">${esc(name)} bonus (+%)<input name="tier:${id}" type="number" min="0" max="50" step="0.5" value="${settings.tierBonus[id]}"${lock} /></label>`).join('')}
          <label class="field">Referral window for new accounts (days)<input name="attributionDays" type="number" min="1" max="365" value="${settings.attributionDays}"${lock} /></label>
          <label class="field">Earn on payments for (months)<input name="recurringMonths" type="number" min="0" max="120" value="${settings.recurringMonths}"${lock} /></label>
          <label class="field">Hold before payout (days)<input name="holdDays" type="number" min="0" max="180" value="${settings.holdDays}"${lock} /></label>
          <label class="field">Minimum payout ($)<input name="minPayout" type="number" min="1" max="10000" step="1" value="${settings.minPayoutCents / 100}"${lock} /></label>
        </div>
        ${isSuper ? '<div class="row"><button class="btn primary">Save program settings</button></div>' : ''}
      </form>
    </section>`;
}
adminTabs.affiliates = adminAffiliatesTab;

// ---- Security: Lyr Watch alerts (GET /admin/alerts, api/account/alerts.mjs), checked every 15 minutes.
const adminAlerts = { data: null, error: '', loading: false, severity: 'all' };
const ALERT_SOURCES = 'Lyr Shield blocks on lyrcloud.com, Lyrshop and customer sites · refused sign-ups · new accounts in every user pool · risky AWS account events · API error bursts on every product and customer app';

async function loadAdminAlerts() {
  adminAlerts.loading = true;
  try {
    adminAlerts.data = await api('/admin/alerts');
    adminAlerts.error = '';
  } catch (error) {
    adminAlerts.error = error.message;
  }
  adminAlerts.loading = false;
  render();
}

// Opening the Security tab reads the alerts: the ones that were new stay marked until the next visit.
async function markAlertsRead() {
  const data = adminAlerts.data;
  // One try per load of the alerts: render() runs this again, so a failed POST must not retry on every render
  // (that loop re-rendered the page nonstop and the header jumped).
  if (!data?.unread || adminAlerts.marking || adminAlerts.markTried === data) return;
  adminAlerts.marking = true;
  adminAlerts.markTried = data;
  adminAlerts.newSince = data.readAt || '';
  try {
    const { readAt } = await api('/admin/alerts/read', { method: 'POST' });
    data.unread = 0;
    data.readAt = readAt;
  } catch {
    // the count just stays until the alerts are loaded again
    adminAlerts.marking = false;
    return;
  }
  adminAlerts.marking = false;
  render();
}

const EMAIL_MODE_LABELS = {
  critical: 'Critical only: AWS account events (root keys from a new place, new IAM users or keys, logging turned off)',
  daily: 'Critical at once, plus one summary a day at 08:00 UTC',
  all: 'Every new alert (up to every 15 minutes)',
  off: 'No email: the admin console only',
};

function adminSecurityTab() {
  if (adminAlerts.error) return `<section class="panel"><p class="form-error">${esc(adminAlerts.error)}</p><button class="btn" data-action="admin-refresh">Try again</button></section>`;
  if (!adminAlerts.data) return '<section class="panel"><p class="muted">Loading alerts…</p></section>';
  const { alerts, lastRun, email = 'critical', emailModes = Object.keys(EMAIL_MODE_LABELS) } = adminAlerts.data;
  const isSuper = profile?.role === 'superadmin';
  const isNew = (a) => adminAlerts.newSince !== undefined && (!adminAlerts.newSince || a.at > adminAlerts.newSince);
  const day = Date.now() - 86400000;
  const recent = alerts.filter((a) => Date.parse(a.at) > day);
  const stat = (label, value) => `<div class="stat"><span>${label}</span><strong>${value}</strong></div>`;
  const s = lastRun?.stats || {};
  const shown = adminAlerts.severity === 'all' ? alerts : alerts.filter((a) => a.severity === adminAlerts.severity);
  const filters = [['all', 'All'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']]
    .map(([id, label]) => `<button class="btn small${adminAlerts.severity === id ? ' primary' : ''}" data-action="alerts-severity" data-severity="${id}">${label}</button>`).join('');
  const list = shown.length
    ? `<ul class="watch-list">${shown.map((a) => `
        <li class="watch-item sev-${esc(a.severity)}">
          <div class="watch-meta">${isNew(a) ? '<span class="badge new-badge">New</span>' : ''}<span class="watch-sev">${esc(a.severity)}</span><span class="badge">${esc(a.product)}</span><span class="muted">${formatDate(a.at)}</span></div>
          <b>${esc(a.title)}</b>
          <p class="muted">${esc(a.detail)}</p>
        </li>`).join('')}</ul>`
    : '<p class="muted">No alerts. Everything Lyr Watch looks at has been quiet.</p>';
  return `
    <div class="stat-grid">
      ${stat('High alerts, 24 h', recent.filter((a) => a.severity === 'high').length)}
      ${stat('All alerts, 24 h', recent.length)}
      ${stat('Shield blocks, last check', s.shieldBlocks ?? '—')}
      ${stat('Sign-ups refused, last check', s.signUpsRefused ?? '—')}
    </div>
    <section class="panel">
      <div class="panel-head"><h2>Lyr Watch</h2><span class="muted">${lastRun?.lastRun ? `Last check ${formatDate(new Date(lastRun.lastRun).toISOString())}` : 'Not run yet'}</span></div>
      <p class="muted">Checks every 15 minutes and shows anything new here and on the bell at the top (the same alert at most every 6 hours). Watches: ${ALERT_SOURCES}.</p>
      <div class="setting-row">
        <div><h3>Email</h3><p>What reaches the super admin’s inbox. Every alert is here either way.</p></div>
        <div class="setting-control">${isSuper
          ? `<select data-action="alerts-email" aria-label="Lyr Watch email">${emailModes.map((m) => `<option value="${m}"${m === email ? ' selected' : ''}>${esc(EMAIL_MODE_LABELS[m] || m)}</option>`).join('')}</select>`
          : `<span class="muted">${esc(EMAIL_MODE_LABELS[email] || email)}</span>`}</div>
      </div>
      ${lastRun?.errors?.length ? `<p class="form-error">Last check couldn’t read: ${esc(lastRun.errors.join('; '))}</p>` : ''}
      <div class="row">${filters}</div>
      ${list}
    </section>`;
}
adminTabs.security = adminSecurityTab;

// ---- Monitoring (GET /admin/monitoring, api/account/monitoring.mjs): read live, cached 5 minutes on the server.
const adminMonitoring = { data: null, error: '', loading: false };
async function loadAdminMonitoring(fresh = false) {
  adminMonitoring.loading = true;
  if (fresh) render();
  try {
    adminMonitoring.data = await api(`/admin/monitoring${fresh ? '?fresh=1' : ''}`);
    adminMonitoring.error = '';
  } catch (error) {
    adminMonitoring.error = error.message;
  }
  adminMonitoring.loading = false;
  if (isAdminView()) render();
}

function adminMonitoringTab() {
  const m = adminMonitoring;
  if (m.error) return `<section class="panel"><p class="form-error">${esc(m.error)}</p><button class="btn" data-action="admin-refresh">Try again</button></section>`;
  if (!m.data) return '<section class="panel"><p class="muted">Checking every product, Lambda and API…</p></section>';
  const d = m.data;
  const num = (n) => (n == null ? '—' : Number(n).toLocaleString());
  const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(x < 0.01 ? 2 : 1)}%`);
  const dot = (state) => `<span class="mon-dot mon-${esc(state)}" aria-hidden="true"></span>`;
  const failed = (part) => (d.failed?.[part] ? `<p class="form-error">Couldn’t read this: ${esc(d.failed[part])}</p>` : '');
  const stat = (label, value) => `<div class="stat"><span>${label}</span><strong>${value}</strong></div>`;
  const products = d.products || [];
  const lambdas = d.lambdas || [];
  const apis = d.apis || [];
  const problems = d.problems || [];
  const b = d.backup;
  const e = d.email;
  const tenants = d.cdn?.tenants || [];
  const w = d.watch;
  const sev = { high: 'High', medium: 'Medium', low: 'Low' };
  return `
    <div class="stat-grid">
      ${stat('Products up', `${products.filter((p) => p.state !== 'down').length} / ${products.length}`)}
      ${stat('Lambda errors, 24 h', num(lambdas.reduce((n, l) => n + l.errors, 0)))}
      ${stat('API 5xx, 24 h', num(apis.reduce((n, a) => n + a.c5xx, 0)))}
      ${stat('Needs a look', problems.length)}
    </div>
    <section class="panel">
      <div class="panel-head"><h2>Needs a look</h2><span class="muted">Checked ${formatDate(d.at)} · <button class="link-button" data-action="admin-refresh">${m.loading ? 'Checking…' : 'Check now'}</button></span></div>
      ${problems.length
        ? `<ul class="watch-list">${problems.map((p) => `<li class="watch-item sev-${esc(p.severity)}"><div class="watch-meta"><span class="watch-sev">${sev[p.severity]}</span></div><b>${esc(p.text)}</b></li>`).join('')}</ul>`
        : '<p>✓ Nothing needs a look. Every product answers, nothing is failing, and last night’s backup ran.</p>'}
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Products</h2><span class="muted">Each home page, fetched from the API just now</span></div>
      ${failed('products')}
      <div class="table-scroll"><table class="table"><thead><tr><th>Product</th><th>State</th><th>Answer</th><th>Time</th></tr></thead><tbody>
        ${products.map((p) => `<tr><td><a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.name)}</a></td><td>${dot(p.state)} ${esc(p.state)}</td><td>${p.status || esc(p.error || '—')}</td><td>${num(p.ms)} ms</td></tr>`).join('')}
      </tbody></table></div>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Lyr Backup</h2><span class="muted">Every table, user pool, DNS zone, site and uploaded file, nightly at 03:30 UTC</span></div>
      ${failed('backup')}
      ${b ? `<p>${dot(b.state === 'ok' ? 'up' : 'down')} ${b.day ? `Last backup <b>${esc(b.day)}</b>, finished ${formatDate(b.finishedAt)} in ${num(b.seconds)} s.` : esc(b.message || 'No backup found.')}</p>
        ${b.day ? `<p class="muted">${num(b.tables)} tables (${num(b.items)} items) · ${num(b.userPools)} user pools · ${num(b.zones)} DNS zones · ${num(b.sites)} customer sites · ${num(b.accounts)} customer accounts · ${num(b.files)} files in ${num(b.mirrors)} mirrored buckets</p>` : ''}
        ${b.errors?.length ? `<ul>${b.errors.map((x) => `<li class="form-error">${esc(x)}</li>`).join('')}</ul>` : ''}` : ''}
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Lambda functions</h2><span class="muted">Last 24 hours, failing first</span></div>
      ${failed('lambdas')}
      <div class="table-scroll"><table class="table"><thead><tr><th>Function</th><th>Calls</th><th>Errors</th><th>Error rate</th><th>Throttled</th></tr></thead><tbody>
        ${lambdas.slice(0, 40).map((l) => `<tr${l.errors && !l.expected ? ' class="row-warn"' : ''}><td><code>${esc(l.name)}</code>${l.expected ? `<br><span class="muted small">${esc(l.expected)}</span>` : ''}</td><td>${num(l.calls)}</td><td>${num(l.errors)}</td><td>${pct(l.errorRate)}</td><td>${num(l.throttles)}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No calls in the last 24 hours.</td></tr>'}
      </tbody></table></div>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>APIs</h2><span class="muted">Last 24 hours</span></div>
      ${failed('apis')}
      <div class="table-scroll"><table class="table"><thead><tr><th>API</th><th>Requests</th><th>4xx</th><th>5xx</th></tr></thead><tbody>
        ${apis.map((a) => `<tr${a.c5xx ? ' class="row-warn"' : ''}><td>${esc(a.name)}</td><td>${num(a.requests)}</td><td>${num(a.c4xx)}</td><td>${num(a.c5xx)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No requests in the last 24 hours.</td></tr>'}
      </tbody></table></div>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Email (Amazon SES)</h2></div>
      ${failed('email')}
      ${e ? `<p>${num(e.sent24h)} sent in 24 hours (limit ${num(e.max24h)}) · bounce rate ${pct(e.bounceRate)} · complaint rate ${pct(e.complaintRate)} · sending ${esc((e.enforcement || 'unknown').toLowerCase())}${e.production ? '' : ' · <b>still in the SES sandbox</b>'}</p>` : ''}
    </section>
    <section class="panel">
      <div class="panel-head"><h2>CDN</h2><span class="muted">${tenants.length} site${tenants.length === 1 ? '' : 's'} on Lyrcloud’s CDN</span></div>
      ${failed('cdn')}
      <ul class="plain-list">${tenants.map((t) => `<li>${dot(t.enabled && t.status === 'Deployed' ? 'up' : 'slow')} ${esc(t.domains.join(', ') || t.name)} <span class="muted">· ${t.enabled ? esc(t.status) : 'disabled'}</span></li>`).join('')}</ul>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Lyr Watch</h2></div>
      ${w ? `<p>Last check ${formatDate(new Date(w.lastRun).toISOString())} · ${num(w.alerts)} new alert${w.alerts === 1 ? '' : 's'} · email: ${esc(w.emailMode || 'critical')}</p>${w.errors?.length ? `<p class="form-error">${esc(w.errors.join('; '))}</p>` : ''}` : '<p class="muted">Not run yet.</p>'}
    </section>`;
}
adminTabs.monitoring = adminMonitoringTab;
// ---- Lyr Browser: links a browser to this account for Lyr VPN. The browser opens
// #/vpn-connect?pair=<random code>&name=<computer>, the signed-in owner confirms here, and the browser
// collects its key from the VPN API. The pairing code is the only secret in the link and works once.
const VPN_ENABLED = !VPN_API_BASE.endsWith('.invalid');
const vpnConnect = { state: 'ask', error: '' };
views['vpn-connect'] = (route) => {
  const pair = route.params.get('pair') || '';
  const name = (route.params.get('name') || 'Lyr Browser').slice(0, 40);
  const valid = /^[A-Za-z0-9_-]{32,64}$/.test(pair);
  let body;
  if (!VPN_ENABLED) body = '<p>Lyr VPN isn’t available yet. Your browser works without it, with ad blocking and Tor windows.</p>';
  else if (!valid) body = '<p>This link isn’t complete. In Lyr Browser, click the VPN button and choose <b>Connect your Lyr account</b> again.</p>';
  else if (vpnConnect.state === 'done') body = `<p><b>${esc(name)}</b> is linked to your account. Go back to Lyr Browser: the VPN switches on by itself in a few seconds.</p><p class="muted">You can remove it any time from your devices list.</p>`;
  else body = `<p>Link <b>${esc(name)}</b> to your Lyr account so it can use Lyr VPN?</p>
      <p class="muted">Only do this if you just clicked “Connect your Lyr account” in Lyr Browser on this computer. It counts as one of your VPN devices.</p>
      ${vpnConnect.error ? `<p class="error-text">${esc(vpnConnect.error)}</p>` : ''}
      <div class="row"><button class="btn primary" data-action="vpn-pair" data-pair="${esc(pair)}" data-name="${esc(name)}"${vpnConnect.state === 'busy' ? ' disabled' : ''}>Link this browser</button></div>`;
  return `${pageHead('Connect Lyr Browser', 'Lyr VPN in your browser, with your Lyr account.')}<section class="panel">${body}</section>`;
};
const vpnClickActions = {};
vpnClickActions['vpn-pair'] = async (target) => {
  vpnConnect.state = 'busy';
  vpnConnect.error = '';
  render();
  try {
    await api('/vpn/browser/pair', { method: 'POST', body: JSON.stringify({ pair: target.dataset.pair, name: target.dataset.name }) }, VPN_API_BASE);
    vpnConnect.state = 'done';
  } catch (error) {
    vpnConnect.state = 'ask';
    vpnConnect.error = error.message;
  }
  render();
};

// Old links (and the program's emails) still open the affiliate page, now on Lyrsoft.
// Where an audit entry's target lives in the dashboard (entries before areas existed are domains).
const AUDIT_PAGES = { functions: '#/workers', storage: '#/workers', databases: '#/databases', queues: '#/queues', vectors: '#/vectors', email: '#/email',
  realtime: '#/realtime', workflows: '#/workflows', images: '#/images', challenge: '#/challenge', monitors: '#/monitors', links: '#/links', me: '#/settings', admin: '#/admin' };
function auditTarget(e) {
  if (!e.target) return '<span class="muted">—</span>';
  const site = (e.area || 'domains') === 'domains' && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(e.target);
  const href = site ? `#/zones/${encodeURIComponent(e.target)}/overview` : AUDIT_PAGES[e.area];
  return href ? `<a class="link" href="${href}">${esc(e.target)}</a>` : esc(e.target);
}

// The audit log: every change made through the domains, functions and account APIs (api/domains/audit.mjs), newest first.
const auditLog = { entries: null, next: null, loading: false, error: '' };
async function loadAudit(more = false) {
  auditLog.loading = true;
  try {
    const page = await domainsApi(`/domains/audit${more && auditLog.next ? `?before=${encodeURIComponent(auditLog.next)}` : ''}`);
    auditLog.entries = more ? [...(auditLog.entries || []), ...page.entries] : page.entries;
    auditLog.next = page.next;
    auditLog.keepDays = page.keepDays;
    auditLog.error = '';
  } catch (error) {
    auditLog.error = error.message;
  }
  auditLog.loading = false;
  if (currentRoute?.view === 'audit') render();
}

views.audit = () => {
  const head = pageHead('Audit log', 'Every change to your sites, DNS, security rules, domains, Edge Functions, secrets, storage, databases, profile and more, including CI deploys and staff actions on your account: who made it, when and from where.',
    '<button class="btn small" data-action="audit-refresh">Refresh</button>');
  if (auditLog.error) return `${head}<section class="panel"><p class="form-error">${esc(auditLog.error)}</p></section>`;
  if (!auditLog.entries) return `${head}<section class="panel"><p class="muted">Loading…</p></section>`;
  if (!auditLog.entries.length) return `${head}<section class="panel"><p class="muted">No changes yet. Everything you change from now on shows up here.</p></section>`;
  const when = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  return `${head}
    <section class="panel">
      <div class="table-scroll"><table class="table"><thead><tr><th>When</th><th>What</th><th>On</th><th>Who</th><th>From</th></tr></thead><tbody>
      ${auditLog.entries.map((e) => `<tr><td>${esc(when(e.at))}</td><td>${esc(e.action)}${e.ok ? '' : ` <span class="status bad">Failed (${esc(e.status)})</span>`}</td><td>${auditTarget(e)}</td><td>${esc(e.actor)}</td><td><span class="mono small">${esc(e.ip)}</span><br><span class="muted small">${esc(e.browser)}</span></td></tr>`).join('')}
      </tbody></table></div>
      ${auditLog.next ? `<p><button class="btn" data-action="audit-more"${auditLog.loading ? ' disabled' : ''}>Show older</button></p>` : ''}
    </section>
    <p class="muted small">Kept ${esc(auditLog.keepDays || 365)} days. Viewing pages isn’t logged, only changes.</p>`;
};

// ---- Backups (GET|POST /backups on the Functions API, api/functions/account-backups.mjs). Lyr Backup keeps a restore
// point of every account each night; sites have their own (DNS records and security rules) on each site's page.
const accountBackups = { list: null, error: '', loading: false, open: null, point: null, pointError: '', busy: '' };
async function loadAccountBackups() {
  accountBackups.loading = true;
  try {
    accountBackups.list = await api('/backups', {}, FUNCTIONS_API_BASE);
    accountBackups.error = '';
  } catch (error) {
    accountBackups.error = error.message;
  }
  accountBackups.loading = false;
  if (currentRoute?.view === 'backups') render();
}
async function openAccountBackup(id) {
  accountBackups.open = id;
  accountBackups.point = null;
  accountBackups.pointError = '';
  render();
  try {
    accountBackups.point = await api(`/backups/${encodeURIComponent(id)}`, {}, FUNCTIONS_API_BASE);
  } catch (error) {
    accountBackups.pointError = error.message;
  }
  render();
}
const BACKUP_KINDS = { daily: 'Nightly', monthly: 'Monthly', manual: 'Backed up by you' };
const backupWhen = (p) => new Date(p.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: p.kind === 'manual' ? 'short' : undefined });

views.backups = () => {
  const b = accountBackups;
  const head = pageHead('Backups', 'Lyrcloud backs up your account every night: key-value data, short links, uptime monitors and status pages, Edge Function settings and the files in your storage buckets. Restore any of it in one click, or download it.',
    `<button class="btn primary small" data-action="backup-now"${b.busy === 'now' ? ' disabled' : ''}>${b.busy === 'now' ? 'Backing up…' : 'Back up now'}</button>`);
  if (b.error) return `${head}<section class="panel"><p class="form-error">${esc(b.error)}</p><button class="btn" data-action="backups-refresh">Try again</button></section>`;
  if (!b.list) return `${head}<section class="panel"><p class="muted">Loading your backups…</p></section>`;
  const { points, keep, plan } = b.list;
  const keepText = `Your ${esc(planName(plan))} plan keeps ${keep.daily} nightly backups${keep.monthly ? ` and ${keep.monthly} monthly ones` : ''}, plus your last ${keep.manual} “Back up now” copies.`;
  const p = b.point;
  const detail = !b.open ? '' : b.pointError ? `<p class="form-error">${esc(b.pointError)}</p>` : !p ? '<p class="muted">Opening…</p>' : `
    <div class="backup-detail">
      <h3>${esc(BACKUP_KINDS[p.kind] || p.kind)} backup · ${esc(backupWhen(p))}</h3>
      ${!p.collections.length && !p.files.count ? '<p class="muted">Nothing in this backup: you had no key-value data, links, monitors, functions or files then.</p>' : ''}
      <ul class="plain-list">
        ${p.collections.map((c) => `<li class="row between">
          <span><b>${esc(c.label)}</b> <span class="muted">· ${c.count} item${c.count === 1 ? '' : 's'}</span>${c.note ? `<br><span class="muted small">${esc(c.note)}</span>` : ''}</span>
          ${c.restorable ? `<button class="btn small" data-action="backup-restore" data-id="${esc(p.id)}" data-collection="${esc(c.name)}"${b.busy ? ' disabled' : ''}>Restore</button>` : ''}
        </li>`).join('')}
        ${p.files.buckets.map((bk) => `<li class="row between">
          <span><b>Files in bucket “${esc(bk.name)}”</b> <span class="muted">· ${bk.count} file${bk.count === 1 ? '' : 's'}, ${formatBytes(bk.bytes)}</span></span>
          <button class="btn small" data-action="backup-restore" data-id="${esc(p.id)}" data-collection="files:${esc(bk.name)}"${b.busy ? ' disabled' : ''}>Restore</button>
        </li>`).join('')}
      </ul>
      <p class="muted small">Key-value namespaces go back exactly as they were. Links, monitors and files deleted or changed since come back; anything you added since stays.</p>
      <p><button class="btn small" data-action="backup-download" data-id="${esc(p.id)}"${b.busy ? ' disabled' : ''}>Download as JSON</button></p>
    </div>`;
  const list = points.length
    ? `<div class="table-scroll"><table class="table"><thead><tr><th>Backup</th><th>Kind</th><th></th></tr></thead><tbody>
        ${points.map((pt) => `<tr${pt.id === b.open ? ' class="is-selected"' : ''}><td>${esc(backupWhen(pt))}</td><td>${esc(BACKUP_KINDS[pt.kind] || pt.kind)}</td><td><button class="btn small" data-action="backup-open" data-id="${esc(pt.id)}">${pt.id === b.open ? 'Open' : 'View'}</button></td></tr>`).join('')}
      </tbody></table></div>`
    : '<p class="muted">Your first nightly backup is made tonight at 03:30 UTC. Press “Back up now” to make one right away.</p>';
  const siteList = (sites.list || []);
  return `${head}
    <section class="panel">
      <div class="panel-head"><h2>Your account</h2><span class="muted">${keepText}</span></div>
      ${list}
      ${detail}
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Your sites</h2><span class="muted">DNS records and security rules, every night</span></div>
      ${siteList.length
        ? `<ul class="plain-list">${siteList.map((site) => `<li><a class="link" href="#/zones/${encodeURIComponent(site.domain)}/backups">${esc(site.domain)}</a> <span class="muted">· restore points and a zone file to download</span></li>`).join('')}</ul>`
        : '<p class="muted">No sites yet. Each site you add is backed up the same way.</p>'}
    </section>
    <p class="muted small">SQL databases, queues, vector indexes and images aren’t in these backups yet. Backups are kept in a separate, versioned store; every restore is written to your audit log.</p>`;
};

views.affiliate = () => {
  location.replace(LYRSOFT_AFFILIATE_URL);
  return `${pageHead('Affiliates & partners', '')}<section class="panel"><p>Your affiliate page has moved to <a class="link" href="${LYRSOFT_AFFILIATE_URL}">Lyrsoft</a>. Same Lyr account, same links and earnings.</p></section>`;
};

async function affiliateSave(button, path, options, message, after = loadAdminAffiliates) {
  if (button) button.disabled = true;
  try {
    await api(path, { ...options, ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
    await after();
    if (message) toast(message);
  } catch (error) {
    toast(error.message);
  }
  if (button?.isConnected) button.disabled = false;
}

const affiliateClickActions = {
  'affiliate-decide': (target) => {
    const tier = target.closest('.row, tr')?.querySelector('[data-field="tier"]')?.value;
    affiliateSave(target, `/admin/affiliates/${encodeURIComponent(target.dataset.user)}`, { method: 'PUT', body: { partnerStatus: target.dataset.value, ...(tier ? { tier } : {}) } },
      { approved: 'Partner approved and emailed', rejected: 'Application declined', suspended: 'Partner tier removed' }[target.dataset.value], loadAdminAffiliates);
  },
  'affiliate-status': (target) => {
    if (target.dataset.value === 'suspended' && !confirm('Suspend this affiliate? New referrals and commissions stop and they can’t ask for payouts.')) return;
    affiliateSave(target, `/admin/affiliates/${encodeURIComponent(target.dataset.user)}`, { method: 'PUT', body: { status: target.dataset.value } },
      target.dataset.value === 'suspended' ? 'Affiliate suspended' : 'Affiliate reinstated', loadAdminAffiliates);
  },
};

const affiliateChangeActions = {
  'affiliate-filter': (target) => {
    adminAffiliates.filter = target.value;
    render();
  },
  'affiliate-admin': (target) => {
    // A tier change on an approved partner saves straight away; on an application it's used by Approve.
    const row = adminAffiliates.data?.affiliates.find((a) => a.userId === target.dataset.user);
    if (row?.partner?.status !== 'approved') return;
    affiliateSave(target, `/admin/affiliates/${encodeURIComponent(target.dataset.user)}`, { method: 'PUT', body: { tier: target.value } }, 'Tier changed', loadAdminAffiliates);
  },
};

const affiliateFormActions = {
  'affiliate-payout-decide': (form, data) => affiliateSave(form.querySelector('button'), `/admin/affiliates/${encodeURIComponent(form.dataset.user)}/payouts/${form.dataset.id}`,
    { method: 'PUT', body: { status: data.get('status'), reference: data.get('reference') } }, data.get('status') === 'paid' ? 'Marked paid and emailed' : 'Payout rejected and emailed', loadAdminAffiliates),
  'affiliate-settings': (form, data) => {
    const body = { enabled: data.get('enabled') === 'on', rates: {}, tierBonus: {} };
    for (const [key, value] of data) {
      if (key.startsWith('rate:')) body.rates[key.slice(5)] = Number(value);
      if (key.startsWith('tier:')) body.tierBonus[key.slice(5)] = Number(value);
    }
    for (const key of ['attributionDays', 'recurringMonths', 'holdDays']) body[key] = Number(data.get(key));
    body.minPayoutCents = Math.round(Number(data.get('minPayout')) * 100);
    affiliateSave(form.querySelector('.primary'), '/admin/affiliates/settings', { method: 'PUT', body }, 'Program settings saved', loadAdminAffiliates);
  },
};

// ------------------------------------------------------------------ routing

function parseRoute() {
  const [path, query = ''] = location.hash.replace(/^#/, '').split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  const params = new URLSearchParams(query);
  if (parts[0] === 'zones' && parts[1]) return { view: 'zone', zone: parts[1], tab: parts[2] || 'overview', params };
  if (parts[0] === 'workers' && parts[1]) return { view: 'worker', worker: parts[1], params };
  if (parts[0] === 'databases' && parts[1]) return { view: 'database', db: parts[1], params };
  if (parts[0] === 'queues' && parts[1]) return { view: 'queue', queue: decodeURIComponent(parts[1]), params };
  if (parts[0] === 'workflows' && parts[1]) return { view: 'workflow', workflow: parts[1], instance: parts[2] || null, params };
  if (parts[0] === 'projects' && parts[1]) return { view: 'project', projectId: parts[1], params };
  if (parts[0] === 'domains' && parts[1] === 'buy') return { view: 'domain-buy', params };
  if (parts[0] === 'domains' && parts[1] === 'lyr' && parts[2]) return { view: 'domain-lyr', lyr: parts[2].toLowerCase(), params };
  if (parts[0] === 'marketplace') return { view: 'marketplace', code: parts[1] || null, params };
  if (parts[0] === 'cloud' && parts[1] === 'clusters' && /^[a-f0-9]{8}$/.test(parts[2] || '')) return { view: 'cloud-cluster', clusterId: parts[2], params };
  if (parts[0] === 'domains' && parts[1] === 'sub' && parts[2]) return { view: 'subdomain', label: parts[2].toLowerCase(), params };
  if (parts[0] === 'domains' && parts[1]) return { view: 'domain', domain: parts[1].toLowerCase(), params };
  if (parts[0] && views[parts[0]]) return { view: parts[0], params };
  return { view: parts.length ? 'missing' : 'home', params };
}

let currentRoute;
const functionsConsole = createFunctionsConsole({
  api, base: FUNCTIONS_API_BASE, esc, pageHead, render: () => render(), toast, go: (hash) => go(hash), confirmed, formatDate, formatBytes, areaChart,
  route: () => currentRoute || parseRoute(),
});
const databasesConsole = createDatabasesConsole({
  api, base: FUNCTIONS_API_BASE, cloudApi: (...args) => cloudApi(...args), esc, pageHead, render: () => render(), toast, go: (hash) => go(hash), confirmed,
  formatDate, formatBytes, route: () => currentRoute || parseRoute(),
});
const queuesConsole = createQueuesConsole({
  api, base: FUNCTIONS_API_BASE, esc, pageHead, render: () => render(), toast, go: (hash) => go(hash), confirmed, formatDate,
  route: () => currentRoute || parseRoute(),
});
const emailConsole = createEmailConsole({
  api, base: FUNCTIONS_API_BASE, esc, pageHead, render: () => render(), toast, confirmed, formatDate,
  route: () => currentRoute || parseRoute(),
});
const vectorsConsole = createVectorsConsole({
  api, base: FUNCTIONS_API_BASE, esc, pageHead, render: () => render(), toast, confirmed, formatDate,
  route: () => currentRoute || parseRoute(),
});
const workflowsConsole = createWorkflowsConsole({
  api, base: FUNCTIONS_API_BASE, esc, pageHead, render: () => render(), toast, confirmed, formatDate, go: (hash) => go(hash),
  route: () => currentRoute || parseRoute(),
});
const browserConsole = createBrowserConsole({
  api, base: FUNCTIONS_API_BASE, esc, pageHead, render: () => render(), toast,
  route: () => currentRoute || parseRoute(),
});
const monitorsConsole = createMonitorsConsole({
  api, base: FUNCTIONS_API_BASE, esc, pageHead, render: () => render(), toast, confirmed, formatDate,
  route: () => currentRoute || parseRoute(),
});
const linksConsole = createLinksConsole({
  api, base: FUNCTIONS_API_BASE, esc, pageHead, render: () => render(), toast, confirmed, formatDate,
  route: () => currentRoute || parseRoute(),
});
const challengeConsole = createChallengeConsole({
  api, base: FUNCTIONS_API_BASE, esc, pageHead, render: () => render(), toast, confirmed, formatDate,
  route: () => currentRoute || parseRoute(),
});
const imagesConsole = createImagesConsole({
  api, base: FUNCTIONS_API_BASE, esc, pageHead, render: () => render(), toast, confirmed, formatDate,
  route: () => currentRoute || parseRoute(),
});
const realtimeConsole = createRealtimeConsole({
  api, base: FUNCTIONS_API_BASE, esc, pageHead, render: () => render(), toast, formatDate,
  route: () => currentRoute || parseRoute(),
});
function render() {
  currentRoute = parseRoute();
  const content = views[currentRoute.view](currentRoute);
  app.innerHTML = `
    ${sidebar(currentRoute)}
    <div class="dash-main">
      ${topbar(currentRoute)}
      <main class="dash-content">${profile?.announcement ? `<div class="announcement" role="status"><b>Notice</b> ${esc(profile.announcement)}</div>` : ''}${content}</main>
    </div>`;
  app.classList.remove('sidebar-open');
  bindCharts();
  if (currentRoute.view === 'settings') showProfile();
  if (currentRoute.view === 'audit' && !auditLog.entries && !auditLog.loading && !auditLog.error) loadAudit();
  if (currentRoute.view === 'backups' && !accountBackups.list && !accountBackups.loading && !accountBackups.error) loadAccountBackups();
  if (PROJECTS_ENABLED && currentRoute.view.startsWith('project')) projectsAfterRender(currentRoute);
  if (PROJECTS_ENABLED && currentRoute.view === 'workspace') workspaceAfterRender(currentRoute);
  if (isDomainView(currentRoute.view)) domainsAfterRender(currentRoute);
  sitesAfterRender(currentRoute);
  functionsConsole.afterRender(currentRoute);
  databasesConsole.afterRender(currentRoute);
  queuesConsole.afterRender(currentRoute);
  emailConsole.afterRender(currentRoute);
  vectorsConsole.afterRender(currentRoute);
  realtimeConsole.afterRender(currentRoute);
  workflowsConsole.afterRender(currentRoute);
  imagesConsole.afterRender(currentRoute);
  browserConsole.afterRender(currentRoute);
  challengeConsole.afterRender(currentRoute);
  monitorsConsole.afterRender(currentRoute);
  linksConsole.afterRender(currentRoute);
  if (isCloudView(currentRoute.view)) cloudAfterRender(currentRoute);
  if (currentRoute.view === 'marketplace') marketplaceAfterRender(currentRoute);
  if (isAdminView() && profile && isStaff(profile.role)) {
    if (!adminUsers.list && !adminUsers.loading && !adminUsers.error) loadUsers();
    if (currentRoute.params.get('tab') === 'settings' && !adminSettings.data && !adminSettings.loading) loadAdminSettings();
    if (PROJECTS_ENABLED && currentRoute.params.get('tab') === 'settings' && !adminGithubApp.data && !adminGithubApp.loading) loadAdminGithubApp();
    if (PROJECTS_ENABLED && currentRoute.params.get('tab') === 'projects' && !adminProjects.list && !adminProjects.loading) loadAdminProjects();
    if (DOMAINS_ENABLED && currentRoute.params.get('tab') === 'domains' && !adminDomains.data && !adminDomains.loading && !adminDomains.error) loadAdminDomains();
    if (CLOUD_ENABLED && currentRoute.params.get('tab') === 'cloud' && !adminCloud.data && !adminCloud.loading && !adminCloud.error) loadAdminCloud();
    if (currentRoute.params.get('tab') === 'security' && !adminAlerts.data && !adminAlerts.loading && !adminAlerts.error) loadAdminAlerts();
    if (currentRoute.params.get('tab') === 'security' && adminAlerts.data?.unread) markAlertsRead();
    if (currentRoute.params.get('tab') === 'monitoring' && !adminMonitoring.data && !adminMonitoring.loading && !adminMonitoring.error) loadAdminMonitoring();
    if (currentRoute.params.get('tab') === 'affiliates' && !adminAffiliates.data && !adminAffiliates.loading && !adminAffiliates.error) loadAdminAffiliates();
    applyAdminSearch();
  }
  document.title = `${document.querySelector('.page-head h1')?.textContent || 'Dashboard'} | Lyrcloud`;
}

// Account profile from the Lyrcloud account API (GET /me), loaded once per page load.
// Its role decides whether the admin pages show; the API re-checks it on every admin request.
let profile = null;
let profileFailed = false;
async function loadProfile() {
  try {
    const response = await authFetch('/me');
    if (response.status === 403) {
      app.innerHTML = `<section class="panel empty disabled-account"><h2>This account has been disabled</h2><p>Contact support@lyrcloud.com if you think this is a mistake.</p><button class="btn" data-action="sign-out">Sign out</button></section>`;
      return;
    }
    if (!response.ok) throw new Error(`me failed: ${response.status}`);
    profile = await response.json();
    cacheProfile(profile);
    // The account's plan lives on the server; this browser's copy follows it.
    if (profile.plan && profile.plan !== state.plan) {
      state.plan = profile.plan;
      save();
    }
  } catch {
    profileFailed = true;
  }
  render();
  startAlertBell();
  // Signed up from someone's ?ref= link: count it for them (once; src/referral.js).
  if (profile) claimReferral(authFetch).then((done) => done?.referred && toast(`Welcome! You joined through ${done.by}’s link.`));
}

function showProfile() {
  const set = (id, text) => {
    const node = document.getElementById(id);
    if (node) node.textContent = text;
  };
  if (profile) {
    set('profile-provider', PROVIDER_LABELS[profile.provider] || profile.provider || '—');
    set('profile-role', ROLE_LABELS[profile.role] || profile.role || '—');
    set('profile-created', profile.createdAt ? new Date(profile.createdAt).toLocaleDateString() : '—');
  } else if (profileFailed) {
    for (const id of ['profile-provider', 'profile-role', 'profile-created']) set(id, 'Unavailable');
  }
}

// Admin console data (GET /admin/users, GET /admin/settings) and the user-list filter.
const adminUsers = { list: null, error: '', loading: false };
const adminSettings = { data: null, error: '', loading: false };
const adminUpdates = { data: null, error: '', sending: null };
const adminFilter = { q: '', role: 'all' };
let adminEditing = null;
const isAdminView = () => currentRoute?.view === 'admin' || currentRoute?.view === 'users';

async function api(path, options = {}, base = undefined) {
  const response = await authFetch(path, {
    ...options,
    headers: options.body ? { 'content-type': 'application/json', ...options.headers } : options.headers,
  }, base);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

async function loadUsers() {
  adminUsers.loading = true;
  try {
    adminUsers.list = (await api('/admin/users')).users;
    adminUsers.error = '';
  } catch (error) {
    adminUsers.error = error.message;
  }
  adminUsers.loading = false;
  if (isAdminView()) render();
}

async function loadAdminSettings() {
  adminSettings.loading = true;
  try {
    [adminSettings.data, adminUpdates.data] = await Promise.all([api('/admin/settings'), api('/admin/updates')]);
    adminSettings.error = '';
    adminUpdates.error = '';
  } catch (error) {
    adminSettings.error = error.message;
  }
  adminSettings.loading = false;
  if (isAdminView()) render();
}

// Emails an update, calling again with its id while recipients remain (each call runs ~20 seconds).
async function sendAdminUpdate(button, body, form) {
  button.disabled = true;
  adminUpdates.sending = 'Sending…';
  if (isAdminView()) render();
  try {
    let request = body;
    for (;;) {
      const { update, remaining } = await api('/admin/updates', { method: 'POST', body: JSON.stringify(request) });
      const list = (adminUpdates.data?.updates || []).filter((item) => item.id !== update.id);
      adminUpdates.data = { ...adminUpdates.data, updates: [update, ...list] };
      if (!remaining) {
        toast(`Sent to ${update.sent} account${update.sent === 1 ? '' : 's'}${update.failed ? `, ${update.failed} failed` : ''}`);
        form?.reset();
        break;
      }
      adminUpdates.sending = `Sent ${update.sent}, ${remaining} to go…`;
      if (isAdminView()) render();
      request = { updateId: update.id };
    }
  } catch (error) {
    toast(error.message);
  }
  adminUpdates.sending = null;
  if (isAdminView()) render();
}

// Filters the rendered user cards in place, so typing doesn't re-render (and lose focus).
function applyAdminSearch() {
  const list = document.querySelector('.user-list');
  if (!list) return;
  const q = adminFilter.q.trim().toLowerCase();
  let shown = 0;
  for (const card of list.querySelectorAll('.user-card')) {
    card.hidden = Boolean(q) && !card.dataset.search.includes(q);
    if (!card.hidden) shown += 1;
  }
  const empty = document.getElementById('admin-no-match');
  if (empty) empty.hidden = shown > 0 || !list.querySelector('.user-card');
}

const findAdminUser = (id) => adminUsers.list?.find((user) => user.userId === id);
const replaceAdminUser = (user) => {
  adminUsers.list = adminUsers.list.map((item) => (item.userId === user.userId ? user : item));
};

// Runs an admin action from a button: disables it while the request is in flight.
async function adminAction(target, request, message) {
  target.disabled = true;
  try {
    const data = await request();
    if (data?.user) replaceAdminUser(data.user);
    render();
    toast(message);
  } catch (error) {
    target.disabled = false;
    toast(error.message);
  }
}

// Plans paid with Lyrpay (domains API, api/domains/plans.mjs).
const planBilling = { data: null, loading: false, error: '', period: 'month', checked: new Set() };
async function loadPlanBilling() {
  planBilling.loading = true;
  try {
    planBilling.data = await domainsApi('/domains/plan');
    planBilling.error = '';
  } catch (error) {
    planBilling.error = error.message;
  }
  planBilling.loading = false;
  render();
}
async function checkPlanOrder(orderId) {
  planBilling.checked.add(orderId);
  try {
    const result = await domainsApi(`/domains/plan/orders/${encodeURIComponent(orderId)}/check`, { method: 'POST' });
    if (result.order.status === 'paid') {
      profile = { ...profile, plan: result.plan };
      state.plan = result.plan;
      save();
      sites.list = null;
      toast(`Thanks! You’re on the ${planName(result.plan)} plan.`);
    } else if (result.order.status === 'open') toast('Payment not finished yet. If you paid, it shows up here in a minute.');
    else toast('That payment didn’t go through. You can try again.');
  } catch (error) {
    toast(error.message);
  }
  history.replaceState(null, '', '#/plans');
  planBilling.data = null;
  loadPlanBilling();
}

async function setAccountPlan(plan) {
  try {
    profile = { ...profile, ...(await api('/me', { method: 'PUT', body: JSON.stringify({ plan }) })) };
  } catch (error) {
    toast(`Couldn’t change plan: ${error.message}`);
    render();
    return;
  }
  state.plan = plan;
  save();
  sites.list = null; // the site limit depends on the plan
  render();
  toast(`You’re now on the ${planName(plan)} plan`);
}

const go = (hash) => {
  if (location.hash === hash) render();
  else location.hash = hash;
};

window.addEventListener('hashchange', render);

// ------------------------------------------------------------------ actions

const clickActions = {
  'backups-refresh': () => {
    accountBackups.list = null;
    accountBackups.error = '';
    render();
  },
  'backup-open': (target) => openAccountBackup(target.dataset.id),
  'backup-now': async () => {
    accountBackups.busy = 'now';
    render();
    try {
      const { point } = await api('/backups', { method: 'POST' }, FUNCTIONS_API_BASE);
      toast(`Backed up: ${point.items} item${point.items === 1 ? '' : 's'} and ${point.files} file${point.files === 1 ? '' : 's'}.`);
      accountBackups.busy = '';
      await loadAccountBackups();
      openAccountBackup(point.id);
    } catch (error) {
      toast(error.message);
    }
    accountBackups.busy = '';
    render();
  },
  'backup-download': async (target) => {
    accountBackups.busy = 'download';
    render();
    try {
      const data = await api(`/backups/${encodeURIComponent(target.dataset.id)}?download=1`, {}, FUNCTIONS_API_BASE);
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const a = Object.assign(document.createElement('a'), { href: url, download: `lyrcloud-backup-${target.dataset.id}.json` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      toast(error.message);
    }
    accountBackups.busy = '';
    render();
  },
  'backup-restore': async (target) => {
    const { id, collection } = target.dataset;
    const label = collection.startsWith('kv:') ? `the key-value namespace “${collection.slice(3)}”` : collection.startsWith('files:') ? `the files in “${collection.slice(6)}”` : collection === 'links' ? 'your short links' : 'your uptime monitors and status pages';
    if (!confirmed(target, `Restore ${label} from this backup?`)) return;
    accountBackups.busy = 'restore';
    render();
    try {
      const r = await api(`/backups/${encodeURIComponent(id)}/restore`, { method: 'POST', body: JSON.stringify({ collection }) }, FUNCTIONS_API_BASE);
      toast(`Restored ${r.restored}${r.removed ? `, removed ${r.removed} added since` : ''}${r.skipped?.length ? `. Skipped ${r.skipped.length}: ${r.skipped[0]}` : ''}${r.more ? `. ${r.more} more files: press Restore again.` : ''}`);
    } catch (error) {
      toast(error.message);
    }
    accountBackups.busy = '';
    render();
  },
  'toggle-sidebar': () => app.classList.toggle('sidebar-open'),
  copy: (target) => {
    navigator.clipboard?.writeText(target.dataset.value).then(() => toast('Copied to clipboard'), () => toast('Copy failed'));
  },
  'sites-retry': () => {
    sites.error = '';
    sites.list = null;
    render();
  },
  'purge-all': async (target) => {
    if (!confirmed(target, 'Purge every cached file for this site?')) return;
    target.disabled = true;
    try {
      await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/purge`, { method: 'POST', body: '{}' });
      toast('Purging everything. It reaches every edge location within a few minutes.');
    } catch (error) {
      toast(error.message);
    }
    target.disabled = false;
  },
  'site-attack-alerts': async (target) => {
    target.disabled = true;
    try {
      const { alerts } = await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/security`, { method: 'PUT', body: JSON.stringify({ alerts: target.dataset.value === 'on' }) });
      sites.eventsAlerts = alerts;
      if (sites.detail) sites.detail = { ...sites.detail, securityAlerts: alerts };
      toast(alerts ? 'Attack emails are on for this site.' : 'Attack emails are off for this site.');
      render();
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'audit-refresh': () => { auditLog.entries = null; auditLog.error = ''; render(); },
  'audit-more': () => loadAudit(true),
  'site-backup-download': () => {
    const p = sites.backupPoint;
    if (!p) return;
    const url = URL.createObjectURL(new Blob([p.zoneFile], { type: 'text/plain' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: `${currentRoute.zone}-${p.point.id}.zone` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  'site-backup-restore': async (target) => {
    const name = currentRoute.zone;
    const id = target.dataset.id;
    const rules = document.getElementById('restore-rules')?.checked === true;
    if (!confirmed(target, `Put ${name}’s DNS records${rules ? ' and security rules' : ''} back as they were on ${id}? Changes made since are undone.`)) return;
    target.disabled = true;
    try {
      const { restored } = await domainsApi(`/domains/sites/${encodeURIComponent(name)}/backups/${encodeURIComponent(id)}/restore`, { method: 'POST', body: JSON.stringify({ dns: true, rules }) });
      toast(`Restored ${restored.dns} DNS change${restored.dns === 1 ? '' : 's'}${restored.rules ? ' and the security rules' : ''}`);
      sites.backupPointFor = null;
      sites.detailFor = null;
      render();
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'site-dmarc-policy': async (target) => {
    const policy = target.value && target.type === 'radio' ? target.value : target.dataset.value || 'none';
    if (policy === 'reject' && !confirm('Reject mail that fails DMARC? Real mail from a service that isn’t set up yet would be refused.')) return render();
    target.disabled = true;
    try {
      await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/dmarc`, { method: 'PUT', body: JSON.stringify({ policy }) });
      toast(`DMARC record saved: ${POLICY_TEXT[policy][0]}. Reports come to Lyrcloud.`);
      sites.dmarcFor = '';
      render();
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'site-attack-mode': async (target) => {
    const on = target.dataset.value === 'on';
    target.disabled = true;
    try {
      sites.detail = { ...sites.detail, ...(await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/protect`, { method: 'PUT', body: JSON.stringify({ attack: on ? 'on' : 'off' }) })).site };
      toast(on ? 'Under Attack mode is on. Every edge location has it within a minute.' : 'Under Attack mode is off.');
      render();
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'site-block-ip': async (target) => {
    const ip = target.dataset.value;
    target.disabled = true;
    try {
      const block = [...new Set([...(sites.detail?.protect?.ips?.block || []), ip])];
      sites.detail = { ...sites.detail, ...(await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/protect`, { method: 'PUT', body: JSON.stringify({ ips: { allow: [], block } }) })).site };
      toast(`${ip} is blocked. It reaches every edge location within a minute.`);
      render();
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'site-dnssec': async (target) => {
    target.disabled = true;
    try {
      sites.detail = { ...sites.detail, ...(await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/dnssec`, { method: 'PUT', body: JSON.stringify({ enabled: target.dataset.value === 'on' }) })).site };
      toast(target.dataset.value === 'on' ? 'Signing the zone. This takes a few minutes.' : 'Turning DNSSEC off safely. This takes about a day.');
      render();
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'site-email-off': async (target) => {
    target.disabled = true;
    try {
      sites.mail = await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/email`, { method: 'PUT', body: JSON.stringify({ enabled: false }) });
      toast('Forwarding is off. The previous mail servers are back.');
      render();
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'site-email-resend': async (target) => {
    target.disabled = true;
    try {
      await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/email/destinations`, { method: 'POST', body: JSON.stringify({ address: target.dataset.value }) });
      toast('Sent again. Check the spam folder too.');
    } catch (error) {
      toast(error.message);
    }
    target.disabled = false;
  },
  'site-email-remove': async (target) => {
    target.disabled = true;
    try {
      const result = await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/email/destinations?address=${encodeURIComponent(target.dataset.value)}`, { method: 'DELETE' });
      sites.mail = { ...sites.mail, ...result };
      render();
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'site-cdn-off': async (target) => {
    if (!confirmed(target, 'Turn off the CDN? Traffic goes straight to your server again.')) return;
    target.disabled = true;
    try {
      sites.detail = { ...sites.detail, ...(await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/cdn`, { method: 'PUT', body: JSON.stringify({ mode: 'off' }) })).site };
      toast('Turning the CDN off');
      loadSite(currentRoute.zone);
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'delete-zone': async (target) => {
    const name = currentRoute.zone;
    if (!confirmed(target, `Remove ${name} from Lyrcloud? Its DNS zone and records are deleted. Change its nameservers away from Lyrcloud first.`)) return;
    target.disabled = true;
    try {
      await domainsApi(`/domains/sites/${encodeURIComponent(name)}`, { method: 'DELETE' });
      sites.list = sites.list?.filter((site) => site.domain !== name) || null;
      sites.detail = null;
      toast(`${name} removed`);
      go('#/');
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'new-worker': () => {
    const name = prompt('Function name (lowercase letters, numbers, dashes)', `function-${state.workers.length + 1}`);
    if (!name) return;
    const slug = name.toLowerCase().trim().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!slug) return toast('Enter a valid name');
    if (state.workers.some((worker) => worker.name === slug)) return toast('A function with that name already exists');
    const worker = { id: uid(), name: slug, code: sampleWorkerCode, routes: [], createdAt: new Date().toISOString(), deployedAt: null };
    state.workers.push(worker);
    save();
    go(`#/workers/${worker.id}`);
  },
  'deploy-worker': (target) => {
    const worker = findWorker(target.dataset.id);
    worker.code = document.getElementById('worker-code').value;
    worker.deployedAt = new Date().toISOString();
    save();
    render();
    toast(`${worker.name} saved (preview — not deployed to the network yet)`);
  },
  'delete-worker': (target) => {
    const worker = findWorker(target.dataset.id);
    if (!confirmed(target, `Delete ${worker.name}?`)) return;
    state.workers = state.workers.filter((item) => item.id !== worker.id);
    save();
    go('#/workers');
  },
  'remove-route': (target) => {
    const worker = findWorker(target.dataset.id);
    worker.routes.splice(Number(target.dataset.index), 1);
    save();
    render();
  },
  'plan-period': (target) => {
    planBilling.period = target.dataset.period;
    render();
  },
  'plan-pay': async (target) => {
    target.disabled = true;
    try {
      const { url } = await domainsApi('/domains/plan/checkout', { method: 'POST', body: JSON.stringify({ plan: target.dataset.plan, period: planBilling.period }) });
      location.href = url;
    } catch (error) {
      toast(error.message);
      target.disabled = false;
    }
  },
  'plan-check': (target) => checkPlanOrder(target.dataset.order),
  'set-account-plan': (target) => {
    target.disabled = true;
    setAccountPlan(target.dataset.plan);
  },
  'alerts-severity': (target) => {
    adminAlerts.severity = target.dataset.severity;
    render();
  },
  'admin-refresh': () => {
    adminAlerts.data = null;
    adminAlerts.error = '';
    if (currentRoute.params.get('tab') === 'monitoring') loadAdminMonitoring(true);
    adminCloud.data = null;
    adminCloud.error = '';
    adminDomains.data = null;
    adminDomains.error = '';
    adminUsers.list = null;
    adminUsers.error = '';
    adminSettings.data = null;
    adminSettings.error = '';
    render();
  },
  'admin-edit': (target) => {
    adminEditing = adminEditing === target.dataset.id ? null : target.dataset.id;
    render();
  },
  'admin-role': (target) => {
    const user = findAdminUser(target.dataset.id);
    const role = target.dataset.role;
    if (!confirmed(target, role === 'admin' ? `Give ${userLabel(user)} admin access?` : `Remove admin access from ${userLabel(user)}?`)) return;
    adminAction(target, () => api(`/admin/users/${encodeURIComponent(user.userId)}`, { method: 'PUT', body: JSON.stringify({ role }) }),
      role === 'admin' ? `${userLabel(user)} is now an admin` : `${userLabel(user)} is no longer an admin`);
  },
  'admin-disable': (target) => {
    const user = findAdminUser(target.dataset.id);
    const disabled = target.dataset.disabled === 'true';
    if (disabled && !confirmed(target, `Disable ${userLabel(user)}? They’ll be signed out and can’t sign in until you enable them.`)) return;
    adminAction(target, () => api(`/admin/users/${encodeURIComponent(user.userId)}`, { method: 'PUT', body: JSON.stringify({ disabled }) }),
      disabled ? `${userLabel(user)} is disabled` : `${userLabel(user)} is enabled again`);
  },
  'admin-sign-out': (target) => {
    const user = findAdminUser(target.dataset.id);
    if (!confirmed(target, `Sign ${userLabel(user)} out on every device?`)) return;
    adminAction(target, () => api(`/admin/users/${encodeURIComponent(user.userId)}/sign-out`, { method: 'POST' }),
      `${userLabel(user)} will be asked to sign in again`);
  },
  'admin-delete': (target) => {
    const user = findAdminUser(target.dataset.id);
    if (!confirmed(target, `Delete ${userLabel(user)}? This removes the account for good.`)) return;
    adminAction(target, async () => {
      await api(`/admin/users/${encodeURIComponent(user.userId)}`, { method: 'DELETE' });
      adminUsers.list = adminUsers.list.filter((item) => item.userId !== user.userId);
    }, `${userLabel(user)} was deleted`);
  },
  'account-menu': (target) => setAccountMenu(target.getAttribute('aria-expanded') !== 'true'),
  'avatar-provider': () => saveProfile({ avatar: null }, 'Using your sign-in photo'),
  'avatar-initials': () => saveProfile({ avatar: 'initials' }, 'Photo removed'),
  'jira-disconnect': async () => {
    await projectsApi('/projects/jira', { method: 'DELETE' }).catch((error) => toast(error.message));
    projects.jira = null;
    render();
  },
  'github-connect': (target) => connectGithubAccount(target),
  'workspace-start': () => workspaceCommand('/projects/workspace/start', 'Starting your workspace…'),
  'workspace-credit': async (target) => {
    target.disabled = true;
    try {
      const { payUrl } = await cloudApi('/cloud/credit', { method: 'POST', body: JSON.stringify({ cents: Number(target.dataset.cents), back: 'workspace' }) });
      location.href = payUrl;
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'workspace-stop': (target) => {
    if (!confirmed(target, 'Stop your workspace? Your files are saved first.')) return;
    workspaceCommand('/projects/workspace/stop', 'Saving your files and stopping');
  },
  'workspace-open': (target) => openWorkspace({ type: target.dataset.type }, target),
  'workspace-refresh': () => {
    workspace.error = '';
    loadWorkspace();
  },
  'github-disconnect': async (target) => {
    if (!confirmed(target, 'Disconnect GitHub? Linked projects stop deploying on push until you reconnect.')) return;
    try {
      await projectsApi('/projects/github', { method: 'DELETE' });
      projects.data = null;
      projects.repos = null;
      loadProjects();
      toast('GitHub disconnected');
    } catch (error) {
      toast(error.message);
    }
  },
  'projects-retry': () => {
    projects.error = '';
    loadProjects();
  },
  'project-redeploy': async (target) => {
    target.disabled = true;
    try {
      const { deployment } = await projectsApi(`/projects/${projects.detail.project.projectId}/deployments`, { method: 'POST' });
      projects.detail.deployments.unshift(deployment);
      toast('Deploying the latest commit');
    } catch (error) {
      toast(error.message);
    }
    render();
  },
  'project-log': (target) => openLog(target.dataset.id),
  'project-promote': async (target) => {
    if (!confirmed(target, 'Make this deployment live? Visitors see it at once.')) return;
    target.disabled = true;
    try {
      await projectsApi(`/projects/${projects.detail.project.projectId}/deployments/${target.dataset.id}/promote`, { method: 'POST' });
      toast('Deployment is live');
      loadProject(projects.detail.project.projectId);
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'project-delete': async (target) => {
    const { project } = projects.detail;
    if (!confirmed(target, `Delete ${project.name}? The site goes offline and the name is freed.`)) return;
    target.disabled = true;
    try {
      await projectsApi(`/projects/${project.projectId}`, { method: 'DELETE' });
      projects.data = null;
      projects.detail = null;
      toast(`${project.name} deleted`);
      go('#/projects');
    } catch (error) {
      target.disabled = false;
      toast(error.message);
    }
  },
  'admin-project-toggle': async (target) => {
    const item = adminProjects.list.find((entry) => entry.projectId === target.dataset.id);
    if (!item.disabled && !confirmed(target, `Disable ${item.name}? Its site goes offline immediately.`)) return;
    target.disabled = true;
    try {
      const { project } = await projectsApi(`/admin/projects/${item.projectId}`, { method: 'PUT', body: JSON.stringify({ disabled: !item.disabled }) });
      Object.assign(item, project);
      toast(`${item.name} ${project.disabled ? 'disabled' : 'enabled'}`);
    } catch (error) {
      toast(error.message);
    }
    render();
  },
  'phone-edit': () => {
    phoneStep = 'edit';
    render();
  },
  'phone-cancel': () => {
    phoneStep = null;
    render();
  },
  'phone-remove': (target) => {
    if (!confirmed(target, 'Remove your mobile number from your account?')) return;
    phoneStep = null;
    phoneRequest('/me/phone', { method: 'DELETE' }, 'Mobile number removed');
  },
  'sign-out': (target) => {
    target.disabled = true;
    target.textContent = 'Signing out…';
    endSession();
  },
  reset: (target) => {
    if (!confirmed(target, 'Delete the preview functions stored in this browser?')) return;
    state.workers = [];
    save();
    go('#/');
  },
};

const changeActions = {
  'alerts-email': async (target) => {
    target.disabled = true;
    try {
      const { email } = await api('/admin/alerts/email', { method: 'PUT', body: JSON.stringify({ email: target.value }) });
      if (adminAlerts.data) adminAlerts.data.email = email;
      toast(email === 'off' ? 'Lyr Watch won’t email. Alerts stay in the console.' : 'Saved. Lyr Watch emails follow the new setting.');
    } catch (error) {
      toast(error.message);
    }
    target.disabled = false;
    render();
  },
  'shield-toggle': async (target) => {
    const domain = target.closest('[data-domain]')?.dataset.domain;
    if (!domain) return;
    const firewall = target.checked ? 'on' : 'off';
    target.disabled = true;
    try {
      const { site } = await domainsApi(`/domains/sites/${encodeURIComponent(domain)}/protect`, { method: 'PUT', body: JSON.stringify({ firewall }) });
      sites.list = sites.list.map((item) => (item.domain === domain ? { ...item, ...site } : item));
      if (sites.detail?.domain === domain) sites.detail = { ...sites.detail, ...site };
      toast(`Lyr Shield ${firewall === 'on' ? 'on' : 'off'} for ${domain}. It reaches every edge location within a minute.`);
      render();
    } catch (error) {
      target.checked = !target.checked;
      target.disabled = false;
      toast(error.message);
    }
  },
  'import-kind': (target) => {
    const form = target.closest('form');
    form.dataset.kind = target.value;
    suggestImportNames(form);
  },
  'import-mode': (target) => {
    target.closest('form').dataset.mode = target.value;
  },
  'workspace-dest': (target) => {
    target.closest('form').dataset.dest = target.value;
  },
  'email-updates': (target) => saveProfile({ emailUpdates: target.checked }, target.checked ? 'You’ll get product updates' : 'Product update emails turned off'),
  'avatar-file': async (target) => {
    const [file] = target.files;
    target.value = '';
    if (!file) return;
    try {
      await saveProfile({ avatar: await imageFileToAvatar(file) }, 'Profile photo updated');
    } catch (error) {
      toast(error.message);
    }
  },
  'pick-zone': (target) => go(target.value ? `#/zones/${encodeURIComponent(target.value)}/overview` : '#/'),
  'account-plan': (target) => setAccountPlan(target.value),
  'admin-role-filter': (target) => {
    adminFilter.role = target.value;
    render();
  },
};

const showFormError = (form, message) => {
  const node = form.querySelector('.form-error') || form.parentElement.querySelector('.form-error');
  node.textContent = message;
  node.hidden = false;
};

const formActions = {
  'project-import': (form, data) => importProject(form, data),
  'jira-connect': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      ({ jira: projects.jira } = await projectsApi('/projects/jira', { method: 'PUT', body: JSON.stringify(Object.fromEntries(data)) }));
      toast('Jira connected');
      render();
    } catch (error) {
      toast(error.message);
      button.disabled = false;
    }
  },
  'workspace-clone': (form, data) => {
    const body = Object.fromEntries(['url', 'branch', 'folder', 'token'].map((field) => [field, String(data.get(field) || '').trim()]).filter(([, value]) => value));
    openWorkspace({ type: 'clone', ...body }, form.querySelector('[type="submit"]')).then((ok) => ok && form.reset());
  },
  'workspace-push': (form, data) => {
    const value = (field) => String(data.get(field) || '').trim();
    const body = { type: 'push', folder: value('folder'), ...(value('branch') ? { branch: value('branch') } : {}) };
    if (value('dest') === 'github') {
      body.github = { name: value('repoName') || value('folder'), private: data.get('private') === 'on' };
    } else {
      if (!value('url')) return showFormError(form, 'Enter the repository URL to push to.');
      Object.assign(body, { url: value('url') }, value('token') ? { token: value('token') } : {}, value('username') ? { username: value('username') } : {});
    }
    openWorkspace(body, form.querySelector('[type="submit"]'));
  },
  'project-settings': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    const settings = Object.fromEntries(['branch', 'rootDir', 'installCommand', 'buildCommand', 'outputDir'].map((field) => [field, String(data.get(field) || '').trim()]));
    try {
      const { project } = await projectsApi(`/projects/${projects.detail.project.projectId}`, { method: 'PUT', body: JSON.stringify({ settings }) });
      projects.detail.project = project;
      toast('Settings saved. Redeploy to use them.');
    } catch (error) {
      toast(error.message);
    }
    button.disabled = false;
    render();
  },
  'github-app': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const { action, manifest } = await projectsApi('/admin/github-app/manifest', { method: 'POST', body: JSON.stringify({ name: String(data.get('name')) }) });
      // GitHub's manifest flow needs a real form POST from the browser.
      const post = document.createElement('form');
      post.method = 'post';
      post.action = action;
      const field = document.createElement('input');
      field.type = 'hidden';
      field.name = 'manifest';
      field.value = manifest;
      post.append(field);
      document.body.append(post);
      post.submit();
    } catch (error) {
      button.disabled = false;
      toast(error.message);
    }
  },
  'phone-send': async (form, data) => {
    if (await phoneRequest('/me/phone', { method: 'POST', body: JSON.stringify({ phone: String(data.get('phone')) }) }, 'Code sent')) {
      phoneStep = 'code';
      render();
      app.querySelector('[data-form="phone-verify"] input')?.focus();
    }
  },
  'phone-verify': async (form, data) => {
    if (await phoneRequest('/me/phone/verify', { method: 'POST', body: JSON.stringify({ code: String(data.get('code')).trim() }) }, 'Mobile number verified')) {
      phoneStep = null;
      render();
    }
  },
  'admin-update': (form, data) => {
    const button = form.querySelector('[type="submit"]');
    const subject = String(data.get('subject')).trim();
    const message = String(data.get('message')).trim();
    if (!subject || !message) return toast('Add a subject and a message.');
    if (!confirmed(button, `Email “${subject}” to ${adminUpdates.data?.recipients ?? 'every'} subscribed account(s)? This can’t be undone.`)) return;
    sendAdminUpdate(button, { subject, message }, form);
  },
  'profile-name': (form, data) => {
    const name = String(data.get('name') || '').trim();
    if (!name) return toast('Enter a name.');
    if (name === profile?.name) return toast('That’s already your name.');
    saveProfile({ name }, 'Name saved');
  },
  'admin-edit-user': async (form, data) => {
    const user = findAdminUser(form.dataset.id);
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const { user: saved } = await api(`/admin/users/${encodeURIComponent(user.userId)}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: String(data.get('name')),
          ...(String(data.get('plan')) !== user.plan || data.get('planMonths') ? { plan: String(data.get('plan')) } : {}),
          ...(data.get('planMonths') ? { planMonths: Number(data.get('planMonths')) } : {}),
        }),
      });
      replaceAdminUser(saved);
      adminEditing = null;
      render();
      toast(`Saved ${userLabel(saved)}`);
    } catch (error) {
      button.disabled = false;
      toast(error.message);
    }
  },
  'admin-settings': async (form, data) => {
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      adminSettings.data = await api('/admin/settings', { method: 'PUT', body: JSON.stringify({ announcement: String(data.get('announcement')) }) });
      profile = { ...profile, announcement: adminSettings.data.announcement };
      render();
      toast(adminSettings.data.announcement ? 'Announcement published' : 'Announcement removed');
    } catch (error) {
      button.disabled = false;
      toast(error.message);
    }
  },
  'add-domain': async (form, data) => {
    const domain = String(data.get('domain')).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
    if (!DOMAIN_RE.test(domain)) return showFormError(form, 'Enter a valid domain like example.com.');
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    button.textContent = 'Copying DNS records…';
    try {
      const { site } = await domainsApi('/domains/sites', { method: 'POST', body: JSON.stringify({ domain }) });
      sites.list = [...(sites.list || []).filter((item) => item.domain !== site.domain), site];
      toast(`${site.domain} added`);
      go(`#/zones/${encodeURIComponent(site.domain)}/overview`);
    } catch (error) {
      button.disabled = false;
      button.textContent = 'Add site';
      showFormError(form, error.message);
    }
  },
  'site-cdn': async (form, data) => {
    const mode = String(data.get('mode') || 'proxy');
    const body = mode === 'function' ? { mode, fn: String(data.get('fn') || '').trim() } : { mode, origin: String(data.get('origin') || '').trim() };
    if (mode === 'app') sessionStorage.removeItem('lyr.appOrigin');
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      sites.detail = { ...sites.detail, ...(await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/cdn`, { method: 'PUT', body: JSON.stringify(body) })).site };
      toast(sites.detail.cdn?.status === 'live' ? 'Origin saved' : 'Turning on the CDN');
      loadSite(currentRoute.zone);
    } catch (error) {
      button.disabled = false;
      showFormError(form, error.message);
    }
  },
  'site-routing': async (form, data) => {
    const routes = String(data.get('routes') || '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
      const [path, origin] = line.split(/\s+/);
      return { path, origin };
    });
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      sites.detail = { ...sites.detail, ...(await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/routing`, { method: 'PUT', body: JSON.stringify({ routes, spa: data.get('spa') === 'on' }) })).site };
      toast('Routing saved. It reaches every edge location within a minute.');
      render();
    } catch (error) {
      button.disabled = false;
      showFormError(form, error.message);
    }
  },
  'site-protect': async (form, data) => {
    const lines = (text) => String(text || '').split(/[\n,]+/).map((v) => v.trim()).filter(Boolean);
    const ips = lines(data.get('ips'));
    const redirects = String(data.get('redirects') || '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
      const [from, to, status] = line.split(/\s+/);
      return { from, to, status: status ? Number(status) : 301 };
    });
    const body = {
      firewall: data.get('firewall') ? 'on' : 'off',
      bots: data.get('bots') ? 'block' : 'off',
      headers: Boolean(data.get('headers')),
      ips: data.get('ipMode') === 'allow' ? { allow: ips, block: [] } : { block: ips, allow: [] },
      countries: { mode: data.get('countryMode'), list: lines(data.get('countries')) },
      canonical: data.get('canonical'),
      redirects,
    };
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      sites.detail = { ...sites.detail, ...(await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/protect`, { method: 'PUT', body: JSON.stringify(body) })).site };
      toast('Rules saved. They reach every edge location within a minute.');
      render();
    } catch (error) {
      button.disabled = false;
      showFormError(form, error.message);
    }
  },
  'site-email': async (form, data) => {
    const routes = String(data.get('routes') || '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
      const [local, to] = line.split(/\s+/);
      return { local: String(local || '').replace(/@.*$/, ''), to };
    });
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      sites.mail = await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/email`, { method: 'PUT', body: JSON.stringify({ enabled: true, routes, replaceMx: Boolean(data.get('replaceMx')) }) });
      toast(sites.mail.email.status === 'on' ? 'Forwarding is on' : 'Setting up forwarding. It’s ready in a few minutes.');
      render();
    } catch (error) {
      button.disabled = false;
      showFormError(form, error.message);
    }
  },
  'site-email-destination': async (form, data) => {
    try {
      sites.mail = { ...sites.mail, ...(await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/email/destinations`, { method: 'POST', body: JSON.stringify({ address: data.get('address') }) })) };
      toast('Sent a confirmation link. Click it, then come back.');
      render();
    } catch (error) {
      toast(error.message);
    }
  },
  'purge-urls': async (form, data) => {
    const paths = String(data.get('paths') || '').split(/[\s,]+/).map((p) => p.trim()).filter(Boolean)
      .map((p) => { try { return p.startsWith('http') ? new URL(p).pathname : p; } catch { return p; } })
      .map((p) => (p.startsWith('/') ? p : `/${p}`));
    if (!paths.length) return toast('Enter one or more paths, like /styles.css');
    try {
      await domainsApi(`/domains/sites/${encodeURIComponent(currentRoute.zone)}/purge`, { method: 'POST', body: JSON.stringify({ paths }) });
      toast(`Purging ${paths.length} path${paths.length === 1 ? '' : 's'}`);
      form.reset();
    } catch (error) {
      toast(error.message);
    }
  },
  'add-route': (form, data) => {
    const worker = findWorker(form.dataset.id);
    const pattern = String(data.get('pattern'));
    if (!worker.routes.includes(pattern)) worker.routes.push(pattern);
    save();
    render();
  },
  'preview-worker': (form, data) => runPreview(String(data.get('method')), String(data.get('path'))),
};

Object.assign(clickActions, domainClickActions);
Object.assign(changeActions, domainChangeActions);
Object.assign(formActions, domainFormActions);
Object.assign(clickActions, cloudClickActions);
Object.assign(changeActions, cloudChangeActions);
Object.assign(formActions, cloudFormActions);
Object.assign(clickActions, affiliateClickActions);
Object.assign(clickActions, vpnClickActions);
Object.assign(clickActions, functionsConsole.clickActions);
Object.assign(formActions, functionsConsole.formActions);
Object.assign(clickActions, databasesConsole.clickActions);
Object.assign(formActions, databasesConsole.formActions);
Object.assign(clickActions, queuesConsole.clickActions);
Object.assign(formActions, queuesConsole.formActions);
Object.assign(clickActions, emailConsole.clickActions);
Object.assign(formActions, emailConsole.formActions);
Object.assign(clickActions, vectorsConsole.clickActions);
Object.assign(formActions, vectorsConsole.formActions);
Object.assign(clickActions, realtimeConsole.clickActions);
Object.assign(formActions, realtimeConsole.formActions);
Object.assign(clickActions, workflowsConsole.clickActions);
Object.assign(formActions, workflowsConsole.formActions);
Object.assign(clickActions, imagesConsole.clickActions);
Object.assign(formActions, imagesConsole.formActions);
Object.assign(clickActions, browserConsole.clickActions);
Object.assign(formActions, browserConsole.formActions);
Object.assign(clickActions, challengeConsole.clickActions);
Object.assign(formActions, challengeConsole.formActions);
Object.assign(clickActions, monitorsConsole.clickActions);
Object.assign(formActions, monitorsConsole.formActions);
Object.assign(clickActions, linksConsole.clickActions);
Object.assign(formActions, linksConsole.formActions);
Object.assign(changeActions, affiliateChangeActions);
Object.assign(formActions, affiliateFormActions);
changeActions['site-dmarc-policy'] = clickActions['site-dmarc-policy']; // the policy radios

app.addEventListener('click', (event) => {
  // Any click outside the account menu closes it.
  if (!event.target.closest('.account-menu')) setAccountMenu(false);
  const target = event.target.closest('[data-action]');
  if (!target || target.matches('select, input')) return;
  clickActions[target.dataset.action]?.(target);
});

app.addEventListener('change', (event) => {
  const target = event.target.closest('[data-action]');
  if (target) changeActions[target.dataset.action]?.(target);
});

// Sidebar groups (<details>) remember whether they're open. toggle doesn't bubble, so listen while capturing.
app.addEventListener('toggle', (event) => {
  const id = event.target.dataset?.navGroup;
  if (id) rememberNavGroup(id, event.target.open);
}, true);

app.addEventListener('input', (event) => {
  if (event.target.dataset?.action === 'cloud-estimate') return updateClusterEstimate();
  if (event.target.dataset?.input) return linksConsole.inputActions[event.target.dataset.input]?.(event.target);
  const { id } = event.target;
  if (id === 'import-name' || id === 'import-copy-name') event.target.dataset.touched = '1';
  if (id === 'import-url' || id === 'import-repo') suggestImportNames(event.target.closest('form'));
  if (id !== 'admin-search') return;
  adminFilter.q = event.target.value;
  applyAdminSearch();
});

app.addEventListener('submit', (event) => {
  const form = event.target.closest('[data-form]');
  if (!form) return;
  event.preventDefault();
  // The pressed button's name and value are included (the domain checkout's Pay with Lyrpay)
  formActions[form.dataset.form]?.(form, new FormData(form, event.submitter?.name ? event.submitter : undefined));
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || document.getElementById('account-panel')?.hidden !== false) return;
  setAccountMenu(false);
  app.querySelector('.account-button')?.focus();
});

// Tab inserts two spaces in the code editor instead of moving focus.
app.addEventListener('keydown', (event) => {
  if (event.key !== 'Tab' || !event.target.matches('.code-editor') || event.shiftKey) return;
  event.preventDefault();
  const editor = event.target;
  editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
});

// ------------------------------------------------------------------ function preview

// Runs the user's module in a dedicated Web Worker so it can't touch the dashboard page,
// and kills it if it doesn't respond in time.
function runPreview(method, path) {
  const output = document.getElementById('preview-output');
  const code = document.getElementById('worker-code').value;
  const userUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  const runner = `
    self.onmessage = async ({ data }) => {
      try {
        const mod = await import(data.userUrl);
        const handler = mod.default && mod.default.fetch;
        if (typeof handler !== 'function') throw new Error('Module must export default { fetch(request) }');
        const request = new Request(data.url, { method: data.method });
        const response = await handler.call(mod.default, request, {}, { waitUntil() {} });
        if (!(response instanceof Response)) throw new Error('fetch() must return a Response');
        self.postMessage({ ok: true, status: response.status, headers: [...response.headers], body: await response.text() });
      } catch (error) {
        self.postMessage({ ok: false, error: String(error && error.stack || error) });
      }
    };`;
  const runnerUrl = URL.createObjectURL(new Blob([runner], { type: 'text/javascript' }));
  const worker = new Worker(runnerUrl, { type: 'module' });
  const cleanup = () => {
    worker.terminate();
    URL.revokeObjectURL(userUrl);
    URL.revokeObjectURL(runnerUrl);
  };
  const timer = setTimeout(() => {
    cleanup();
    output.textContent = 'Error: function did not respond within 3 seconds.';
  }, 3000);
  const started = performance.now();
  output.textContent = 'Running…';
  worker.onmessage = ({ data }) => {
    clearTimeout(timer);
    cleanup();
    const elapsed = `${(performance.now() - started).toFixed(0)} ms`;
    output.textContent = data.ok
      ? `HTTP ${data.status} · ${elapsed}\n${data.headers.map(([key, value]) => `${key}: ${value}`).join('\n')}\n\n${data.body}`
      : `Error (${elapsed}):\n${data.error}`;
  };
  worker.onerror = (event) => {
    clearTimeout(timer);
    cleanup();
    output.textContent = `Error: ${event.message || 'failed to load module'}`;
  };
  const host = state.workers.find((item) => item.id === currentRoute.worker)?.name || 'preview';
  worker.postMessage({ userUrl, method, url: `https://${host}.lyrcloud.dev${path.startsWith('/') ? path : `/${path}`}` });
}

render();
loadProfile();
