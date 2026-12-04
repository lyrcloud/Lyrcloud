// The gate in front of a Lyrcloud workspace. It is the only thing CloudFront reaches (plain HTTP on :8080):
//   - refuses any request without the x-lyr-edge header the workspace's edge route adds, so nothing but
//     that route (not other CloudFront distributions, not the open internet) gets through,
//   - signs the owner in from a short-lived launch token the projects API made (then a cookie),
//   - proxies VS Code (code-server on :8081) and the terminal (ttyd on :7681, under /terminal),
//     websockets included, and refuses requests from other origins,
//   - runs "clone into the workspace" and "push to another git host" jobs from launch tokens,
//   - saves the home folder to S3 (through a presigned URL the API hands out) every so often and
//     before it stops, and stops the workspace after IDLE minutes without use or at the session limit.
// No npm dependencies: it runs on the image's Node.
//
// Environment: LYR_GATE_SECRET, LYR_WORKSPACE_ID, LYR_HOST, LYR_API, LYR_DASH_URL,
// LYR_IDLE_MINUTES, LYR_MAX_MINUTES, LYR_MAX_SNAPSHOT_BYTES.
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, statSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- crypto (same as api/projects/workspace-rules.mjs)

const b64 = (buffer) => buffer.toString('base64url');
const tokenKey = (secret) => createHash('sha256').update(`lyr-ws-token:${secret}`).digest();
const macKey = (secret) => createHash('sha256').update(`lyr-ws-mac:${secret}`).digest();

export function sealToken(secret, payload, ttlSeconds = 120) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', tokenKey(secret), iv);
  const body = JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds, n: b64(randomBytes(9)) });
  const data = Buffer.concat([cipher.update(body, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map(b64).join('.');
}

export function openToken(secret, token) {
  try {
    const [iv, tag, data] = String(token || '').split('.').map((part) => Buffer.from(part, 'base64url'));
    const decipher = createDecipheriv('aes-256-gcm', tokenKey(secret), iv);
    decipher.setAuthTag(tag);
    const payload = JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'));
    return payload.exp >= Math.floor(Date.now() / 1000) ? payload : null;
  } catch {
    return null;
  }
}

export const sign = (secret, purpose, value) => createHmac('sha256', macKey(secret)).update(`${purpose}:${value}`).digest('base64url');

function signed(secret, purpose, value, mac) {
  const want = Buffer.from(sign(secret, purpose, value));
  const got = Buffer.from(String(mac || ''));
  return want.length === got.length && timingSafeEqual(want, got);
}

export const stamp = (secret, purpose) => {
  const ts = Math.floor(Date.now() / 1000);
  return `${ts}.${sign(secret, purpose, ts)}`;
};

export function stampValid(secret, purpose, value) {
  const [ts, mac] = String(value || '').split('.');
  return Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) < 300 && signed(secret, purpose, ts, mac);
}

// ---------------------------------------------------------------- the gate

const HOME = process.env.HOME || '/home/coder';
const PROJECTS = `${HOME}/projects`;
const COOKIE = '__Host-lyr_ws';
const SESSION_SECONDS = 12 * 3600;

export function createGate(options = {}) {
  const env = { ...process.env, ...options.env };
  const secret = env.LYR_GATE_SECRET;
  const workspaceId = env.LYR_WORKSPACE_ID;
  const host = env.LYR_HOST;
  const origin = `https://${host}`;
  const dashUrl = env.LYR_DASH_URL || 'https://www.lyrcloud.com/dash/';
  const idleMs = Number(env.LYR_IDLE_MINUTES || 30) * 60_000;
  const maxMs = Number(env.LYR_MAX_MINUTES || 480) * 60_000;
  const maxSnapshot = Number(env.LYR_MAX_SNAPSHOT_BYTES || 4.5 * 1024 ** 3);
  const run = options.run || runCommand;
  const exit = options.exit || ((code) => process.exit(code));
  const started = Date.now();
  let lastActivity = Date.now();
  let lastSave = Date.now();
  let saving = null;
  let stopping = false;
  const usedNonces = new Map();
  const edge = Buffer.from(sign(secret, 'edge', 'origin'));
  const fromEdge = (req) => {
    const got = Buffer.from(String(req.headers['x-lyr-edge'] || ''));
    return got.length === edge.length && timingSafeEqual(got, edge);
  };
  // The header is for the gate only: code-server and ttyd never see it.
  const dropEdge = (req) => {
    delete req.headers['x-lyr-edge'];
    for (let i = req.rawHeaders.length - 2; i >= 0; i -= 2) if (req.rawHeaders[i].toLowerCase() === 'x-lyr-edge') req.rawHeaders.splice(i, 2);
  };
  const jobs = new Map();

  const touch = () => { lastActivity = Date.now(); };

  // ------------------------------------------------ sessions

  function sessionCookie() {
    const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
    return `${COOKIE}=${exp}.${sign(secret, 'session', `${workspaceId}:${exp}`)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_SECONDS}`;
  }

  function hasSession(req) {
    const value = (req.headers.cookie || '').split(/;\s*/).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    if (!value) return false;
    const [exp, mac] = value.split('.');
    return Number(exp) > Date.now() / 1000 && signed(secret, 'session', `${workspaceId}:${exp}`, mac);
  }

  // Websockets and anything that changes state must come from this workspace's own pages. User sites on
  // the same parent domain are "same-site", so the cookie alone isn't enough.
  const sameOrigin = (req) => req.headers.origin === origin;
  const needsOrigin = (req) => req.headers.upgrade || !['GET', 'HEAD', 'OPTIONS'].includes(req.method);

  function useLaunch(token) {
    const payload = openToken(secret, token);
    if (!payload || payload.w !== workspaceId || usedNonces.has(payload.n)) return null;
    usedNonces.set(payload.n, payload.exp);
    for (const [nonce, exp] of usedNonces) if (exp * 1000 < Date.now()) usedNonces.delete(nonce);
    return payload;
  }

  // ------------------------------------------------ git jobs

  const authArgs = (url, auth) => {
    if (!auth?.token) return [];
    const header = Buffer.from(`${auth.username}:${auth.token}`).toString('base64');
    return ['-c', `http.${new URL(url).origin}/.extraHeader=Authorization: Basic ${header}`];
  };

  function startJob(kind, steps, done) {
    const id = b64(randomBytes(9));
    const job = { id, kind, state: 'running', log: '', done: done || null };
    jobs.set(id, job);
    (async () => {
      for (const step of steps) {
        job.log += `$ ${step.show}\n`;
        const { code, output } = await run(step.args, step.cwd || HOME, step.secrets || []);
        job.log += output;
        if (code !== 0 && !step.optional) {
          job.state = 'failed';
          job.log += `\n✖ ${step.fail || 'That didn’t work.'}\n`;
          return;
        }
      }
      job.state = 'done';
      job.log += '\n✔ Done.\n';
    })().catch((error) => {
      job.state = 'failed';
      job.log += `\n✖ ${error.message}\n`;
    });
    if (jobs.size > 20) jobs.delete(jobs.keys().next().value);
    return job;
  }

  function cloneJob(action) {
    const dir = `${PROJECTS}/${action.folder}`;
    const open = `/?folder=${encodeURIComponent(dir)}`;
    if (existsSync(dir)) return startJob('clone', [{ show: `ls ${dir}`, args: ['ls', '-A', dir] }], open);
    const branch = action.branch ? ['--branch', action.branch] : [];
    return startJob('clone', [
      { show: `mkdir -p ${PROJECTS}`, args: ['mkdir', '-p', PROJECTS] },
      {
        show: `git clone ${branch.join(' ')} ${action.url} ${dir}`.replace(/\s+/g, ' '),
        args: ['git', ...authArgs(action.url, action.auth), 'clone', ...branch, '--', action.url, dir],
        secrets: [action.auth?.token],
        fail: 'Couldn’t clone the repository. Check the URL, the branch and the access token.',
      },
    ], open);
  }

  function pushJob(action) {
    const dir = `${PROJECTS}/${action.folder}`;
    const target = action.branch ? `HEAD:refs/heads/${action.branch}` : 'HEAD';
    return startJob('push', [
      { show: `cd ${dir}`, args: ['git', 'rev-parse', '--git-dir'], cwd: dir, fail: `${dir} isn’t a git repository. Clone or "git init" it first.` },
      // Remember the destination as "origin" when the repository has none, so later pushes are one click in VS Code.
      { show: `git remote add origin ${action.url}  (only if there's no origin)`, args: ['sh', '-c', 'git remote get-url origin >/dev/null 2>&1 || git remote add origin "$1"', 'sh', action.url], cwd: dir, optional: true },
      {
        show: `git push ${action.url} ${target}`,
        args: ['git', ...authArgs(action.url, action.auth), 'push', '--', action.url, target],
        cwd: dir,
        secrets: [action.auth?.token],
        fail: 'The push was refused. Check the URL and that the token can write to that repository.',
      },
    ], `/?folder=${encodeURIComponent(dir)}`);
  }

  // GitHub pushes and pulls from the terminal or VS Code use the connected account, without the token ever
  // being written into the home folder (which is saved to S3).
  async function useGithubToken(token) {
    if (!token) return;
    await run(['git', 'config', '--global', 'credential.https://github.com.helper', 'store --file=/tmp/lyr-git-credentials'], HOME, []);
    await run(['sh', '-c', 'umask 077; printf "https://x-access-token:%s@github.com\\n" "$1" > /tmp/lyr-git-credentials', 'sh', token], HOME, [token]);
  }

  // ------------------------------------------------ saving and stopping

  async function api(body) {
    const res = await fetch(`${env.LYR_API}/public/workspace/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, stamp: stamp(secret, 'save'), ...body }),
    });
    if (!res.ok) throw new Error(`The API said ${res.status}`);
    return res.json();
  }

  function save(reason) {
    saving ??= (async () => {
      const file = '/tmp/lyr-home.tar.zst';
      try {
        const packed = await run(['sh', '-c', `tar -C "$1" --exclude=./.cache --exclude=./.local/share/code-server/logs -cf - . | zstd -q -3 -T0 -o "$2" -f`, 'sh', HOME, file], HOME, []);
        if (packed.code !== 0) throw new Error(`Packing the home folder failed: ${packed.output.slice(-300)}`);
        const bytes = statSync(file).size;
        if (bytes > maxSnapshot) {
          await api({ phase: 'failed', reason, bytes, error: 'too_big' });
          throw new Error(`The home folder is ${Math.round(bytes / 1024 ** 2)} MB packed, over the limit, so it wasn't saved.`);
        }
        const { url } = await api({ phase: 'url', reason });
        const sent = await run(['curl', '-sS', '--fail', '-X', 'PUT', '-H', 'content-type: application/zstd', '--upload-file', file, url], HOME, [url]);
        if (sent.code !== 0) throw new Error(`Uploading the snapshot failed: ${sent.output.slice(-300)}`);
        await api({ phase: 'done', reason, bytes });
        lastSave = Date.now();
        console.log(`Saved the home folder (${bytes} bytes, ${reason})`);
      } catch (error) {
        console.error(`Save failed (${reason}):`, error.message);
      } finally {
        if (existsSync(file)) unlinkSync(file);
        saving = null;
      }
    })();
    return saving;
  }

  async function shutdown(reason) {
    if (stopping) return;
    stopping = true;
    console.log(`Stopping the workspace: ${reason}`);
    await (saving || Promise.resolve());
    await save(reason);
    exit(0);
  }

  function tick() {
    const now = Date.now();
    if (stopping) return;
    if (now - lastActivity > idleMs) return void shutdown('idle');
    if (now - started > maxMs) return void shutdown('limit');
    if (now - lastSave > 15 * 60_000 && lastActivity > lastSave && !saving) save('autosave');
  }

  // ------------------------------------------------ pages

  const page = (res, status, title, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', ...headers });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<body style="font:16px/1.5 system-ui,sans-serif;max-width:46rem;margin:10vh auto;padding:0 1rem;color:#111;background:#fff">
<h1 style="font-size:1.5rem">${title}</h1>${body}</body>`);
  };
  const esc = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

  function jobPage(res, job, headers = {}) {
    page(res, 200, job.kind === 'clone' ? 'Cloning into your workspace' : 'Pushing from your workspace', `
<pre id="log" style="background:#0d1117;color:#e6edf3;padding:1rem;border-radius:8px;white-space:pre-wrap;min-height:8rem"></pre>
<p id="next"></p>
<script>
const id = ${JSON.stringify(job.id)};
async function poll() {
  const res = await fetch('/_lyr/jobs/' + id, { credentials: 'same-origin' });
  const job = await res.json();
  document.getElementById('log').textContent = job.log;
  if (job.state === 'running') return setTimeout(poll, 1000);
  const next = document.getElementById('next');
  const link = document.createElement('a');
  link.href = job.done || '/';
  link.textContent = 'Open in VS Code';
  next.append(link);
  if (job.state === 'done' && job.kind === 'clone') location.replace(link.href);
}
poll();
</script>`, headers);
  }

  // ------------------------------------------------ proxy

  const upstream = (url) => (url === '/terminal' || url.startsWith('/terminal/') || url.startsWith('/terminal?') ? 7681 : 8081);

  function proxy(req, res) {
    const out = http.request({ host: '127.0.0.1', port: upstream(req.url), method: req.method, path: req.url, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    });
    out.on('error', () => {
      if (!res.headersSent) page(res, 502, 'Still starting', '<p>VS Code is still starting. This page reloads in a few seconds.</p><script>setTimeout(()=>location.reload(),3000)</script>');
      else res.destroy();
    });
    req.pipe(out);
  }

  function proxyUpgrade(req, socket, head) {
    if (!fromEdge(req) || !hasSession(req) || !sameOrigin(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    touch();
    dropEdge(req);
    const target = net.connect(upstream(req.url), '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      target.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head?.length) target.write(head);
      socket.on('data', touch);
      socket.pipe(target).pipe(socket);
    });
    const close = () => { socket.destroy(); target.destroy(); };
    target.on('error', close);
    socket.on('error', close);
  }

  // ------------------------------------------------ requests

  async function handle(req, res) {
    const url = new URL(req.url, origin);
    if (!fromEdge(req)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('Not allowed');
    }
    dropEdge(req);
    if (url.pathname === '/_lyr/health') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('ok');
    }
    if (url.pathname === '/_lyr/shutdown' && req.method === 'POST') {
      if (!stampValid(secret, 'shutdown', req.headers['x-lyr-stamp'])) return page(res, 403, 'Not allowed', '');
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end('{"stopping":true}');
      return void shutdown('stop');
    }
    if (url.pathname === '/_lyr/launch') {
      const launch = useLaunch(url.searchParams.get('t'));
      if (!launch) {
        return page(res, 403, 'This link has expired', `<p>Open your workspace again from the <a href="${esc(dashUrl)}#/workspace">Lyrcloud dashboard</a>.</p>`);
      }
      touch();
      await useGithubToken(launch.githubToken);
      const headers = { 'set-cookie': sessionCookie() };
      const action = launch.action || { type: 'open' };
      if (action.type === 'clone') return jobPage(res, cloneJob(action), headers);
      if (action.type === 'push') return jobPage(res, pushJob(action), headers);
      const to = action.type === 'terminal' ? '/terminal/' : action.folder ? `/?folder=${encodeURIComponent(`${PROJECTS}/${action.folder}`)}` : '/';
      res.writeHead(302, { location: to, 'cache-control': 'no-store', ...headers });
      return res.end();
    }
    if (!hasSession(req)) {
      return page(res, 401, 'Open this from your dashboard', `<p>This workspace opens from the <a href="${esc(dashUrl)}#/workspace">Lyrcloud dashboard</a>, where you’re signed in.</p>`);
    }
    if (needsOrigin(req) && !sameOrigin(req)) return page(res, 403, 'Not allowed', '<p>That request came from another site.</p>');
    touch();
    const jobMatch = url.pathname.match(/^\/_lyr\/jobs\/([\w-]+)$/);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1]);
      res.writeHead(job ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(job ? { state: job.state, kind: job.kind, log: job.log, done: job.done } : { error: 'No such job.' }));
    }
    return proxy(req, res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      console.error(error);
      if (!res.headersSent) page(res, 500, 'Something went wrong', '<p>Try again from the dashboard.</p>');
    });
  });
  server.on('upgrade', proxyUpgrade);

  return { server, tick, save, shutdown, jobs, state: () => ({ lastActivity, stopping }) };
}

// Runs a command without a shell; `secrets` are blanked out of what it prints.
export function runCommand(args, cwd, secrets = []) {
  return new Promise((resolve) => {
    const child = spawn(args[0], args.slice(1), { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    let output = '';
    const add = (chunk) => { output += chunk; };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.on('error', (error) => resolve({ code: 127, output: error.message }));
    child.on('close', (code) => {
      for (const value of secrets.filter(Boolean)) output = output.split(value).join('***');
      resolve({ code, output: output.slice(-20_000) });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const gate = createGate();
  gate.server.listen(8080, '0.0.0.0', () => console.log('Lyrcloud workspace gate on :8080'));
  setInterval(gate.tick, 60_000);
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => gate.shutdown('stop'));
}
