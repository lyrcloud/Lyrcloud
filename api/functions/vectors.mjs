// Lyrcloud Vector search: the pure rules (index names, plan limits, vectors, queries). vector-service.mjs does
// the work on Amazon S3 Vectors (vector-engine.mjs): one vector bucket for Lyrcloud, one S3 index per customer
// index, named from a hash of owner and name so customers never see or reach each other's. An index can
// carry an embedding model, so functions can store and search plain text (embedded through the AI Gateway).
import { createHash } from 'node:crypto';

export const VECTOR_LIMITS = {
  launch: { indexes: 2, writes: 200_000, queries: 200_000 },
  scale: { indexes: 20, writes: 5_000_000, queries: 5_000_000 },
  enterprise: { indexes: 100, writes: 50_000_000, queries: 50_000_000 },
};
export const vectorLimitsFor = (plan) => VECTOR_LIMITS[plan] ?? VECTOR_LIMITS.launch;

export const MAX_DIMENSIONS = 4096;
export const MAX_UPSERT = 200; // per call; 1,024 numbers each stays well inside Lambda's payload
export const MAX_TOP_K = 100;
export const MAX_ID_CHARS = 512;
export const MAX_METADATA_BYTES = 30 * 1024; // S3 Vectors allows 40 KB, 2 KB of it filterable
export const MAX_TEXT_CHARS = 20_000;
export const METRICS = ['cosine', 'euclidean'];
// Models an index can embed text with (the AI Gateway's), and their sizes.
export const EMBED_MODELS = { 'titan-embed-v2': [256, 512, 1024] };
// Metadata keys stored but not used in filters (so they can be large).
export const TEXT_KEY = 'text';

const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;
export const indexNameError = (name) => (typeof name === 'string' && NAME_RE.test(name) && !name.includes('--')
  ? null
  : 'Index names use 3–63 lowercase letters, digits and hyphens.');

// The S3 index name for a customer's index: never guessable, never shared.
export const awsIndexName = (owner, name) => `v${createHash('sha256').update(`${owner}/${name}`).digest('hex').slice(0, 40)}`;

// PUT /vectors/{name} { dimensions?, metric?, model? } -> [spec, null] or [null, problem].
// With a model, dimensions default to the model's largest size.
export function cleanIndexSpec(body = {}) {
  const metric = body.metric ?? 'cosine';
  if (!METRICS.includes(metric)) return [null, 'metric must be cosine or euclidean.'];
  const model = body.model ?? null;
  if (model !== null && !EMBED_MODELS[model]) return [null, `model must be one of: ${Object.keys(EMBED_MODELS).join(', ')} (or leave it out and send your own vectors).`];
  const dimensions = body.dimensions ?? (model ? Math.max(...EMBED_MODELS[model]) : undefined);
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > MAX_DIMENSIONS) return [null, `dimensions must be a whole number from 1 to ${MAX_DIMENSIONS}.`];
  if (model && !EMBED_MODELS[model].includes(dimensions)) return [null, `${model} makes vectors of ${EMBED_MODELS[model].join(', ')} dimensions.`];
  return [{ dimensions, metric, model }, null];
}

function metadataError(metadata) {
  if (metadata === undefined || metadata === null) return null;
  if (typeof metadata !== 'object' || Array.isArray(metadata)) return 'metadata must be an object such as { "title": "…" }.';
  for (const [key, value] of Object.entries(metadata)) {
    const ok = ['string', 'number', 'boolean'].includes(typeof value)
      || (Array.isArray(value) && value.every((v) => ['string', 'number', 'boolean'].includes(typeof v)));
    if (!ok) return `metadata.${key} must be text, a number, true/false or a list of those.`;
  }
  if (Buffer.byteLength(JSON.stringify(metadata)) > MAX_METADATA_BYTES) return `metadata can be at most ${MAX_METADATA_BYTES / 1024} KB per vector.`;
  return null;
}

// [{ id, values?, text?, metadata? }] -> [items, null] or [null, problem]. `text` needs an index with a
// model; its embedding is filled in later, and the text is kept in metadata.text.
export function cleanVectors(list, index) {
  if (!Array.isArray(list) || !list.length) return [null, 'Send at least one vector, as [{ id, values, metadata? }].'];
  if (list.length > MAX_UPSERT) return [null, `Send at most ${MAX_UPSERT} vectors at once.`];
  const seen = new Set();
  const out = [];
  for (const v of list) {
    const id = v?.id;
    if (typeof id !== 'string' || !id || id.length > MAX_ID_CHARS) return [null, `Each vector needs an "id" of 1–${MAX_ID_CHARS} characters.`];
    if (seen.has(id)) return [null, `${id} is in the list twice.`];
    seen.add(id);
    const problem = metadataError(v.metadata);
    if (problem) return [null, `${id}: ${problem}`];
    const metadata = { ...(v.metadata || {}) };
    if (typeof v.text === 'string') {
      if (!index.model) return [null, 'This index has no embedding model, so send "values" (numbers), not "text". Create the index with --model titan-embed-v2 to store text.'];
      if (!v.text.trim() || v.text.length > MAX_TEXT_CHARS) return [null, `${id}: text must be 1–${MAX_TEXT_CHARS} characters.`];
      metadata[TEXT_KEY] = v.text;
      out.push({ id, text: v.text, metadata });
      continue;
    }
    if (!Array.isArray(v.values) || v.values.length !== index.dimensions || !v.values.every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return [null, `${id}: "values" must be ${index.dimensions} numbers${index.model ? ' (or send "text")' : ''}.`];
    }
    out.push({ id, values: v.values, metadata });
  }
  return [out, null];
}

// Query options -> [{ topK, filter, returnMetadata, returnValues }, null] or [null, problem].
export function cleanQuery(options = {}) {
  const topK = options.topK ?? 5;
  if (!Number.isInteger(topK) || topK < 1 || topK > MAX_TOP_K) return [null, `topK must be from 1 to ${MAX_TOP_K}.`];
  const filter = options.filter ?? null;
  if (filter !== null && (typeof filter !== 'object' || Array.isArray(filter))) return [null, 'filter must be an object such as { "genre": "news" } or { "year": { "$gte": 2020 } }.'];
  if (filter && Buffer.byteLength(JSON.stringify(filter)) > 4096) return [null, 'filter is too large.'];
  const returnMetadata = options.returnMetadata !== false && options.returnMetadata !== 'none';
  return [{ topK, filter, returnMetadata }, null];
}

// cosine distance -> similarity score (1 is identical); euclidean scores are the negated distance.
export const scoreOf = (distance, metric) => (metric === 'cosine' ? 1 - distance : -distance);

export const indexKey = (owner, name) => ({ pk: `vindex#${owner}`, sk: name });
export const indexesPk = (owner) => `vindex#${owner}`;
export const vectorUsageKey = (owner, month) => ({ pk: `vusage#${owner}`, sk: month });
