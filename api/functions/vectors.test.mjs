import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { awsIndexName, cleanIndexSpec, cleanQuery, cleanVectors, indexNameError, scoreOf, vectorLimitsFor } from './vectors.mjs';
import { createVectorService } from './vector-service.mjs';
import { makeEnv } from './runtime.mjs';
import { cleanBindings } from './storage.mjs';

test('index names and specs', () => {
  assert.equal(indexNameError('docs'), null);
  assert.ok(indexNameError('d'));
  assert.ok(indexNameError('Docs'));
  assert.ok(indexNameError('a--b'));
  assert.notEqual(awsIndexName('u1', 'docs'), awsIndexName('u2', 'docs'));
  assert.match(awsIndexName('u1', 'docs'), /^v[0-9a-f]{40}$/);
  assert.deepEqual(cleanIndexSpec({ dimensions: 3 }), [{ dimensions: 3, metric: 'cosine', model: null }, null]);
  assert.deepEqual(cleanIndexSpec({ model: 'titan-embed-v2' })[0], { dimensions: 1024, metric: 'cosine', model: 'titan-embed-v2' });
  assert.deepEqual(cleanIndexSpec({ model: 'titan-embed-v2', dimensions: 256 })[0].dimensions, 256);
  assert.ok(cleanIndexSpec({ model: 'titan-embed-v2', dimensions: 300 })[1]);
  assert.ok(cleanIndexSpec({})[1], 'dimensions or a model is needed');
  assert.ok(cleanIndexSpec({ dimensions: 5000 })[1]);
  assert.ok(cleanIndexSpec({ dimensions: 3, metric: 'dot' })[1]);
  assert.ok(cleanIndexSpec({ model: 'gpt' })[1]);
  assert.equal(vectorLimitsFor('scale').indexes, 20);
});

test('vectors and queries are checked', () => {
  const plain = { dimensions: 2, model: null };
  const withModel = { dimensions: 2, model: 'titan-embed-v2' };
  assert.deepEqual(cleanVectors([{ id: 'a', values: [1, 2], metadata: { t: 'x', n: 1, tags: ['a'] } }], plain)[0], [{ id: 'a', values: [1, 2], metadata: { t: 'x', n: 1, tags: ['a'] } }]);
  assert.ok(cleanVectors([{ id: 'a', values: [1] }], plain)[1], 'wrong size');
  assert.ok(cleanVectors([{ id: 'a', values: [1, NaN] }], plain)[1]);
  assert.ok(cleanVectors([{ id: 'a', values: [1, 2] }, { id: 'a', values: [1, 2] }], plain)[1], 'duplicate ids');
  assert.ok(cleanVectors([{ id: 'a', text: 'hi' }], plain)[1], 'text needs a model');
  assert.deepEqual(cleanVectors([{ id: 'a', text: 'hi' }], withModel)[0], [{ id: 'a', text: 'hi', metadata: { text: 'hi' } }]);
  assert.ok(cleanVectors([{ id: 'a', values: [1, 2], metadata: { o: { nested: 1 } } }], plain)[1]);
  assert.ok(cleanVectors([], plain)[1]);
  assert.deepEqual(cleanQuery({}), [{ topK: 5, filter: null, returnMetadata: true }, null]);
  assert.ok(cleanQuery({ topK: 101 })[1]);
  assert.ok(cleanQuery({ filter: [] })[1]);
  assert.equal(scoreOf(0.25, 'cosine'), 0.75);
  assert.equal(scoreOf(2, 'euclidean'), -2);
});

test('env.VECTORS binding', async () => {
  assert.deepEqual(cleanBindings({ vectors: { VECTORS: 'docs' } })[0], [{ binding: 'VECTORS', type: 'vectors', name: 'docs' }]);
  assert.ok(cleanBindings({ vectors: { VECTORS: 'X' } })[1]);
  const calls = [];
  const env = makeEnv({}, [{ binding: 'VECTORS', type: 'vectors', name: 'docs' }], async (r) => { calls.push(r); return {}; });
  await env.VECTORS.upsert([{ id: 'a', values: [1, 2] }]);
  await env.VECTORS.query(new Float32Array([1, 2]), { topK: 3 });
  await env.VECTORS.query('hello');
  await env.VECTORS.deleteByIds(['a']);
  assert.deepEqual(calls.map((c) => c.op), ['vectors.upsert', 'vectors.query', 'vectors.query', 'vectors.delete']);
  assert.deepEqual(calls[1].vector, [1, 2]);
  assert.equal(calls[2].vector, 'hello');
});

// ---------------------------------------------------------------- the service, with DynamoDB, S3 Vectors and embeddings faked

let rows;
let indexes; // awsName -> Map(id -> { values, metadata })
let embedded;
const key = (k) => `${k.pk}|${k.sk}`;
const ddb = {
  async send(command) {
    const name = command.constructor.name;
    const input = command.input;
    if (name === 'GetCommand') return { Item: structuredClone(rows.get(key(input.Key))) };
    if (name === 'PutCommand') { rows.set(key(input.Item), structuredClone(input.Item)); return {}; }
    if (name === 'DeleteCommand') { rows.delete(key(input.Key)); return {}; }
    if (name === 'QueryCommand') return { Items: [...rows.values()].filter((r) => r.pk === input.ExpressionAttributeValues[':pk']) };
    if (name === 'UpdateCommand') {
      const item = rows.get(key(input.Key)) || { ...input.Key };
      const field = /ADD (\w+)/.exec(input.UpdateExpression)[1];
      if (item[field] !== undefined && !(item[field] <= input.ExpressionAttributeValues[':room'])) throw Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
      item[field] = (item[field] || 0) + input.ExpressionAttributeValues[':n'];
      rows.set(key(input.Key), item);
      return {};
    }
    throw new Error(`unexpected ${name}`);
  },
};
const engine = {
  async createIndex(name, spec, nonFilterable) { indexes.set(name, { spec, nonFilterable, vectors: new Map() }); },
  async deleteIndex(name) { indexes.delete(name); },
  async put(name, vectors) { for (const v of vectors) indexes.get(name).vectors.set(v.id, v); },
  async query(name, values, { topK, returnMetadata }) {
    const dist = (a) => 1 - a.reduce((s, x, i) => s + x * values[i], 0);
    return [...indexes.get(name).vectors.values()].map((v) => ({ id: v.id, distance: dist(v.values), metadata: returnMetadata ? v.metadata : null }))
      .sort((a, b) => a.distance - b.distance).slice(0, topK);
  },
  async get(name, ids) { return ids.map((id) => indexes.get(name).vectors.get(id)).filter(Boolean).map((v) => ({ id: v.id, metadata: v.metadata })); },
  async remove(name, ids) { for (const id of ids) indexes.get(name).vectors.delete(id); },
};
// A pretend embedding: "cat…" points one way, everything else the other.
const embed = async (owner, model, texts, { dimensions }) => {
  embedded.push({ owner, model, texts, dimensions });
  return { data: texts.map((t) => (t.startsWith('cat') ? [1, 0] : [0, 1])) };
};
let plan;
const service = createVectorService({ ddb, engine, dataTable: 'data', planOf: async () => plan, embed });
beforeEach(() => {
  rows = new Map();
  indexes = new Map();
  embedded = [];
  plan = 'launch';
});

test('indexes: create, text in and out, filters on the owner, delete', async () => {
  const docs = await service.createIndex('u1', 'docs', { model: 'titan-embed-v2', dimensions: 256 }, 'launch');
  assert.equal(docs.dimensions, 256);
  assert.deepEqual(indexes.get(docs.awsName).nonFilterable, ['text'], 'text is stored, not filtered on');
  assert.equal((await service.createIndex('u1', 'docs', { model: 'titan-embed-v2', dimensions: 256 }, 'launch')).awsName, docs.awsName, 'same spec is fine');
  await assert.rejects(service.createIndex('u1', 'docs', { dimensions: 3 }, 'launch'), /already exists/);

  // Two-dimensional fake embeddings, so make the index match.
  rows.get(`vindex#u1|docs`).dimensions = 2;
  const out = await service.upsert('u1', 'docs', [{ id: 'c1', text: 'cats purr', metadata: { kind: 'pet' } }, { id: 'd1', text: 'dogs bark' }]);
  assert.deepEqual(out, { count: 2, ids: ['c1', 'd1'] });
  assert.equal(embedded[0].model, 'titan-embed-v2');
  const found = await service.query('u1', 'docs', 'cat food', { topK: 1 });
  assert.deepEqual(found.matches, [{ id: 'c1', score: 1, metadata: { kind: 'pet', text: 'cats purr' } }]);
  await assert.rejects(service.query('u1', 'docs', [1, 2, 3]), /2 numbers/);
  await assert.rejects(service.query('u2', 'docs', 'cat'), /no vector index/, 'another owner can’t reach it');
  assert.deepEqual((await service.getByIds('u1', 'docs', ['d1'])).map((v) => v.id), ['d1']);
  await service.deleteByIds('u1', 'docs', ['d1']);
  assert.deepEqual((await service.query('u1', 'docs', 'dog')).matches.map((m) => m.id), ['c1']);

  // env.VECTORS ops through perform().
  assert.equal((await service.perform('u1', { op: 'vectors.describe', store: 'docs' })).model, 'titan-embed-v2');
  await service.deleteIndex('u1', 'docs');
  assert.equal(indexes.size, 0);
  await assert.rejects(service.query('u1', 'docs', 'x'), /no vector index/);
});

test('indexes: plan limits on indexes, writes and queries', async () => {
  await service.createIndex('u1', 'one', { dimensions: 2 }, 'launch');
  await service.createIndex('u1', 'two', { dimensions: 2 }, 'launch');
  await assert.rejects(service.createIndex('u1', 'three', { dimensions: 2 }, 'launch'), /includes 2 vector indexes/);
  await assert.rejects(service.upsert('u1', 'one', [{ id: 'a', text: 'hi' }]), /no embedding model/);
  const month = new Date().toISOString().slice(0, 7);
  rows.set(`vusage#u1|${month}`, { pk: 'vusage#u1', sk: month, writes: 200_000, queries: 200_000 });
  await assert.rejects(service.upsert('u1', 'one', [{ id: 'a', values: [1, 0] }]), /writes for this month are used up/);
  await assert.rejects(service.query('u1', 'one', [1, 0]), /queries for this month are used up/);
  plan = 'scale';
  assert.equal((await service.upsert('u1', 'one', [{ id: 'a', values: [1, 0] }])).count, 1);
});
