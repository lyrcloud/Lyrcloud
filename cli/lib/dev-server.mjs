// `lyrcloud dev` runs this in a child process (restarted when files change). It serves the project on
// localhost through runtime.mjs, the same runtime deployed functions use (an identical copy of
// api/functions/runtime.mjs), by turning each request into the event API Gateway would send.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadProject } from './project.mjs';
import { api } from './api.mjs';
import { bindingsOf, localStorage } from './local-storage.mjs';
import { makeEnv, run, runQueue, runWorkflow } from './runtime.mjs';
import { localWorkflows } from './local-workflows.mjs';

// Same rule as api/functions/access.mjs isProtected: every path, or paths under the listed prefixes.
function isProtected(access, path) {
  if (!access) return false;
  const paths = (access.paths || []).map((p) => String(p).replace(/\*+$/, ''));
  if (!paths.length) return true;
  return paths.some((prefix) => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`) || (prefix.endsWith('/') && path === prefix.slice(0, -1)));
}

const [root, portText] = process.argv.slice(2);
const { config } = loadProject(root);
// Static assets are served by the runtime from LYR_ROOT, as in production.
process.env.LYR_ROOT = root;
if (config.assets) process.env.LYR_ASSETS = JSON.stringify(typeof config.assets === 'string' ? { dir: config.assets } : config.assets);
// KV namespaces and buckets are kept in .lyrcloud/storage/ while developing. AI calls go to the real
// Lyrcloud AI Gateway as you (there's no local model), and count against your plan. Databases are the
// real ones on Lyrcloud (there's no local Postgres to match), reached through the API as you.
// Queue messages to queues this project consumes are delivered locally (see below).
const local = localStorage(root);
const call = (request) => {
  if (request.op === 'ai.models') return api('GET', '/ai/models').then((out) => out.models);
  if (request.op === 'ai.run' || request.op === 'ai.embed') {
    return api('POST', request.op === 'ai.run' ? '/ai/run' : '/ai/embed', { body: { model: request.model, input: request.input, options: request.options } });
  }
  if (request.op === 'db.query') return api('POST', `/databases/${encodeURIComponent(request.store)}/query`, { body: { sql: request.sql, params: request.params } });
  // Email is really sent (there's no local mail server), through the API as you.
  if (request.op === 'email.send') return api('POST', '/email/send', { body: request.message });
  // Vector indexes are the real ones on Lyrcloud, through the API as you.
  if (String(request.op).startsWith('vectors.')) {
    const path = `/vectors/${encodeURIComponent(request.store)}`;
    if (request.op === 'vectors.upsert') return api('POST', `${path}/upsert`, { body: { vectors: request.vectors } });
    if (request.op === 'vectors.query') return api('POST', `${path}/query`, { body: { ...request.options, vector: request.vector } });
    if (request.op === 'vectors.get') return api('POST', `${path}/get`, { body: { ids: request.ids } }).then((out) => out.vectors);
    if (request.op === 'vectors.delete') return api('POST', `${path}/delete`, { body: { ids: request.ids } });
    if (request.op === 'vectors.describe') return api('GET', path).then((out) => out.index);
  }
  // Realtime uses the real WebSocket channels on Lyrcloud, through the API as you.
  if (request.op === 'realtime.token') return api('POST', '/realtime/token', { body: request.options || {} });
  if (request.op === 'realtime.publish') return api('POST', '/realtime/publish', { body: { channel: request.channel, data: request.data } });
  if (request.op === 'realtime.presence') return api('GET', `/realtime/channels/${encodeURIComponent(request.channel)}`);
  if (request.op === 'realtime.disconnect') return api('POST', '/realtime/disconnect', { body: { user: request.user } });
  // Challenge tokens are checked on Lyrcloud against your own sites, through the API as you.
  if (request.op === 'challenge.verify') return api('POST', '/challenge/verify', { body: { response: request.response } });
  // Browser rendering runs on Lyrcloud, through the API as you.
  if (String(request.op).startsWith('browser.')) return api('POST', `/browser/${String(request.op).slice(8)}`, { body: request.options || {} });
  // Images are the real ones on Lyrcloud, through the API as you.
  if (String(request.op).startsWith('images.')) {
    const path = (id) => `/images/${encodeURIComponent(id)}`;
    if (request.op === 'images.upload') return api('POST', '/images', { body: { ...(request.options || {}), data: request.data, url: request.url } }).then((out) => out.image);
    if (request.op === 'images.direct') return api('POST', '/images/direct-upload', { body: request.options || {} });
    if (request.op === 'images.get') return api('GET', path(request.id)).then((out) => out.image);
    if (request.op === 'images.list') return api('GET', `/images${request.options?.cursor ? `?cursor=${encodeURIComponent(request.options.cursor)}` : ''}`).then(({ images, cursor }) => ({ images, cursor }));
    if (request.op === 'images.update') return api('POST', path(request.id), { body: request.changes || {} }).then((out) => out.image);
    if (request.op === 'images.delete') return api('DELETE', path(request.id));
    if (request.op === 'images.signedUrl') return api('POST', `${path(request.id)}/signed-url`, { body: { variant: request.variant, expiresIn: request.expiresIn } });
  }
  // Workflows this project runs execute here, in memory (see local-workflows.mjs).
  if (String(request.op).startsWith('workflow.')) return flows.perform(request);
  if (request.op === 'queue.send') return sendLocal(request);
  if (request.op === 'queue.retry') return retryLocal(request);
  return local(request);
};

// Queues: a queue this project consumes is delivered here, in-process, to its queue() handler (with
// delays and retries). Any other queue gets the message on Lyrcloud, through the API as you.
const consumers = (config.queues?.consumers || []).map((c) => (typeof c === 'string' ? { queue: c } : c));
const consumerOf = (queue) => consumers.find((c) => c.queue === queue);
function deliverLocal(queue, messages, delaySeconds = 0) {
  setTimeout(async () => {
    const out = await runQueue(mod, { lyrcloud: 'queue', queue, messages }, env, call);
    console.log(`QUEUE ${queue} ${messages.length} message${messages.length === 1 ? '' : 's'} ${out.ok ? 'done' : '\x1b[31mfailed\x1b[0m'}${out.retried ? ` · ${out.retried} to retry` : ''}`);
  }, delaySeconds * 1000);
}
async function sendLocal({ store, messages }) {
  if (!consumerOf(store)) return api('POST', `/queues/${encodeURIComponent(store)}/messages`, { body: { messages } });
  const ids = [];
  for (const m of messages) {
    const id = randomBytes(10).toString('hex');
    ids.push(id);
    deliverLocal(store, [{ id, body: m.body, contentType: m.contentType || 'json', timestamp: Date.now(), attempts: 1 }], m.delaySeconds || 0);
  }
  return { ids, queued: ids.length };
}
async function retryLocal({ store, items }) {
  const max = consumerOf(store)?.maxRetries ?? 3;
  for (const { message, delaySeconds, error } of items) {
    if (message.attempts > max) console.log(`\x1b[31mQUEUE ${store} message ${message.id} failed ${message.attempts} times and would go to the dead-letter list\x1b[0m${error ? `: ${String(error).split('\n')[0]}` : ''}`);
    else deliverLocal(store, [{ ...message, attempts: message.attempts + 1 }], delaySeconds || consumerOf(store)?.retryDelay || 0);
  }
  return {};
}
const flows = localWorkflows((workflow, instance, version) => runWorkflow(mod, { lyrcloud: 'workflow', workflow, instance, version }, env, call));
const env = makeEnv(config.vars || {}, bindingsOf(config), call);

let mod;
let loadError = null;
try {
  mod = config.main ? await import(pathToFileURL(path.join(root, config.main)).href) : null;
} catch (err) {
  loadError = err;
  console.error(`Couldn’t load ${config.main}:`, err);
}

function toEvent(req, body, port) {
  const url = new URL(req.url, `http://localhost:${port}`);
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value.join(', ') : value;
  const cookies = headers.cookie ? headers.cookie.split(/;\s*/) : undefined;
  delete headers.cookie;
  headers.host = `${config.name || 'localhost'}.dev.lyr`;
  // Lyrcloud Access: locally, protected paths act as if you'd signed in (LYRCLOUD_DEV_EMAIL, or dev@localhost).
  for (const name of Object.keys(headers)) if (name.startsWith('lyr-access-')) delete headers[name];
  if (isProtected(config.access, url.pathname)) headers['lyr-access-email'] = process.env.LYRCLOUD_DEV_EMAIL || 'dev@localhost';
  return {
    version: '2.0',
    rawPath: url.pathname,
    rawQueryString: url.search.slice(1),
    headers,
    cookies,
    requestContext: { domainName: headers.host, http: { method: req.method, path: url.pathname, sourceIp: req.socket.remoteAddress } },
    body: body.length ? body.toString('base64') : undefined,
    isBase64Encoded: body.length > 0,
  };
}

const port = Number(portText);
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const started = Date.now();
  let result;
  if (loadError) {
    result = { statusCode: 500, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: `Couldn’t load ${config.main}:\n\n${loadError.stack || loadError}` };
  } else {
    result = await run(mod, toEvent(req, Buffer.concat(chunks), port), env);
  }
  const headers = { ...result.headers };
  if (result.cookies?.length) headers['set-cookie'] = result.cookies;
  res.writeHead(result.statusCode, headers);
  res.end(result.isBase64Encoded ? Buffer.from(result.body || '', 'base64') : result.body || '');
  const status = result.statusCode >= 500 ? `\x1b[31m${result.statusCode}\x1b[0m` : result.statusCode >= 400 ? `\x1b[33m${result.statusCode}\x1b[0m` : result.statusCode;
  console.log(`${req.method} ${req.url} ${status} ${Date.now() - started}ms`);
});
server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${port} is in use. Try lyrcloud dev --port ${port + 1}.` : err.message);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => process.send?.({ ready: true }));
