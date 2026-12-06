// Lyrcloud Images in the dashboard: #/images. Upload (straight to storage with a one-time form), a grid of
// thumbnails, and for the chosen image its sizes, a size builder with a live preview, private/public and
// delete. Talks to the functions API's /images routes (api/functions/image-service.mjs).

export function createImagesConsole(deps) {
  const { api, base, esc, pageHead, render, toast, confirmed, formatDate, route } = deps;
  const m = { data: null, error: '', loading: false, selected: null, uploading: false, builder: { w: '400', h: '300', fit: 'cover', f: '' }, signed: {} };
  const call = (path, options = {}) => api(path, options, base);
  const enc = encodeURIComponent;
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
  const bytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

  const meter = (label, used, total, text) => {
    const pct = total ? Math.min(100, (used / total) * 100) : 0;
    return `<div class="stat db-meter"><span>${label}</span><strong>${text}</strong>
      <div class="db-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(0)}" aria-label="${esc(label)}"><i style="width:${pct.toFixed(1)}%" class="${pct >= 100 ? 'over' : pct >= 80 ? 'warn' : ''}"></i></div></div>`;
  };

  async function load() {
    m.loading = true;
    try {
      m.data = await call('/images');
      m.error = '';
    } catch (error) {
      m.error = error.message;
    }
    m.loading = false;
    if (route().view === 'images') render();
  }

  // Private images show through short signed links, made when they're first shown.
  async function sign(id, variant) {
    const k = `${id}/${variant}`;
    if (m.signed[k]) return;
    m.signed[k] = 'pending';
    try {
      m.signed[k] = (await call(`/images/${enc(id)}/signed-url`, { method: 'POST', body: JSON.stringify({ variant, expiresIn: 3600 }) })).url;
    } catch {
      m.signed[k] = 'error';
    }
    if (route().view === 'images') render();
  }
  const srcOf = (img, variant) => {
    if (img.status !== 'ready') return '';
    if (!img.private) return `${img.base}${variant}`;
    const url = m.signed[`${img.id}/${variant}`];
    return url && url !== 'pending' && url !== 'error' ? url : '';
  };
  const variantText = () => {
    const b = m.builder;
    return ['w', 'h', 'fit', 'f'].filter((k) => b[k]).map((k) => `${k}=${b[k]}`).join(',') || 'public';
  };

  const example = `// lyrcloud.json: "images": "IMAGES"
export default {
  async fetch(request, env) {
    const image = await env.IMAGES.upload(await request.arrayBuffer());
    return Response.json({
      thumbnail: image.urls.thumbnail,
      hero: image.base + 'w=1600,h=900,fit=cover',   // AVIF or WebP when the browser takes them
    });
  },
};`;

  function uploadForm() {
    return `<form data-form="img-upload" class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end" autocomplete="off">
      <label class="field" style="flex:1;min-width:220px">Image (up to 20 MB)<input type="file" name="file" accept="image/*" required${m.uploading ? ' disabled' : ''} /></label>
      <label class="field">Id (optional)<input name="id" pattern="[A-Za-z0-9_\\-]{1,64}" placeholder="hero-bike" /></label>
      <label class="field">Alt text<input name="alt" maxlength="300" placeholder="A red bike" /></label>
      <label class="check"><input type="checkbox" name="private" /> Private</label>
      <button class="btn primary" type="submit"${m.uploading ? ' disabled' : ''}>${m.uploading ? 'Uploading…' : 'Upload'}</button>
    </form>`;
  }

  function detail(img) {
    if (img.private && img.status === 'ready') {
      sign(img.id, 'medium');
      sign(img.id, variantText());
    }
    const preview = srcOf(img, variantText());
    const named = img.urls || (img.status === 'ready' ? Object.fromEntries(['public', 'large', 'medium', 'small', 'thumbnail', 'avatar'].map((v) => [v, `${img.base}${v}`])) : {});
    const b = m.builder;
    return `<section class="panel img-detail">
      <div class="row" style="justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
        <div><h2 style="margin:0" class="mono">${esc(img.id)}</h2>
        <p class="muted small" style="margin:4px 0 0">${img.width ? `${img.width}×${img.height} ${esc(img.format)} · ${bytes(img.bytes)} · ` : ''}${img.private ? '<span class="status pending">private</span>' : '<span class="status ok">public</span>'} · uploaded ${formatDate(img.createdAt)}</p></div>
        <div class="row">
          <button class="btn small" data-action="img-privacy" data-id="${esc(img.id)}" data-private="${img.private ? 'false' : 'true'}">${img.private ? 'Make public' : 'Make private'}</button>
          <button class="btn small danger" data-action="img-delete" data-id="${esc(img.id)}">Delete</button>
        </div>
      </div>
      ${img.metadata ? `<p class="small"><span class="muted">Metadata</span> <code>${esc(JSON.stringify(img.metadata))}</code></p>` : ''}
      <div class="img-builder">
        <div class="img-preview">${preview ? `<img src="${esc(preview)}" alt="${esc(img.metadata?.alt || img.id)}" />` : '<p class="muted small">Making the preview…</p>'}</div>
        <form data-form="img-builder" class="img-builder-form" autocomplete="off">
          <h3>Any size</h3>
          <div class="row" style="gap:8px;flex-wrap:wrap">
            <label class="field">Width<input name="w" type="number" min="1" max="4096" value="${esc(b.w)}" /></label>
            <label class="field">Height<input name="h" type="number" min="1" max="4096" value="${esc(b.h)}" /></label>
            <label class="field">Fit<select name="fit">${['', 'cover', 'contain', 'inside', 'fill'].map((f) => `<option value="${f}"${b.fit === f ? ' selected' : ''}>${f || 'default'}</option>`).join('')}</select></label>
            <label class="field">Format<select name="f">${['', 'avif', 'webp', 'jpeg', 'png'].map((f) => `<option value="${f}"${b.f === f ? ' selected' : ''}>${f || 'best for the browser'}</option>`).join('')}</select></label>
          </div>
          <button class="btn small" type="submit">Preview</button>
          <p class="small"><code class="img-url">${esc(img.private ? 'Signed link (private)' : `${img.base}${variantText()}`)}</code>
            ${img.private ? '' : `<button class="btn small" type="button" data-action="img-copy" data-url="${esc(`${img.base}${variantText()}`)}">Copy</button>`}</p>
        </form>
      </div>
      ${img.private ? '<p class="muted small">Private images are only served with a signed link: make one with <code>env.IMAGES.signedUrl()</code> or <code>lyrcloud images url</code>.</p>' : `
      <div class="table-scroll"><table class="table"><thead><tr><th>Size</th><th>URL</th><th></th></tr></thead>
        <tbody>${Object.entries(named).map(([v, url]) => `<tr><td>${esc(v)}</td><td class="mono small">${esc(url)}</td><td><button class="btn small" data-action="img-copy" data-url="${esc(url)}">Copy</button></td></tr>`).join('')}</tbody></table></div>`}
    </section>`;
  }

  function view() {
    const head = pageHead('Images', 'Store an image once and serve it at any size, as AVIF or WebP, from the CDN.', '<a class="btn" href="/developers/#images" target="_blank" rel="noopener">Docs</a>');
    if (m.error) return `${head}<section class="panel"><p class="form-error">${esc(m.error)}</p><button class="btn" data-action="img-refresh">Try again</button></section>`;
    if (!m.data) return `${head}<section class="panel"><p class="muted">Loading…</p></section>`;
    const { images, usage } = m.data;
    const l = usage.limits;
    if (!images.length) {
      return `${head}
        <section class="panel empty fx-hero">
          <span class="empty-icon" aria-hidden="true">▣</span>
          <h2>Upload your first image</h2>
          <p>Every image gets URLs for named sizes, and any other size you ask for with options in the URL, made on first request and cached on the CDN.</p>
          ${uploadForm()}
          <pre class="fx-logs" style="text-align:left"><code>${esc(example)}</code></pre>
          <p class="muted small">Your plan includes ${compact.format(l.images)} images and ${compact.format(l.transforms)} transforms a month. Past that, $0.50 per 1,000 transforms from credit.</p>
        </section>
        <section class="fx-features">
          ${[
            ['⤢', 'Any size from the URL', '<code>w=800,h=600,fit=cover</code>, gravity, quality, blur, rotate and device pixel ratio.'],
            ['◐', 'AVIF and WebP', 'Each browser gets the smallest format it takes, from one URL.'],
            ['⚿', 'Private images', 'Signed links that expire, for anything that isn’t public.'],
            ['↥', 'Direct uploads', 'Browsers send files straight to storage with a one-time form.'],
          ].map(([icon, title, text]) => `<div class="panel fx-feature"><span aria-hidden="true">${icon}</span><h3>${title}</h3><p>${text}</p></div>`).join('')}
        </section>`;
    }
    const chosen = images.find((i) => i.id === m.selected);
    images.filter((i) => i.private && i.status === 'ready').forEach((i) => sign(i.id, 'thumbnail'));
    return `${head}
      <div class="stat-grid">
        ${meter('Images', usage.images, l.images, `${compact.format(usage.images)} <small>of ${compact.format(l.images)}</small>`)}
        ${meter(`Transforms (${esc(usage.month)})`, usage.transforms, l.transforms, `${compact.format(usage.transforms)} <small>of ${compact.format(l.transforms)}</small>`)}
        <div class="stat"><span>Delivery</span><strong class="mono small">${esc(new URL(m.data.deliveryUrl).host)}</strong></div>
      </div>
      <section class="panel">${uploadForm()}</section>
      ${chosen ? detail(chosen) : ''}
      <section class="panel">
        <div class="row" style="justify-content:space-between;align-items:center"><h2 style="margin:0">Your images</h2><button class="btn small" data-action="img-refresh">Refresh</button></div>
        <ul class="img-grid">${images.map((i) => {
          const src = srcOf(i, 'thumbnail');
          return `<li><button class="img-tile${i.id === m.selected ? ' selected' : ''}" data-action="img-select" data-id="${esc(i.id)}" aria-label="${esc(i.id)}">
            ${src ? `<img src="${esc(src)}" alt="${esc(i.metadata?.alt || '')}" loading="lazy" width="200" height="200" />` : `<span class="muted small">${esc(i.status)}</span>`}
            <span class="img-name mono">${esc(i.id)}${i.private ? ' ⚿' : ''}</span></button></li>`;
        }).join('')}</ul>
        ${m.data.cursor ? '<p class="muted small">Showing the first 50. <code>lyrcloud images</code> and the API page through the rest.</p>' : ''}
        ${usage.chargedCents ? `<p class="muted small">$${(usage.chargedCents / 100).toFixed(2)} from credit this month for transforms past the plan.</p>` : ''}
      </section>`;
  }

  const refresh = () => {
    m.data = null;
    m.error = '';
    render();
    load();
  };

  const clickActions = {
    'img-refresh': refresh,
    'img-select': (t) => {
      m.selected = m.selected === t.dataset.id ? null : t.dataset.id;
      render();
    },
    'img-copy': async (t) => {
      try {
        await navigator.clipboard.writeText(t.dataset.url);
        toast('Copied');
      } catch {
        toast(t.dataset.url);
      }
    },
    'img-privacy': async (t) => {
      try {
        await call(`/images/${enc(t.dataset.id)}`, { method: 'POST', body: JSON.stringify({ private: t.dataset.private === 'true' }) });
        toast(t.dataset.private === 'true' ? 'Private now' : 'Public now');
      } catch (error) {
        toast(error.message);
      }
      load();
    },
    'img-delete': async (t) => {
      if (!confirmed(t, `Delete ${t.dataset.id} and every size made from it?`)) return;
      try {
        await call(`/images/${enc(t.dataset.id)}`, { method: 'DELETE' });
        toast('Deleted');
        m.selected = null;
      } catch (error) {
        toast(error.message);
      }
      load();
    },
  };

  const formActions = {
    'img-upload': async (form, data) => {
      const file = data.get('file');
      if (!file || !file.size) return toast('Choose an image first.');
      if (file.size > 20 * 1024 * 1024) return toast('Images can be at most 20 MB.');
      if (!String(file.type).startsWith('image/')) return toast('That isn’t an image.');
      const alt = String(data.get('alt') || '').trim();
      m.uploading = true;
      render();
      try {
        const body = { id: String(data.get('id') || '').trim() || undefined, private: data.get('private') === 'on', metadata: alt ? { alt } : undefined };
        const ticket = await call('/images/direct-upload', { method: 'POST', body: JSON.stringify(body) });
        const post = new FormData();
        for (const [k, v] of Object.entries(ticket.fields)) post.append(k, v);
        post.append('Content-Type', file.type);
        post.append('file', file);
        const res = await fetch(ticket.uploadURL, { method: 'POST', body: post });
        if (!res.ok) throw new Error(`The upload was refused (${res.status}).`);
        let ready = false;
        for (let i = 0; i < 20 && !ready; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          const out = await call(`/images/${enc(ticket.id)}`).catch((error) => (/no image/i.test(error.message) ? { gone: true } : null));
          if (out?.gone) throw new Error('That file couldn’t be read as an image.');
          ready = out?.image?.status === 'ready';
        }
        toast(ready ? 'Uploaded' : 'Uploaded; still being checked');
        m.selected = ticket.id;
      } catch (error) {
        toast(error.message);
      }
      m.uploading = false;
      load();
    },
    'img-builder': (form, data) => {
      for (const k of ['w', 'h', 'fit', 'f']) m.builder[k] = String(data.get(k) || '');
      render();
    },
  };

  function afterRender(r) {
    if (r.view === 'images' && !m.data && !m.loading && !m.error) load();
  }

  return { view, afterRender, clickActions, formActions, state: m };
}
