// The free email security check (/tools/email-check/): asks the domains API (api/domains/emailcheck.mjs) and
// shows the grade, every check and its fix. ?domain=example.com runs straight away, so results can be shared.
import { DOMAINS_API_BASE } from './auth.js';

const form = document.getElementById('email-check');
const input = document.getElementById('email-check-domain');
const out = document.getElementById('email-check-result');
const STATES = { pass: ['Pass', '#2e7d32'], warn: ['Needs work', '#e65100'], fail: ['Fail', '#c62828'], info: ['Optional', '#546e7a'] };
const GRADES = { A: '#2e7d32', B: '#558b2f', C: '#f9a825', D: '#e65100', F: '#c62828' };

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
};

function render(result) {
  const grade = el('div', { className: 'email-check-grade', textContent: result.grade });
  grade.style.setProperty('--grade', GRADES[result.grade]);
  const failing = result.checks.filter((c) => c.status === 'fail' || c.status === 'warn').length;
  const head = el('div', { className: 'email-check-head' }, grade, el('div', {},
    el('h2', { textContent: result.domain, style: 'margin:0' }),
    el('p', { className: 'muted', style: 'margin:4px 0 0', textContent: failing ? `${failing} thing${failing === 1 ? '' : 's'} to fix.` : 'Well protected.' })));
  const list = el('ul', { className: 'email-check-list' }, ...result.checks.map((check) => {
    const [label, colour] = STATES[check.status];
    const item = el('li', {},
      el('span', { className: 'state', textContent: label }), ' ', el('b', { textContent: check.label }),
      el('p', { textContent: check.detail }),
      check.record ? el('code', { textContent: check.record }) : null,
      check.fix ? el('p', { className: 'fix', textContent: `Fix: ${check.fix}` }) : null);
    item.style.setProperty('--state', colour);
    item.querySelector('.state').style.setProperty('--state', colour);
    return item;
  }));
  const cta = el('p', { style: 'margin-top:16px' }, el('a', { className: 'button primary', href: '/dash/#/add-site', textContent: 'Get DMARC reports for this domain' }),
    ' ', el('span', { className: 'muted', textContent: 'Free on Lyrcloud DNS.' }));
  out.replaceChildren(head, list, cta);
}

async function run(domain) {
  out.replaceChildren(el('p', { className: 'muted', textContent: `Checking ${domain}…` }));
  try {
    const response = await fetch(`${DOMAINS_API_BASE}/public/email-check?domain=${encodeURIComponent(domain)}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'The check failed. Try again.');
    render(data);
    history.replaceState(null, '', `?domain=${encodeURIComponent(data.domain)}`);
  } catch (error) {
    out.replaceChildren(el('p', { className: 'form-error', textContent: error.message }));
  }
}

form?.addEventListener('submit', (event) => {
  event.preventDefault();
  const domain = input.value.trim();
  if (domain) run(domain);
});

const shared = new URLSearchParams(location.search).get('domain');
if (shared && input) {
  input.value = shared;
  run(shared);
}
