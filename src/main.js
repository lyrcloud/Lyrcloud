import { isLoggedIn, logout } from './auth.js';
import { avatarHtml, cachedProfile } from './avatar.js';
import { getSession } from './session.js';
import './lyrbot.js';
import './referral.js';
import { wireNewsletter } from './lyr-forms.js';

wireNewsletter();

const menuButton = document.querySelector('.menu-button');
const header = document.querySelector('.site-header');

menuButton?.addEventListener('click', () => {
  const isOpen = header.classList.toggle('nav-open');
  menuButton.setAttribute('aria-expanded', String(isOpen));
  menuButton.textContent = isOpen ? '×' : '☰';
});

// Reveal sections and cards as they scroll into view (skipped for reduced-motion visitors).
const revealTargets = document.querySelectorAll(
  'main > section:not(.hero) .section-heading, .metric, .feature-card, .price-card, .workflow > *, .final-cta',
);
if (revealTargets.length && 'IntersectionObserver' in window && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('is-visible');
        observer.unobserve(entry.target);
      }
    },
    { rootMargin: '0px 0px -8% 0px' },
  );
  for (const target of revealTargets) {
    // Stagger siblings in the same grid so cards cascade in.
    const index = [...target.parentElement.children].indexOf(target);
    target.style.setProperty('--reveal-delay', `${Math.min(index, 5) * 70}ms`);
    target.dataset.reveal = '';
    observer.observe(target);
  }
  document.documentElement.classList.add('reveal-ready');
}

const loginLink = document.getElementById('login-link');
if (loginLink && isLoggedIn()) {
  const session = getSession();
  // The dashboard caches the account's chosen name and photo; fall back to the sign-in claims.
  const person = { ...session, ...(cachedProfile() || {}) };
  if (!cachedProfile()) person.avatar = session.picture;
  const menu = document.createElement('div');
  menu.className = 'user-menu';
  menu.innerHTML = `
    <button class="user-menu-button" type="button" aria-haspopup="true" aria-expanded="false" aria-controls="user-menu-panel">
      ${avatarHtml(person, 'user-avatar')}<span class="user-menu-label">Account</span><span class="user-menu-caret" aria-hidden="true">▾</span>
    </button>
    <div class="user-menu-panel" id="user-menu-panel" hidden>
      <div class="user-menu-who"><b></b><small></small></div>
      <a href="/dash/">Dashboard</a>
      <a href="/dash/#/settings">Profile and photo</a>
      <button class="user-menu-signout" type="button">Sign out</button>
    </div>`;
  menu.querySelector('.user-menu-who b').textContent = person.name || 'Signed in';
  menu.querySelector('.user-menu-who small').textContent = person.email || '';
  const button = menu.querySelector('.user-menu-button');
  const panel = menu.querySelector('.user-menu-panel');
  const setOpen = (open) => {
    panel.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
  };
  button.addEventListener('click', () => setOpen(panel.hidden));
  document.addEventListener('click', (event) => {
    if (!menu.contains(event.target)) setOpen(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !panel.hidden) {
      setOpen(false);
      button.focus();
    }
  });
  const signOut = menu.querySelector('.user-menu-signout');
  signOut.addEventListener('click', () => {
    signOut.disabled = true;
    signOut.textContent = 'Signing out…';
    logout();
  });
  loginLink.replaceWith(menu);
}

// ------------------------------------------------------------------ interactions on every page

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const finePointer = matchMedia('(hover: hover) and (pointer: fine)').matches;

// Theme toggle: light by default; dark is remembered in this browser.
const themeToggle = document.querySelector('.theme-toggle');
const syncThemeLabel = () => {
  const dark = document.documentElement.dataset.theme === 'dark';
  themeToggle?.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
};
syncThemeLabel();
themeToggle?.addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme !== 'dark';
  if (dark) document.documentElement.dataset.theme = 'dark';
  else delete document.documentElement.dataset.theme;
  try {
    if (dark) localStorage.setItem('lyr-theme', 'dark');
    else localStorage.removeItem('lyr-theme');
  } catch {}
  syncThemeLabel();
});

// Clipboard with a fallback for browsers that block the async API.
let toastTimer;
function toast(message) {
  let el = document.querySelector('.toast');
  if (!el) {
    el = Object.assign(document.createElement('div'), { className: 'toast', role: 'status' });
    document.body.append(el);
  }
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1600);
}

async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = Object.assign(document.createElement('textarea'), { value: text });
    area.style.cssText = 'position:fixed;opacity:0';
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  toast('Copied to clipboard');
  if (!button) return;
  const label = button.querySelector('.copy-label') || button;
  const before = button.dataset.label || label.textContent;
  button.dataset.label = before;
  label.textContent = 'Copied';
  button.classList.add('copied');
  clearTimeout(button.copyTimer);
  button.copyTimer = setTimeout(() => {
    label.textContent = before;
    button.classList.remove('copied');
  }, 1600);
}

// Copy what a reader would type: no "$ " prompts, no ✓ result lines or the URLs printed after them.
const commandsOnly = (text) =>
  text
    .split('\n')
    .filter((line) => !/^\s*[✓✗→]/.test(line) && !/^\s+https?:\/\//.test(line))
    .map((line) => line.replace(/^\$\s/, ''))
    .join('\n')
    .trim();

for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', () => copyText(button.dataset.copy, button));
}
// Clicking the install command itself copies it too.
for (const code of document.querySelectorAll('.install-pill code')) {
  const button = code.parentElement.querySelector('[data-copy]');
  code.addEventListener('click', () => copyText(button?.dataset.copy || commandsOnly(code.textContent), button));
}

for (const pre of document.querySelectorAll('pre.snippet, .product-hero pre')) {
  if (pre.parentElement.classList.contains('code-block')) continue;
  const style = getComputedStyle(pre);
  const wrap = document.createElement('div');
  wrap.className = 'code-block';
  wrap.style.marginTop = style.marginTop;
  wrap.style.marginBottom = style.marginBottom;
  pre.replaceWith(wrap);
  wrap.append(pre);
  const button = Object.assign(document.createElement('button'), {
    type: 'button',
    className: 'code-copy',
    textContent: 'Copy',
  });
  button.setAttribute('aria-label', 'Copy this code');
  button.addEventListener('click', () => copyText(commandsOnly(pre.innerText), button));
  wrap.append(button);
}

for (const code of document.querySelectorAll('.pg-foot code')) {
  const button = Object.assign(document.createElement('button'), {
    type: 'button',
    className: 'copy-button',
    textContent: 'Copy',
  });
  button.setAttribute('aria-label', 'Copy the deploy command');
  button.addEventListener('click', () => copyText(code.textContent.trim(), button));
  code.after(button);
}

// Ripple where a button is pressed.
if (!reducedMotion) {
  document.addEventListener('pointerdown', (event) => {
    const button = event.target.closest('.button');
    if (!button) return;
    const box = button.getBoundingClientRect();
    const dot = document.createElement('span');
    dot.className = 'ripple';
    dot.style.left = `${event.clientX - box.left}px`;
    dot.style.top = `${event.clientY - box.top}px`;
    button.append(dot);
    dot.addEventListener('animationend', () => dot.remove());
  });
}

// Scroll progress bar and a header shadow once the page has scrolled.
const progress = document.createElement('div');
progress.className = 'scroll-progress';
progress.setAttribute('aria-hidden', 'true');
document.body.append(progress);
let ticking = false;
const onScroll = () => {
  ticking = false;
  const max = document.documentElement.scrollHeight - innerHeight;
  progress.style.setProperty('--progress', max > 0 ? String(Math.min(1, scrollY / max)) : '0');
  header?.classList.toggle('scrolled', scrollY > 8);
};
addEventListener('scroll', () => {
  if (!ticking) {
    ticking = true;
    requestAnimationFrame(onScroll);
  }
}, { passive: true });
onScroll();

// Spotlight that follows the pointer on cards.
if (finePointer && !reducedMotion) {
  for (const card of document.querySelectorAll('.feature-card, .price-card')) {
    card.addEventListener('pointermove', (event) => {
      const box = card.getBoundingClientRect();
      card.style.setProperty('--spot-x', `${event.clientX - box.left}px`);
      card.style.setProperty('--spot-y', `${event.clientY - box.top}px`);
    });
  }
}

// In the open mobile menu, Products and Lyr platforms open their list instead of leaving the page.
header?.addEventListener('click', (event) => {
  const toggle = event.target.closest('.nav-dropdown > a');
  if (!toggle || !header.classList.contains('nav-open')) return;
  event.preventDefault();
  event.stopPropagation();
  const dropdown = toggle.parentElement;
  const open = !dropdown.classList.contains('open');
  for (const other of header.querySelectorAll('.nav-dropdown.open')) other.classList.remove('open');
  dropdown.classList.toggle('open', open);
  toggle.setAttribute('aria-expanded', String(open));
}, true);

// Close the mobile menu after picking a link, and on Escape.
header?.addEventListener('click', (event) => {
  if (header.classList.contains('nav-open') && event.target.closest('nav a[href]') && !event.target.closest('.nav-dropdown > a')) {
    header.classList.remove('nav-open');
    menuButton?.setAttribute('aria-expanded', 'false');
    if (menuButton) menuButton.textContent = '☰';
  }
});
menuButton?.addEventListener('click', () => {
  if (!header.classList.contains('nav-open')) for (const open of header.querySelectorAll('.nav-dropdown.open')) open.classList.remove('open');
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && header?.classList.contains('nav-open')) menuButton?.click();
});
