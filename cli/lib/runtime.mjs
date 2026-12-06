// The Lyrcloud Edge Functions runtime. The API copies this file into every function's package as
// __lyrcloud/runtime.mjs, and Lambda calls its handler with the request the router passes on (an API
// Gateway HTTP API event, payload format 2.0). It loads the customer's module (LYR_MAIN), which exports
//
//   export default { fetch(request, env, ctx) { return new Response('hi'); } }
//
// (or a bare function), hands it a standard Request and turns the Response it returns back into an
// API Gateway result. `env` holds the function's variables (LYR_VARS) and bindings (LYR_BINDINGS: KV
// namespaces, object buckets, queues, SQL databases and the AI Gateway, which call the platform function with this function's token), and
// nothing from Lambda's own environment. ctx.waitUntil(promise) work finishes before the invocation ends.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// LYR_ROOT is set by `lyrcloud dev`; in Lambda the code lives in LAMBDA_TASK_ROOT.
const rootDir = () => process.env.LYR_ROOT || process.env.LAMBDA_TASK_ROOT || process.cwd();

// A static-only project (assets and no "main") has no module to load.
let loaded;
function load() {
  if (!process.env.LYR_MAIN) return Promise.resolve(null);
  loaded ??= import(pathToFileURL(path.join(rootDir(), process.env.LYR_MAIN)).href);
  return loaded;
}

// ---------------------------------------------------------------- static assets

// LYR_ASSETS: { dir, spa, maxAge, htmlMaxAge } from lyrcloud.json "assets". Files there are answered
// before fetch() runs, with a content type, an ETag and a Cache-Control the router's cache honours.
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.map': 'application/json', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
  '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json', '.zip': 'application/zip',
};
export const contentTypeOf = (file) => TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';

const assetsConfig = () => {
  try {
    return JSON.parse(process.env.LYR_ASSETS || 'null');
  } catch {
    return null;
  }
};

async function isFile(file) {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

// The asset response for this request, or null to let fetch() (or a 404) handle it.
export async function serveAsset(event, assets = assetsConfig()) {
  if (!assets?.dir) return null;
  const method = (event.requestContext?.http?.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return null;
  let wanted;
  try {
    wanted = decodeURIComponent(event.rawPath || '/');
  } catch {
    return null;
  }
  if (wanted.includes('\0') || wanted.split('/').includes('..')) return null;
  const base = path.resolve(rootDir(), assets.dir);
  const inside = (rel) => {
    const file = path.resolve(base, `.${rel}`);
    return file === base || file.startsWith(base + path.sep) ? file : null;
  };
  const candidates = wanted.endsWith('/') ? [`${wanted}index.html`] : [wanted, `${wanted}.html`, `${wanted}/index.html`];
  let file = null;
  for (const rel of candidates) {
    const found = inside(rel);
    if (found && (await isFile(found))) {
      file = found;
      break;
    }
  }
  if (!file && assets.spa && !path.extname(wanted)) {
    const index = inside('/index.html');
    if (index && (await isFile(index))) file = index;
  }
  if (!file) return null;
  const bytes = await readFile(file);
  const etag = `"${createHash('sha1').update(bytes).digest('base64url').slice(0, 20)}"`;
  const type = contentTypeOf(file);
  const maxAge = type.startsWith('text/html') ? (assets.htmlMaxAge ?? 60) : (assets.maxAge ?? 3600);
  const headers = { 'content-type': type, etag, 'cache-control': `public, max-age=${maxAge}` };
  const sent = event.headers?.['if-none-match'] || event.headers?.['If-None-Match'];
  if (sent && sent.split(',').map((v) => v.trim()).includes(etag)) return { statusCode: 304, headers, body: '' };
  return { statusCode: 200, headers, body: method === 'HEAD' ? '' : bytes.toString('base64'), isBase64Encoded: method !== 'HEAD' };
}

// ---------------------------------------------------------------- storage bindings

async function toBase64(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return Buffer.from(value, 'utf8').toString('base64');
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString('base64');
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64');
  if (typeof Blob !== 'undefined' && value instanceof Blob) return Buffer.from(await value.arrayBuffer()).toString('base64');
  if (typeof ReadableStream !== 'undefined' && value instanceof ReadableStream) return Buffer.from(await new Response(value).arrayBuffer()).toString('base64');
  throw new TypeError('Store text, an ArrayBuffer, a typed array, a Blob or a ReadableStream.');
}

function decode(base64, type = 'text') {
  const buf = Buffer.from(base64 || '', 'base64');
  if (type === 'text') return buf.toString('utf8');
  if (type === 'json') return JSON.parse(buf.toString('utf8'));
  if (type === 'arrayBuffer') return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  if (type === 'stream') return new Response(buf).body;
  throw new TypeError('type must be "text", "json", "arrayBuffer" or "stream".');
}

// env.MY_KV: get/getWithMetadata/put/delete/list, in the same shape as other edge platforms' KV.
export class KVNamespace {
  #call;
  #name;
  constructor(name, call) {
    this.#name = name;
    this.#call = call;
  }
  async get(key, options) {
    const found = await this.#call({ op: 'kv.get', store: this.#name, key: String(key) });
    return found ? decode(found.value, typeof options === 'string' ? options : options?.type) : null;
  }
  async getWithMetadata(key, options) {
    const found = await this.#call({ op: 'kv.get', store: this.#name, key: String(key) });
    return { value: found ? decode(found.value, typeof options === 'string' ? options : options?.type) : null, metadata: found?.metadata ?? null };
  }
  async put(key, value, options = {}) {
    const { expirationTtl, expiration, metadata } = options;
    await this.#call({ op: 'kv.put', store: this.#name, key: String(key), value: await toBase64(value), options: { expirationTtl, expiration, metadata } });
  }
  async delete(key) {
    await this.#call({ op: 'kv.delete', store: this.#name, key: String(key) });
  }
  list(options = {}) {
    const { prefix, limit, cursor } = options;
    return this.#call({ op: 'kv.list', store: this.#name, options: { prefix, limit, cursor } });
  }
}

function objectBody(found) {
  const { body, ...meta } = found;
  const bytes = () => Buffer.from(body || '', 'base64');
  return {
    ...meta,
    get body() { return new Response(bytes()).body; },
    async arrayBuffer() { const buf = bytes(); return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); },
    async text() { return bytes().toString('utf8'); },
    async json() { return JSON.parse(bytes().toString('utf8')); },
    async blob() { return new Blob([bytes()], { type: meta.httpMetadata?.contentType }); },
    writeHttpMetadata(headers) {
      if (meta.httpMetadata?.contentType) headers.set('content-type', meta.httpMetadata.contentType);
      if (meta.etag) headers.set('etag', `"${meta.etag}"`);
    },
  };
}

// env.MY_BUCKET: head/get/put/delete/list for files (objects).
export class Bucket {
  #call;
  #name;
  constructor(name, call) {
    this.#name = name;
    this.#call = call;
  }
  head(key) {
    return this.#call({ op: 'object.head', store: this.#name, key: String(key) });
  }
  async get(key) {
    const found = await this.#call({ op: 'object.get', store: this.#name, key: String(key) });
    return found ? objectBody(found) : null;
  }
  async put(key, value, options = {}) {
    let contentType = options.httpMetadata?.contentType;
    if (typeof Headers !== 'undefined' && options.httpMetadata instanceof Headers) contentType = options.httpMetadata.get('content-type');
    if (!contentType && typeof Blob !== 'undefined' && value instanceof Blob && value.type) contentType = value.type;
    if (!contentType && typeof value === 'string') contentType = 'text/plain; charset=utf-8';
    return this.#call({ op: 'object.put', store: this.#name, key: String(key), value: await toBase64(value), options: { contentType, customMetadata: options.customMetadata } });
  }
  async delete(keys) {
    await this.#call({ op: 'object.delete', store: this.#name, keys: Array.isArray(keys) ? keys.map(String) : String(keys) });
  }
  list(options = {}) {
    const { prefix, limit, cursor, delimiter } = options;
    return this.#call({ op: 'object.list', store: this.#name, options: { prefix, limit, cursor, delimiter } });
  }
}

// env.AI: chat models and embeddings through the Lyrcloud AI Gateway.
//   await env.AI.run('claude-haiku-4.5', { prompt: 'Hi' })   -> { response, usage, model, cached }
//   await env.AI.run('claude-sonnet-4.6', { messages, system, max_tokens }, { cache: 3600 })
//   await env.AI.embed('titan-embed-v2', ['text', ...])      -> { data: [[...]], dimensions }
export class AI {
  #call;
  constructor(call) {
    this.#call = call;
  }
  run(model, input, options = {}) {
    if (typeof model === 'object' && model !== null) return this.#call({ op: 'ai.run', model: undefined, input: model, options: input || {} });
    return this.#call({ op: 'ai.run', model, input, options });
  }
  embed(model, input, options = {}) {
    if (Array.isArray(model) || (typeof model === 'string' && input === undefined)) return this.#call({ op: 'ai.embed', model: undefined, input: model, options: {} });
    return this.#call({ op: 'ai.embed', model, input, options });
  }
  models() {
    return this.#call({ op: 'ai.models' });
  }
}

// env.DB: a Lyrcloud SQL database (Postgres-compatible, lyrcloud.json "databases").
//   const { results } = await env.DB.prepare('SELECT * FROM users WHERE id = $1').bind(id).all();
//   const user = await env.DB.prepare('SELECT * FROM users WHERE id = $1').bind(id).first();
//   await env.DB.prepare('INSERT INTO users (id, name) VALUES ($1, $2)').bind(id, name).run();
//   const { rows, columns } = await env.DB.query('SELECT now()');   // rows as objects
class Statement {
  #db;
  #sql;
  #params;
  constructor(db, sql, params = []) {
    this.#db = db;
    this.#sql = sql;
    this.#params = params;
  }
  bind(...params) {
    return new Statement(this.#db, this.#sql, params);
  }
  async all() {
    const out = await this.#db.query(this.#sql, this.#params);
    return { results: out.rows, success: true, meta: { rowCount: out.rowCount, command: out.command, duration: out.ms, truncated: out.truncated } };
  }
  async first(column) {
    const { results } = await this.all();
    if (!results.length) return null;
    return column === undefined ? results[0] : results[0][column];
  }
  async run() {
    const out = await this.#db.query(this.#sql, this.#params);
    return { success: true, meta: { changes: out.rowCount, command: out.command, duration: out.ms } };
  }
  async raw() {
    const out = await this.#db.call(this.#sql, this.#params);
    return out.rows;
  }
}

class Database {
  #name;
  #call;
  constructor(name, call) {
    this.#name = name;
    this.#call = call;
  }
  call(sql, params = []) {
    return this.#call({ op: 'db.query', store: this.#name, sql, params });
  }
  prepare(sql) {
    return new Statement(this, sql);
  }
  // Rows as objects keyed by column name.
  async query(sql, params = []) {
    const out = await this.call(sql, params);
    const rows = out.rows.map((row) => Object.fromEntries(out.columns.map((col, i) => [col, row[i]])));
    return { ...out, rows };
  }
  async exec(sql) {
    const out = await this.call(sql, []);
    return { count: out.rowCount, duration: out.ms };
  }
}

// env.JOBS: a Lyrcloud queue (lyrcloud.json "queues.producers"). Bodies are JSON by default.
//   await env.JOBS.send({ userId: 42 })                        -> { ids }
//   await env.JOBS.send('hello', { contentType: 'text', delaySeconds: 60 })
//   await env.JOBS.sendBatch([{ body: 1 }, { body: 2, delaySeconds: 30 }])
function queueMessage(body, options = {}) {
  let contentType = options.contentType || 'json';
  let value = body;
  if (contentType === 'bytes' || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    contentType = 'bytes';
    value = body instanceof ArrayBuffer ? Buffer.from(body).toString('base64')
      : ArrayBuffer.isView(body) ? Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('base64') : String(body);
  } else if (contentType === 'text') {
    value = String(body);
  } else if (contentType === 'json') {
    value = body === undefined ? null : JSON.parse(JSON.stringify(body));
  }
  return { body: value, contentType, delaySeconds: options.delaySeconds };
}

export class Queue {
  #call;
  #name;
  constructor(name, call) {
    this.#name = name;
    this.#call = call;
  }
  send(body, options = {}) {
    return this.#call({ op: 'queue.send', store: this.#name, messages: [queueMessage(body, options)] });
  }
  sendBatch(messages, options = {}) {
    const list = [...messages].map((m) => queueMessage(m.body, { contentType: m.contentType, delaySeconds: m.delaySeconds ?? options.delaySeconds }));
    return this.#call({ op: 'queue.send', store: this.#name, messages: list });
  }
}

// env.EMAIL: send email from one of your verified sending domains (lyrcloud.json "email": "EMAIL").
//   await env.EMAIL.send({ from: 'Shop <hello@example.com>', to: 'ana@example.com', subject: 'Hi', text: 'Hello', html: '<p>Hello</p>' })
//   -> { id, recipients }
export class Email {
  #call;
  constructor(call) {
    this.#call = call;
  }
  send(message) {
    return this.#call({ op: 'email.send', message });
  }
}

// env.VECTORS: a Lyrcloud vector index (lyrcloud.json "vectors"). With an embedding model on the index,
// send text instead of numbers.
//   await env.VECTORS.upsert([{ id: 'doc1', values: [0.1, ...], metadata: { title: 'Hi' } }])
//   await env.VECTORS.upsert([{ id: 'doc1', text: 'Lyrcloud is…', metadata: { url: '/about' } }])
//   const { matches } = await env.VECTORS.query('what is lyrcloud?', { topK: 5, filter: { lang: 'en' } })
//   -> [{ id, score, metadata }]
export class VectorIndex {
  #call;
  #name;
  constructor(name, call) {
    this.#name = name;
    this.#call = call;
  }
  upsert(vectors) {
    return this.#call({ op: 'vectors.upsert', store: this.#name, vectors: [...vectors] });
  }
  insert(vectors) {
    return this.upsert(vectors);
  }
  query(vector, options = {}) {
    const v = typeof vector === 'string' ? vector : Array.from(vector);
    return this.#call({ op: 'vectors.query', store: this.#name, vector: v, options });
  }
  getByIds(ids) {
    return this.#call({ op: 'vectors.get', store: this.#name, ids: [...ids] });
  }
  deleteByIds(ids) {
    return this.#call({ op: 'vectors.delete', store: this.#name, ids: [...ids] });
  }
  describe() {
    return this.#call({ op: 'vectors.describe', store: this.#name });
  }
}

// env.REALTIME: Lyrcloud Realtime WebSocket channels (lyrcloud.json "realtime": "REALTIME").
//   const { url, token } = await env.REALTIME.token({ user: 'ana', channels: ['room-1'], publish: true, presence: true })
//     -> hand both to the browser: new LyrRealtime({ url, token }) from https://www.lyrcloud.com/realtime.js
//   await env.REALTIME.publish('room-1', { text: 'Hello' })  -> { channel, delivered }
//   await env.REALTIME.presence('room-1')                     -> { connections, members: [{ user, info, connections }] }
//   await env.REALTIME.disconnect('ana')                      -> { closed }
export class Realtime {
  #call;
  constructor(call) {
    this.#call = call;
  }
  token(options = {}) {
    return this.#call({ op: 'realtime.token', options });
  }
  publish(channel, data) {
    return this.#call({ op: 'realtime.publish', channel, data });
  }
  presence(channel) {
    return this.#call({ op: 'realtime.presence', channel });
  }
  disconnect(user) {
    return this.#call({ op: 'realtime.disconnect', user: user ?? null });
  }
}

// env.IMAGES: Lyrcloud Images (lyrcloud.json "images": "IMAGES").
//   const image = await env.IMAGES.upload(bytes, { id?, metadata?, private? })  // bytes: ArrayBuffer, typed array or Blob (up to ~4 MB)
//   const image = await env.IMAGES.upload('https://example.com/cat.jpg')        // or fetched from a URL (up to 20 MB)
//     -> { id, width, height, format, urls: { public, thumbnail, ... }, base }   // base + 'w=400,h=300' for any size
//   await env.IMAGES.directUpload({ metadata })  -> { id, uploadURL, fields }      // the browser posts the file there
//   await env.IMAGES.get(id) · list({ cursor }) · update(id, { metadata, private }) · delete(id)
//   await env.IMAGES.signedUrl(id, { variant: 'thumbnail', expiresIn: 3600 })     // for private images
export class Images {
  #call;
  constructor(call) {
    this.#call = call;
  }
  async upload(input, options = {}) {
    if (typeof input === 'string' || input instanceof URL) return this.#call({ op: 'images.upload', url: String(input), options });
    return this.#call({ op: 'images.upload', data: await toBase64(input), options });
  }
  directUpload(options = {}) {
    return this.#call({ op: 'images.direct', options });
  }
  get(id) {
    return this.#call({ op: 'images.get', id });
  }
  list(options = {}) {
    return this.#call({ op: 'images.list', options });
  }
  update(id, changes = {}) {
    return this.#call({ op: 'images.update', id, changes });
  }
  delete(id) {
    return this.#call({ op: 'images.delete', id });
  }
  signedUrl(id, { variant = 'public', expiresIn = 3600 } = {}) {
    return this.#call({ op: 'images.signedUrl', id, variant, expiresIn });
  }
}

// env.CHALLENGE: Lyrcloud Challenge, the bot check for forms (lyrcloud.json "challenge": "CHALLENGE").
//   const form = await request.formData();
//   const check = await env.CHALLENGE.verify(form.get('lyr-challenge-response'))
//     -> { success, 'error-codes': [], hostname, challenge_ts, sitekey }   (each token works once)
export class Challenge {
  #call;
  constructor(call) {
    this.#call = call;
  }
  verify(response) {
    return this.#call({ op: 'challenge.verify', response: response == null ? '' : String(response) });
  }
}

// env.BROWSER: Lyrcloud Browser Rendering (lyrcloud.json "browser": "BROWSER"), a headless Chrome.
//   const png = await env.BROWSER.screenshot({ url: 'https://example.com', fullPage: true })   // -> Uint8Array
//   const pdf = await env.BROWSER.pdf({ html: '<h1>Invoice</h1>', format: 'A4' })              // -> Uint8Array
//   const html = await env.BROWSER.content({ url })                                             // -> string (after scripts ran)
//   const { title } = await env.BROWSER.scrape({ url, selectors: { title: 'h1' } })              // -> { title: [{ text, href? }] }
//   return new Response(pdf, { headers: { 'content-type': 'application/pdf' } })
export class Browser {
  #call;
  constructor(call) {
    this.#call = call;
  }
  async #binary(op, options) {
    const out = await this.#call({ op, options });
    return new Uint8Array(Buffer.from(out.data || '', 'base64'));
  }
  screenshot(options = {}) {
    return this.#binary('browser.screenshot', options);
  }
  pdf(options = {}) {
    return this.#binary('browser.pdf', options);
  }
  async content(options = {}) {
    return (await this.#call({ op: 'browser.content', options })).text;
  }
  async scrape(options = {}) {
    return (await this.#call({ op: 'browser.scrape', options })).result;
  }
}

// env.SIGNUP: start and manage instances of a workflow (lyrcloud.json "workflows": { "SIGNUP": "signup" }).
//   const instance = await env.SIGNUP.create({ params: { email } })   // or { id: 'order-42', params }
//   await instance.status()  -> { id, status, output, error, steps, wakeAt, waitingFor, ... }
//   await env.SIGNUP.get('order-42').sendEvent({ type: 'payment', payload: { amount: 10 } })
//   await env.SIGNUP.get('order-42').terminate()
export class WorkflowInstance {
  #call;
  #workflow;
  constructor(workflow, id, call) {
    this.#workflow = workflow;
    this.#call = call;
    this.id = id;
  }
  status() {
    return this.#call({ op: 'workflow.status', store: this.#workflow, instance: this.id });
  }
  sendEvent(event) {
    return this.#call({ op: 'workflow.event', store: this.#workflow, instance: this.id, event });
  }
  terminate() {
    return this.#call({ op: 'workflow.terminate', store: this.#workflow, instance: this.id });
  }
  resume() {
    return this.#call({ op: 'workflow.resume', store: this.#workflow, instance: this.id });
  }
}
export class Workflow {
  #call;
  #name;
  constructor(name, call) {
    this.#name = name;
    this.#call = call;
  }
  async create(options = {}) {
    const out = await this.#call({ op: 'workflow.create', store: this.#name, options: { id: options.id, params: options.params } });
    return new WorkflowInstance(this.#name, out.id, this.#call);
  }
  get(id) {
    return new WorkflowInstance(this.#name, String(id), this.#call);
  }
}

// Builds `env`: the variables plus one binding object per entry in `bindings` ([{ binding, type, name }]).
// Secrets (set with `lyrcloud secrets set`) come after the variables, so a secret wins over a var of the same name.
export function makeEnv(vars, bindings, call, secrets = {}) {
  const env = { ...vars, ...secrets };
  for (const { binding, type, name } of bindings || []) {
    env[binding] = type === 'kv' ? new KVNamespace(name, call) : type === 'ai' ? new AI(call) : type === 'db' ? new Database(name, call)
      : type === 'queue' ? new Queue(name, call) : type === 'email' ? new Email(call)
      : type === 'vectors' ? new VectorIndex(name, call) : type === 'realtime' ? new Realtime(call) : type === 'images' ? new Images(call) : type === 'browser' ? new Browser(call) : type === 'challenge' ? new Challenge(call)
      : type === 'workflow' ? new Workflow(name, call) : new Bucket(name, call);
  }
  return Object.freeze(env);
}

// In Lambda, bindings invoke the platform function with this function's token.
let lambdaClient;
async function platformCall(request) {
  const { LambdaClient, InvokeCommand } = await import('@aws-sdk/client-lambda');
  lambdaClient ??= new LambdaClient({});
  const res = await lambdaClient.send(new InvokeCommand({
    FunctionName: process.env.LYR_PLATFORM,
    Payload: Buffer.from(JSON.stringify({ ...request, token: process.env.LYR_TOKEN })),
  }));
  const out = JSON.parse(Buffer.from(res.Payload || []).toString('utf8') || '{}');
  if (res.FunctionError || !out.ok) throw new Error(out.error || out.errorMessage || 'Lyrcloud Storage call failed.');
  return out.result;
}

// Built once per cold start. When the function has secrets (LYR_SECRETS isn't "0") they are fetched
// from the platform first; a failure is retried on the next request rather than kept.
let env;
async function envOf() {
  if (env) return env;
  const wantsSecrets = process.env.LYR_SECRETS && process.env.LYR_SECRETS !== '0';
  const secrets = wantsSecrets ? await platformCall({ op: 'secrets.get' }) : {};
  env = makeEnv(JSON.parse(process.env.LYR_VARS || '{}'), JSON.parse(process.env.LYR_BINDINGS || '[]'), platformCall, secrets);
  return env;
}

export function toRequest(event) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(event.headers || {})) {
    if (value !== undefined && value !== null) headers.set(name, String(value));
  }
  if (event.cookies?.length) headers.set('cookie', event.cookies.join('; '));
  const host = headers.get('host') || event.requestContext?.domainName || 'localhost';
  const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
  const method = (event.requestContext?.http?.method || 'GET').toUpperCase();
  const hasBody = event.body !== undefined && event.body !== null && event.body !== '' && method !== 'GET' && method !== 'HEAD';
  const request = new Request(`https://${host}${event.rawPath || '/'}${query}`, {
    method,
    headers,
    body: hasBody ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body) : undefined,
    duplex: 'half',
  });
  // On .lyr addresses only the visitor's IP is known; through the Lyrcloud CDN (a customer's own domain)
  // CloudFront adds the viewer's location. The router drops these headers from anyone else.
  const viewer = (key) => event.headers?.[`cloudfront-viewer-${key}`] || null;
  Object.defineProperty(request, 'geo', {
    value: Object.freeze({ ip: event.requestContext?.http?.sourceIp || null, city: viewer('city'), region: viewer('country-region'), country: viewer('country') }),
    enumerable: true,
  });
  return request;
}

export async function toResult(response) {
  const headers = {};
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') headers[name] = value;
  });
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  const body = Buffer.from(await response.arrayBuffer());
  return {
    statusCode: response.status,
    headers,
    ...(cookies.length ? { cookies } : {}),
    body: body.toString('base64'),
    isBase64Encoded: true,
  };
}

const plain = (statusCode, text) => ({ statusCode, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: text });

// `envOverride` lets `lyrcloud dev` pass bindings backed by local files.
export async function run(mod, event, envOverride) {
  const asset = await serveAsset(event);
  if (asset) return asset;
  if (!mod) return plain(404, 'Not found');
  const app = mod.default ?? mod;
  const fetch = typeof app === 'function' ? app : app?.fetch;
  if (typeof fetch !== 'function') {
    console.error('Your entry file must export default { fetch(request, env, ctx) { ... } }.');
    return plain(500, 'This function has no fetch handler. Export default { fetch(request) { ... } } from your entry file.');
  }
  const pending = [];
  const ctx = {
    waitUntil(promise) {
      pending.push(Promise.resolve(promise).catch((err) => console.error('waitUntil task failed:', err)));
    },
    passThroughOnException() {},
  };
  let response;
  try {
    response = await fetch.call(app, toRequest(event), envOverride || (await envOf()), ctx);
  } catch (err) {
    console.error('Uncaught error in fetch:', err);
    response = null;
  }
  let result;
  if (response instanceof Response) {
    result = await toResult(response);
  } else {
    if (response !== null) console.error('fetch must return a Response, but it returned', typeof response);
    result = plain(500, 'This function failed. Its owner can see why with `lyrcloud logs`.');
  }
  await Promise.all(pending);
  return result;
}

// A cron trigger (lyrcloud.json "crons"): calls the entry file's scheduled(controller, env, ctx).
export async function runScheduled(mod, event, envOverride) {
  const app = mod?.default ?? mod;
  const scheduled = app?.scheduled;
  if (typeof scheduled !== 'function') {
    console.error(`Cron ${event.cron} fired, but your entry file has no scheduled handler. Export default { scheduled(controller, env, ctx) { ... } }.`);
    return { ok: false };
  }
  const pending = [];
  const ctx = { waitUntil(promise) { pending.push(Promise.resolve(promise).catch((err) => console.error('waitUntil task failed:', err))); } };
  const controller = Object.freeze({ type: 'scheduled', cron: event.cron, scheduledTime: Date.now(), noRetry() {} });
  try {
    await scheduled.call(app, controller, envOverride || (await envOf()), ctx);
  } catch (err) {
    console.error(`Uncaught error in scheduled (${event.cron}):`, err);
    await Promise.all(pending);
    return { ok: false };
  }
  await Promise.all(pending);
  return { ok: true };
}

// A queue delivery (lyrcloud.json "queues.consumers"): calls the entry file's queue(batch, env, ctx).
// Messages are acknowledged when queue() returns, unless retried; if it throws, every message not yet
// acknowledged is retried. Retries and dead-lettering go through the platform (`call`).
export async function runQueue(mod, event, envOverride, call = platformCall) {
  const app = mod?.default ?? mod;
  const consume = app?.queue;
  const states = new Map(); // id -> { retry: true, delaySeconds } | { ack: true }
  const decodeBody = (m) => (m.contentType === 'bytes' ? (() => { const b = Buffer.from(m.body || '', 'base64'); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); })() : m.body);
  const messages = (event.messages || []).map((m) => Object.freeze({
    id: m.id, body: decodeBody(m), timestamp: new Date(m.timestamp), attempts: m.attempts,
    ack() { if (!states.has(m.id)) states.set(m.id, { ack: true }); },
    retry(options = {}) { if (!states.has(m.id)) states.set(m.id, { retry: true, delaySeconds: options.delaySeconds }); },
  }));
  const batch = Object.freeze({
    queue: event.queue, messages,
    ackAll() { for (const m of messages) m.ack(); },
    retryAll(options = {}) { for (const m of messages) m.retry(options); },
  });
  let failure = null;
  if (typeof consume !== 'function') {
    failure = 'This function has no queue handler. Export default { queue(batch, env, ctx) { ... } }.';
    console.error(`Queue ${event.queue}: ${failure}`);
  } else {
    const pending = [];
    const ctx = { waitUntil(promise) { pending.push(Promise.resolve(promise).catch((err) => console.error('waitUntil task failed:', err))); } };
    try {
      await consume.call(app, batch, envOverride || (await envOf()), ctx);
    } catch (err) {
      console.error(`Uncaught error in queue (${event.queue}):`, err);
      failure = String(err?.stack || err).slice(0, 500);
    }
    await Promise.all(pending);
  }
  const items = [];
  for (const m of event.messages || []) {
    const state = states.get(m.id);
    if (state?.retry) items.push({ message: m, delaySeconds: state.delaySeconds, error: 'Retried by the queue handler' });
    else if (failure && !state?.ack) items.push({ message: m, error: failure });
  }
  if (items.length) await call({ op: 'queue.retry', store: event.queue, items });
  return { ok: !failure, acked: (event.messages || []).length - items.length, retried: items.length };
}

// ---------------------------------------------------------------- workflows

// A workflow run (lyrcloud.json "workflows"): calls the entry file's workflows[name](event, step, env).
// Every step's result is saved by the platform. A run replays the code from the top: finished steps
// return their saved results, and the first unfinished one runs. Sleeping, waiting for an event, retrying
// a step after a delay, or running long (over RUN_BUDGET_MS) stops the run; the platform starts a fresh one
// when it's time. The same rules live in api/functions/workflows.mjs.
const WF_RUN_BUDGET_MS = 12_000;
const WF_INLINE_SLEEP_MS = 3_000;
const WF_DEFAULT_WAIT_MS = 24 * 3_600_000;
const WF_UNITS = { ms: 1, millisecond: 1, second: 1_000, sec: 1_000, s: 1_000, minute: 60_000, min: 60_000, m: 60_000, hour: 3_600_000, h: 3_600_000, day: 86_400_000, d: 86_400_000, week: 604_800_000, w: 604_800_000 };
export function workflowDuration(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  const match = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+)\s*$/i.exec(String(value ?? ''));
  if (!match) return null;
  const word = match[2].toLowerCase();
  const unit = WF_UNITS[word] ?? (word.endsWith('s') ? WF_UNITS[word.slice(0, -1)] : undefined);
  return unit ? Number(match[1]) * unit : null;
}
class WorkflowSuspend extends Error {
  constructor(outcome) {
    super('The workflow is pausing here and will continue later.');
    this.outcome = outcome;
  }
}
const asJson = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value) ?? 'null'));

export async function runWorkflow(mod, event, envOverride, call = platformCall) {
  const started = Date.now();
  const { workflow, instance, version } = event;
  const state = await call({ op: 'workflow.load', store: workflow, instance, version });
  if (state.stale) return { ok: true, stale: true };
  const updates = {};
  const consumed = [];
  const commit = (outcome) => call({ op: 'workflow.commit', store: workflow, workflow, instance, version, steps: updates, consumed, outcome });
  const app = mod?.default ?? mod;
  const body = app?.workflows?.[workflow];
  if (typeof body !== 'function') {
    const error = mod ? `This function has no workflows.${workflow}. Export default { workflows: { ${JSON.stringify(workflow)}: async (event, step, env) => { ... } } }.` : 'This function’s entry file couldn’t load. See lyrcloud logs.';
    console.error(`Workflow ${workflow}: ${error}`);
    await commit({ kind: 'errored', error });
    return { ok: false };
  }
  const steps = state.steps || {};
  const events = [...(state.events || [])].sort((a, b) => a.key.localeCompare(b.key));
  const seen = new Map();
  let suspended = null;
  const keyOf = (name) => {
    if (typeof name !== 'string' || !name || name.length > 200) throw new Error('Step names must be 1–200 characters.');
    const n = (seen.get(name) || 0) + 1;
    seen.set(name, n);
    return n === 1 ? name : `${name}#${n}`;
  };
  const record = (key, rec) => {
    const full = { ...rec, at: new Date().toISOString() };
    steps[key] = full;
    updates[key] = full;
  };
  const suspend = (outcome) => {
    suspended ??= outcome;
    throw new WorkflowSuspend(suspended);
  };
  const stillSuspended = () => {
    if (suspended) throw new WorkflowSuspend(suspended);
  };
  const stepError = (name, message) => Object.assign(new Error(message), { name: 'WorkflowStepError', step: name });

  const step = Object.freeze({
    // step.do(name, [{ retries: { limit, delay, backoff }, timeout }], async ({ attempt }) => result)
    async do(name, a, b) {
      stillSuspended();
      const fn = typeof a === 'function' ? a : b;
      const config = typeof a === 'function' ? {} : a || {};
      if (typeof fn !== 'function') throw new Error('step.do(name, [config], fn) needs a function.');
      const key = keyOf(name);
      const rec = steps[key];
      if (rec?.done) {
        if (rec.error !== undefined && rec.error !== null) throw stepError(name, rec.error);
        return rec.result;
      }
      if (rec?.retryAt && rec.retryAt > Date.now() + 500) suspend({ kind: 'sleep', until: rec.retryAt });
      if (Date.now() - started > WF_RUN_BUDGET_MS) suspend({ kind: 'continue' });
      const r = config.retries || {};
      const limit = r.limit === undefined ? 3 : Number(r.limit);
      const delay = r.delay === undefined ? 10_000 : workflowDuration(r.delay) ?? 10_000;
      const backoff = r.backoff || 'exponential';
      const timeout = config.timeout === undefined ? null : workflowDuration(config.timeout);
      const attempt = (rec?.attempts || 0) + 1;
      try {
        let work = Promise.resolve(fn({ attempt }));
        if (timeout) {
          let timer;
          work = Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Step ${name} took longer than ${timeout} ms.`)), timeout); })]).finally(() => clearTimeout(timer));
        }
        const result = asJson(await work);
        stillSuspended();
        record(key, { done: true, result, attempts: attempt });
        return result;
      } catch (err) {
        if (err instanceof WorkflowSuspend) throw err;
        const message = String(err?.message || err).slice(0, 1000);
        console.error(`Workflow ${workflow} step ${name} failed (attempt ${attempt}):`, err);
        if (err?.name === 'NonRetryableError' || attempt > limit) {
          record(key, { done: true, error: message, attempts: attempt });
          throw stepError(name, message);
        }
        const wait = Math.min(86_400_000, backoff === 'constant' ? delay : backoff === 'linear' ? delay * attempt : delay * 2 ** (attempt - 1));
        const retryAt = Date.now() + wait;
        record(key, { done: false, attempts: attempt, lastError: message, retryAt });
        return suspend({ kind: 'sleep', until: retryAt });
      }
    },
    // step.sleep(name, '1 hour' | ms)
    async sleep(name, duration) {
      stillSuspended();
      const key = keyOf(name);
      const rec = steps[key];
      if (rec?.done) return;
      if (rec?.until) {
        if (rec.until <= Date.now() + 500) return record(key, { done: true });
        return suspend({ kind: 'sleep', until: rec.until });
      }
      const ms = workflowDuration(duration);
      if (ms === null || ms > 365 * 86_400_000) throw new Error('step.sleep needs a duration up to a year, such as "10 minutes".');
      if (ms <= WF_INLINE_SLEEP_MS) {
        await new Promise((resolve) => setTimeout(resolve, ms));
        return record(key, { done: true });
      }
      const until = Date.now() + ms;
      record(key, { done: false, until });
      return suspend({ kind: 'sleep', until });
    },
    // step.sleepUntil(name, Date | ISO string | ms since 1970)
    async sleepUntil(name, when) {
      const at = when instanceof Date ? when.getTime() : typeof when === 'string' ? Date.parse(when) : Number(when);
      if (!Number.isFinite(at)) throw new Error('step.sleepUntil needs a Date, an ISO time or a timestamp.');
      return step.sleep(name, Math.max(0, at - Date.now()));
    },
    // step.waitForEvent(name, { type, timeout: '24 hours' }) -> { type, payload, timestamp }
    async waitForEvent(name, options = {}) {
      stillSuspended();
      const type = options.type;
      if (typeof type !== 'string' || !type) throw new Error('step.waitForEvent(name, { type }) needs the event type to wait for.');
      const key = keyOf(name);
      const rec = steps[key];
      if (rec?.done) {
        if (rec.error !== undefined && rec.error !== null) throw stepError(name, rec.error);
        return rec.result;
      }
      const index = events.findIndex((e) => e.type === type);
      if (index >= 0) {
        const [e] = events.splice(index, 1);
        consumed.push(e.key);
        const result = { type: e.type, payload: e.payload ?? null, timestamp: e.at };
        record(key, { done: true, result, attempts: 1 });
        return result;
      }
      if (rec?.timeoutAt) {
        if (rec.timeoutAt <= Date.now() + 500) {
          const message = `Timed out waiting for a ${type} event.`;
          record(key, { done: true, error: message, attempts: 1 });
          throw stepError(name, message);
        }
        return suspend({ kind: 'wait', type, until: rec.timeoutAt });
      }
      const ms = options.timeout === undefined ? WF_DEFAULT_WAIT_MS : workflowDuration(options.timeout);
      if (ms === null || ms > 365 * 86_400_000) throw new Error('waitForEvent timeout must be a duration up to a year, such as "7 days".');
      const timeoutAt = Date.now() + ms;
      record(key, { done: false, waiting: type, timeoutAt });
      return suspend({ kind: 'wait', type, until: timeoutAt });
    },
  });

  const workflowEvent = Object.freeze({ payload: state.params ?? null, instanceId: instance, timestamp: new Date(state.createdAt || Date.now()) });
  let outcome;
  try {
    const output = await body.call(app, workflowEvent, step, envOverride || (await envOf()));
    outcome = suspended || { kind: 'complete', output: asJson(output) };
  } catch (err) {
    if (!suspended) console.error(`Workflow ${workflow} (${instance}) failed:`, err);
    outcome = suspended || { kind: 'errored', error: String(err?.message || err).slice(0, 2000) };
  }
  await commit(outcome);
  return { ok: true, outcome: outcome.kind };
}

export const handler = async (event) => {
  let mod;
  try {
    mod = await load();
  } catch (err) {
    loaded = undefined;
    console.error('Couldn’t load your entry file:', err);
    // Queue messages aren't dropped: they go through retries to the dead-letter list.
    if (event?.lyrcloud === 'queue') return runQueue(null, event);
    if (event?.lyrcloud === 'workflow') return runWorkflow(null, event);
    return plain(500, 'This function couldn’t start. Its owner can see why with `lyrcloud logs`.');
  }
  if (event?.lyrcloud === 'scheduled') return runScheduled(mod, event);
  if (event?.lyrcloud === 'queue') return runQueue(mod, event);
  if (event?.lyrcloud === 'workflow') return runWorkflow(mod, event);
  return run(mod, event);
};
