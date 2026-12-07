import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { logo } from '../src/logo.js';
import { productHref, products } from './products.mjs';

// Browsers cache favicons in their own long-lived store keyed by URL, so a redesigned icon at
// the same /favicon.svg can keep showing the old one for weeks. A content hash in the query
// string gives every icon change a fresh URL.
const iconFiles = ['favicon.ico', 'favicon.svg', 'apple-touch-icon.png', 'site.webmanifest'];
const iconVersion = createHash('sha256')
  .update(iconFiles.map((file) => readFileSync(new URL(`../public/${file}`, import.meta.url))).join(''))
  .digest('hex')
  .slice(0, 8);

export const escape = (value) =>
  String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

const navLink = (href, label, active) =>
  `<a href="${href}"${active === href ? ' aria-current="page"' : ''}>${label}</a>`;

function header(active) {
  const productLinks = products
    .map(
      (product) => `
          <a class="mega-item" href="${productHref(product)}">
            <span class="mega-icon" aria-hidden="true">${product.icon}</span>
            <span><b>${product.name}</b><small>${escape(product.tagline)}</small></span>
          </a>`,
    )
    .join('');

  return `
    <header class="site-header">
      <a class="brand" href="/" aria-label="Lyrcloud home">
        ${logo('header')}
      </a>
      <nav aria-label="Main navigation">
        <div class="nav-dropdown">
          <a href="/products/"${active.startsWith('/products/') || active.startsWith('/domains/') ? ' aria-current="page"' : ''}>Products <span aria-hidden="true">▾</span></a>
          <div class="mega-menu">
            <div class="mega-grid">${productLinks}
            </div>
            <a class="mega-footer" href="/products/">View all products →</a>
          </div>
        </div>
        ${navLink('/solutions/', 'Solutions', active)}
        ${navLink('/developers/', 'Developers', active)}
        ${navLink('/network/', 'Network', active)}
        ${navLink('/pricing/', 'Pricing', active)}
        <div class="nav-dropdown">
          <a href="https://lyrsoft.com/">Lyr platforms <span aria-hidden="true">▾</span></a>
          <div class="mega-menu platforms-menu">
            <div class="mega-grid">
              <a class="mega-item" href="/"><span class="mega-icon" aria-hidden="true">☁</span><span><b>Lyrcloud</b><small>Domains, DNS, CDN, security and edge</small></span></a>
              <a class="mega-item" href="https://lyrsoft.com/"><span class="mega-icon" aria-hidden="true">⌘</span><span><b>Lyrsoft</b><small>Software development and SaaS for your team</small></span></a>
              <a class="mega-item" href="https://lyrpay.com/"><span class="mega-icon" aria-hidden="true">◈</span><span><b>Lyrpay</b><small>Your wallet: pay for domains and plans</small></span></a>
              <a class="mega-item" href="https://lyrsoft.com/chat/"><span class="mega-icon" aria-hidden="true">💬</span><span><b>Lyr Chat</b><small>Messages, voice and video calls</small></span></a>
            </div>
            <p class="mega-footer">One Lyr account signs in everywhere.</p>
          </div>
        </div>
      </nav>
      <div class="header-actions">
        <a class="link-button" href="/login/" id="login-link">Log in</a>
        <a class="button ghost" href="/contact/">Contact sales</a>
        <a class="button primary" href="/sign-up/">Start building</a>
      </div>
      <button class="theme-toggle" type="button" aria-label="Switch to dark theme" title="Switch theme"><span class="theme-sun" aria-hidden="true">☀</span><span class="theme-moon" aria-hidden="true">☾</span></button>
      <button class="menu-button" type="button" aria-label="Open menu" aria-expanded="false">☰</button>
    </header>`;
}

const FOOTER_PRODUCTS_SHOWN = 7;

function footer() {
  const links = (list) => list.map(([href, label]) => `<li><a href="${href}">${label}</a></li>`).join('');
  const column = (title, list) => `
          <div class="footer-col">
            <h4>${title}</h4>
            <ul>${links(list)}</ul>
          </div>`;
  const productLinks = products.map((product) => [productHref(product), product.name]);
  const shown = productLinks.slice(0, FOOTER_PRODUCTS_SHOWN);
  const more = productLinks.slice(FOOTER_PRODUCTS_SHOWN);

  return `
    <footer class="footer">
      <div class="footer-top">
        <div class="footer-brand">
          <a class="brand" href="/" aria-label="Lyrcloud home">${logo('footer')}</a>
          <p>Domains, DNS, CDN, security and an edge app platform on one global cloud.</p>
          <form class="news-form" id="news-form" novalidate>
            <label class="visually-hidden" for="news-email">Email for Lyrcloud product news</label>
            <input id="news-email" name="email" type="email" required placeholder="you@example.com" autocomplete="email" />
            <input name="website" class="hp" tabindex="-1" autocomplete="off" aria-hidden="true" />
            <button class="button primary" type="submit">Get news</button>
          </form>
          <p class="form-note" id="news-status" role="status"></p>
        </div>
        <nav class="footer-columns" aria-label="Footer">
          <div class="footer-col">
            <h4>Products</h4>
            <ul>${links(shown)}</ul>
            ${more.length ? `<details class="footer-more">
              <summary><span class="footer-more-open">See more</span><span class="footer-more-close">See less</span> <span class="footer-more-count">(${more.length})</span></summary>
              <ul>${links(more)}</ul>
            </details>
            <a class="footer-all" href="/products/">All products →</a>` : ''}
          </div>
          ${column('Developers', [
            ['/developers/', 'Developer hub'],
            ['/developers/#quickstart', 'Quickstart'],
            ['/developers/#cli', 'CLI reference'],
            ['/tools/email-check/', 'Email security check'],
            ['/dash/', 'Dashboard'],
          ])}
          ${column('Lyr platforms', [
            ['https://lyrsoft.com/', 'Lyrsoft'],
            ['https://lyrsoft.com/#plans', 'Lyrsoft plans'],
            ['https://lyrpay.com/', 'Lyrpay wallet'],
            ['https://lyrsoft.com/chat/', 'Lyr Chat'],
          ])}
          ${column('Company', [
            ['/about/', 'About'],
            ['/network/', 'Network'],
            ['/pricing/', 'Pricing'],
            ['/partners/', 'Affiliates & partners'],
            ['/contact/', 'Contact sales'],
          ])}
        </nav>
      </div>
      <div class="footer-bottom">
        <p>© ${new Date().getFullYear()} Lyrcloud. One Lyr account for Lyrcloud, Lyrsoft and Lyrpay.</p>
        <div class="footer-bottom-links">
          <a href="/pricing/">Pricing</a>
          <a href="/developers/">Docs</a>
          <a href="/contact/">Contact</a>
        </div>
      </div>
    </footer>`;
}

export function renderPage({ route, title, description, body, bodyClass = '', chrome = true, styles = [], scripts = [] }) {
  const fullTitle = route === '/' ? title : `${title} | Lyrcloud`;
  const styleTags = ['/src/styles.css', ...styles].map((href) => `<link rel="stylesheet" href="${href}" />`).join('\n    ');
  const scriptTags = (chrome ? ['/src/main.js', ...scripts] : scripts)
    .map((src) => `<script type="module" src="${src}"></script>`)
    .join('\n    ');

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="description" content="${escape(description)}" />
    <title>${escape(fullTitle)}</title>
    <link rel="icon" href="/favicon.ico?v=${iconVersion}" sizes="32x32" />
    <link rel="icon" href="/favicon.svg?v=${iconVersion}" type="image/svg+xml" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${iconVersion}" />
    <link rel="manifest" href="/site.webmanifest?v=${iconVersion}" />
    <meta name="theme-color" content="#0ea5e9" />
    <script>try{if(localStorage.getItem('lyr-theme')==='dark')document.documentElement.dataset.theme='dark'}catch(e){}</script>
    ${styleTags}
  </head>
  <body${bodyClass ? ` class="${bodyClass}"` : ''}>${chrome ? header(route) : ''}
    ${body}${chrome ? footer() : ''}
    ${scriptTags}
  </body>
</html>
`;
}
