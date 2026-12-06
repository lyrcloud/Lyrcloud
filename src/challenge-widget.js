// Lyrcloud Challenge widget: https://www.lyrcloud.com/challenge.js (built by scripts/build.mjs as a classic
// script). Proves a visitor is a browser doing real work, without puzzles to click:
//
//   <script src="https://www.lyrcloud.com/challenge.js" async defer> (closed with the usual end tag)
//   <form method="post">
//     ...
//     <div class="lyr-challenge" data-sitekey="lc_…"></div>
//   </form>
//
// The form then posts lyr-challenge-response; the server checks it once with POST <endpoint>/v1/verify
// { secret, response } or env.CHALLENGE.verify(response). Options as data-* attributes or LyrChallenge.render():
//   start: auto (when visible, default) | focus (when the form is first used) | click
//   theme: auto | light | dark   size: normal | compact | invisible
//   callback, expired-callback, error-callback: names of global functions (or functions in render())
//   endpoint: another challenge endpoint (for testing)
// JavaScript API: LyrChallenge.render(el, options) -> id, .execute(id) -> Promise<token>, .getResponse(id),
// .reset(id), .remove(id). Load with ?render=explicit to skip rendering .lyr-challenge elements by itself.

const DEFAULT_ENDPOINT = '__CHALLENGE_URL__';
const FIELD = 'lyr-challenge-response';

// The solver, run in a Web Worker: SHA-256 (just the first 64 bits are needed) until enough leading zero bits.
// The puzzle text is the same for every try, so its whole 64-byte blocks are hashed once (the midstate) and each
// try only hashes the last block with its digits. No memory is allocated per try.
function solver() {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const W = new Uint32Array(64);
  const H = new Uint32Array(8);
  // Mixes one 64-byte block (at `offset` in `view`) into the state `st`.
  function compress(st, view, offset) {
    for (let i = 0; i < 16; i++) W[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = W[i - 15], b = W[i - 2];
      W[i] = (W[i - 16] + (((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)) + W[i - 7] + (((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10))) | 0;
    }
    let a = st[0], b = st[1], c = st[2], d = st[3], e = st[4], f = st[5], g = st[6], h = st[7];
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
      const t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    st[0] += a; st[1] += b; st[2] += c; st[3] += d; st[4] += e; st[5] += f; st[6] += g; st[7] += h;
  }
  // Tries answers from `start`, `count` at a time; returns the answer or -1.
  function search(challenge, bits, start, count) {
    const prefix = new TextEncoder().encode(`${challenge}:`);
    const whole = Math.floor(prefix.length / 64) * 64;
    const mid = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const head = new Uint8Array(whole);
    head.set(prefix.subarray(0, whole));
    const headView = new DataView(head.buffer);
    for (let o = 0; o < whole; o += 64) compress(mid, headView, o);
    const rest = prefix.length - whole;
    const tail = new Uint8Array(128);
    const tailView = new DataView(tail.buffer);
    tail.set(prefix.subarray(whole));
    for (let n = start; n < start + count; n++) {
      const digits = String(n);
      const used = rest + digits.length;
      for (let i = 0; i < digits.length; i++) tail[rest + i] = digits.charCodeAt(i);
      const blocks = used + 9 > 64 ? 2 : 1;
      tail.fill(0, used, blocks * 64);
      tail[used] = 0x80;
      tailView.setUint32(blocks * 64 - 4, (prefix.length + digits.length) * 8);
      H.set(mid);
      compress(H, tailView, 0);
      if (blocks === 2) compress(H, tailView, 64);
      const first = H[0], second = H[1];
      const zeros = first === 0 ? 32 + Math.clz32(second) : Math.clz32(first);
      if (zeros >= bits) return n;
    }
    return -1;
  }
  return search;
}

const workerSource = `const search = (${solver.toString()})();
onmessage = (e) => { const { challenge, bits } = e.data; for (let start = 0; start < 2e9; start += 50000) {
  const n = search(challenge, bits, start, 50000); if (n >= 0) { postMessage({ answer: n }); return; } postMessage({ progress: start + 50000 }); } };`;
let workerUrl = null;
let mainSearch = null;

// Solves on a worker when the page allows one, else on the page in slices so it stays responsive.
function solve(challenge, bits, onProgress) {
  return new Promise((resolve, reject) => {
    try {
      workerUrl ??= URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
      const worker = new Worker(workerUrl);
      worker.onmessage = (e) => {
        if (e.data.answer !== undefined) {
          worker.terminate();
          resolve(e.data.answer);
        } else onProgress(e.data.progress);
      };
      worker.onerror = (e) => {
        e.preventDefault?.();
        worker.terminate();
        solveHere(challenge, bits, onProgress).then(resolve, reject);
      };
      worker.postMessage({ challenge, bits });
    } catch {
      solveHere(challenge, bits, onProgress).then(resolve, reject);
    }
  });
}
async function solveHere(challenge, bits, onProgress) {
  mainSearch ??= solver();
  for (let start = 0; start < 2e9; start += 20000) {
    const n = mainSearch(challenge, bits, start, 20000);
    if (n >= 0) return n;
    onProgress(start + 20000);
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error('No answer');
}

const STYLE = `
.lyrc{--lyrc-bg:#fff;--lyrc-fg:#1d2433;--lyrc-muted:#667085;--lyrc-line:#d0d5dd;--lyrc-brand:#5b5bd6;--lyrc-ok:#12b76a;
  display:inline-flex;align-items:center;gap:12px;box-sizing:border-box;width:300px;max-width:100%;min-height:64px;padding:10px 14px;
  background:var(--lyrc-bg);color:var(--lyrc-fg);border:1px solid var(--lyrc-line);border-radius:10px;font:14px/1.35 system-ui,-apple-system,"Segoe UI",sans-serif;text-align:left}
.lyrc[data-theme=dark]{--lyrc-bg:#161b26;--lyrc-fg:#f5f5f6;--lyrc-muted:#94969c;--lyrc-line:#333741;--lyrc-brand:#8b8bf5}
@media (prefers-color-scheme:dark){.lyrc[data-theme=auto]{--lyrc-bg:#161b26;--lyrc-fg:#f5f5f6;--lyrc-muted:#94969c;--lyrc-line:#333741;--lyrc-brand:#8b8bf5}}
.lyrc[data-size=compact]{width:170px;min-height:56px;flex-wrap:wrap;gap:6px 10px;padding:8px 10px}
.lyrc-box{flex:none;width:26px;height:26px;border:2px solid var(--lyrc-line);border-radius:6px;display:grid;place-items:center;cursor:pointer;background:transparent;padding:0;color:inherit}
.lyrc-box:focus-visible{outline:2px solid var(--lyrc-brand);outline-offset:2px}
.lyrc[data-state=working] .lyrc-box{border-color:var(--lyrc-brand);border-right-color:transparent;border-radius:50%;animation:lyrc-spin .8s linear infinite;cursor:default}
.lyrc[data-state=done] .lyrc-box{border-color:var(--lyrc-ok);background:var(--lyrc-ok);cursor:default}
.lyrc[data-state=done] .lyrc-box::after{content:"";width:6px;height:11px;border:solid #fff;border-width:0 2.5px 2.5px 0;transform:translateY(-1px) rotate(45deg)}
.lyrc[data-state=error] .lyrc-box{border-color:#f04438}
.lyrc-text{flex:1;min-width:0}
.lyrc-sub{display:block;color:var(--lyrc-muted);font-size:12px}
.lyrc-brand{flex:none;color:var(--lyrc-muted);font-size:11px;text-decoration:none;text-align:right;line-height:1.2}
.lyrc-brand b{display:block;color:var(--lyrc-brand);font-size:12px}
@keyframes lyrc-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.lyrc[data-state=working] .lyrc-box{animation-duration:3s}}`;

const widgets = new Map();
let nextId = 1;
const callbackOf = (value) => (typeof value === 'function' ? value : typeof value === 'string' && typeof window[value] === 'function' ? window[value] : null);

class Widget {
  constructor(host, options) {
    this.host = host;
    this.o = {
      sitekey: options.sitekey || host.dataset.sitekey,
      start: options.start || host.dataset.start || 'auto',
      theme: options.theme || host.dataset.theme || 'auto',
      size: options.size || host.dataset.size || 'normal',
      endpoint: String(options.endpoint || host.dataset.endpoint || DEFAULT_ENDPOINT).replace(/\/$/, ''),
      callback: callbackOf(options.callback || host.dataset.callback),
      expired: callbackOf(options['expired-callback'] || options.expiredCallback || host.dataset.expiredCallback),
      error: callbackOf(options['error-callback'] || options.errorCallback || host.dataset.errorCallback),
    };
    this.token = '';
    this.pending = null;
    this.build();
    if (!/^lc_[A-Za-z0-9_-]{20}$/.test(this.o.sitekey || '')) return this.fail('This form’s check isn’t set up (no site key).');
    if (this.o.start === 'auto') this.whenVisible(() => this.execute().catch(() => {}));
    if (this.o.start === 'focus') host.closest('form')?.addEventListener('focusin', () => this.execute().catch(() => {}), { once: true });
  }

  build() {
    if (!document.getElementById('lyrc-style')) {
      const style = document.createElement('style');
      style.id = 'lyrc-style';
      style.textContent = STYLE;
      document.head.appendChild(style);
    }
    this.input = document.createElement('input');
    this.input.type = 'hidden';
    this.input.name = FIELD;
    if (this.o.size === 'invisible') {
      this.host.appendChild(this.input);
      return;
    }
    const root = document.createElement('div');
    root.className = 'lyrc';
    root.dataset.theme = this.o.theme;
    root.dataset.size = this.o.size;
    root.dataset.state = 'idle';
    root.innerHTML = '<button type="button" class="lyrc-box" role="checkbox" aria-checked="false"></button><span class="lyrc-text" aria-live="polite"></span><a class="lyrc-brand" href="https://www.lyrcloud.com/products/challenge/" target="_blank" rel="noopener"><b>Lyrcloud</b>Privacy-first check</a>';
    this.root = root;
    this.box = root.querySelector('.lyrc-box');
    this.text = root.querySelector('.lyrc-text');
    this.box.addEventListener('click', () => this.execute().catch(() => {}));
    root.appendChild(this.input);
    this.host.appendChild(root);
    this.show('idle', 'I’m human', 'Click to verify');
  }

  show(state, title, sub = '') {
    if (!this.root) return;
    this.root.dataset.state = state;
    this.box.setAttribute('aria-checked', state === 'done' ? 'true' : 'false');
    this.box.setAttribute('aria-label', title);
    this.box.disabled = state === 'working' || state === 'done';
    this.text.innerHTML = '';
    this.text.append(title);
    if (sub) {
      const s = document.createElement('span');
      s.className = 'lyrc-sub';
      s.textContent = sub;
      this.text.append(s);
    }
  }

  whenVisible(run) {
    if (!('IntersectionObserver' in window) || this.o.size === 'invisible') return run();
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect();
        run();
      }
    });
    io.observe(this.host);
  }

  fail(message) {
    this.show('error', 'Couldn’t verify', `${message} Click to try again.`);
    if (this.box) this.box.disabled = false;
    this.o.error?.(message);
  }

  execute() {
    if (this.token) return Promise.resolve(this.token);
    if (this.pending) return this.pending;
    this.pending = (async () => {
      this.show('working', 'Verifying you’re human…', 'This takes a moment.');
      try {
        const automated = navigator.webdriver ? '&wd=1' : '';
        const res = await fetch(`${this.o.endpoint}/v1/new?sitekey=${encodeURIComponent(this.o.sitekey)}${automated}`, { credentials: 'omit' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error === 'hostname-not-allowed' ? `This site (${data.host || 'unknown'}) isn’t allowed to use this key.` : 'The check couldn’t start.');
        const started = Date.now();
        const answer = await solve(data.challenge, data.bits, () => {});
        this.token = `${data.challenge}~${answer}`;
        this.input.value = this.token;
        this.show('done', 'Verified', `in ${((Date.now() - started) / 1000).toFixed(1)} s`);
        // Puzzles last 10 minutes: start over before then.
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.expire(), Math.max(10_000, data.expires * 1000 - Date.now() - 30_000));
        this.o.callback?.(this.token);
        return this.token;
      } catch (err) {
        this.fail(err.message || 'Something went wrong.');
        throw err;
      } finally {
        this.pending = null;
      }
    })();
    return this.pending;
  }

  expire() {
    this.reset();
    this.o.expired?.();
    if (this.o.start === 'auto') this.execute().catch(() => {});
  }

  reset() {
    clearTimeout(this.timer);
    this.token = '';
    this.input.value = '';
    this.show('idle', 'I’m human', 'Click to verify');
  }

  remove() {
    clearTimeout(this.timer);
    this.root?.remove();
    this.input.remove();
  }
}

const find = (ref) => {
  if (ref === undefined) return widgets.values().next().value;
  if (typeof ref === 'number' || typeof ref === 'string') return widgets.get(Number(ref)) || [...widgets.values()].find((w) => w.host.matches?.(ref));
  return [...widgets.values()].find((w) => w.host === ref || w.host.contains(ref));
};

const LyrChallenge = {
  render(el, options = {}) {
    const host = typeof el === 'string' ? document.querySelector(el) : el;
    if (!host) throw new Error('LyrChallenge.render: no such element');
    if (host.dataset.lyrcId) return Number(host.dataset.lyrcId);
    const id = nextId++;
    host.dataset.lyrcId = String(id);
    widgets.set(id, new Widget(host, options));
    return id;
  },
  execute: (ref) => find(ref)?.execute() ?? Promise.reject(new Error('No Lyrcloud Challenge on this page')),
  getResponse: (ref) => find(ref)?.token || '',
  reset: (ref) => find(ref)?.reset(),
  remove(ref) {
    const w = find(ref);
    if (!w) return;
    w.remove();
    delete w.host.dataset.lyrcId;
    for (const [id, v] of widgets) if (v === w) widgets.delete(id);
  },
};
globalThis.LyrChallenge = LyrChallenge;

const scriptSrc = document.currentScript?.src || '';
const params = new URLSearchParams(scriptSrc.split('?')[1] || '');
function boot() {
  if (params.get('render') !== 'explicit') document.querySelectorAll('.lyr-challenge').forEach((el) => LyrChallenge.render(el));
  const onload = params.get('onload');
  if (onload && typeof window[onload] === 'function') window[onload]();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
