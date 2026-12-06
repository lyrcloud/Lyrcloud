// Lyrcloud Vector search (rules in vectors.mjs): indexes per owner, upserts and queries on S3 Vectors, and
// text in, text out for indexes with an embedding model. Used by the API (/vectors routes) and by the
// platform function (env.VECTORS in Edge Functions), through performAny.
//
// Data table rows:
//   vindex#<owner>   sk <name>   { awsName, dimensions, metric, model, createdAt, writes, queries }
//   vusage#<owner>   sk <month>  { writes, queries } for the plan's monthly allowance
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  awsIndexName, cleanIndexSpec, cleanQuery, cleanVectors, indexesPk, indexKey, indexNameError, MAX_UPSERT, scoreOf, TEXT_KEY,
  vectorLimitsFor, vectorUsageKey,
} from './vectors.mjs';
import { StorageError } from './storage.mjs';

const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);

// deps: { ddb, engine, dataTable, planOf: async (owner) => plan, embed: async (owner, model, texts, { dimensions }) => { data } }
export function createVectorService(deps) {
  const T = () => deps.dataTable;
  const get = async (Key) => (await deps.ddb.send(new GetCommand({ TableName: T(), Key }))).Item;

  async function listIndexes(owner) {
    const { Items = [] } = await deps.ddb.send(new QueryCommand({ TableName: T(), KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': indexesPk(owner) } }));
    return Items.sort((a, b) => a.sk.localeCompare(b.sk));
  }

  async function indexOf(owner, name) {
    const problem = indexNameError(name);
    if (problem) throw new StorageError(400, problem);
    const row = await get(indexKey(owner, name));
    if (!row) throw new StorageError(404, `You have no vector index called ${name}. Create it with lyrcloud vectors create ${name}.`);
    return row;
  }

  // Counts `n` writes or queries against the month's allowance, or refuses.
  async function meter(owner, field, n) {
    const limit = vectorLimitsFor(await deps.planOf(owner))[field];
    try {
      await deps.ddb.send(new UpdateCommand({
        TableName: T(), Key: vectorUsageKey(owner, monthOf()), UpdateExpression: `ADD ${field} :n`,
        ConditionExpression: `attribute_not_exists(${field}) OR ${field} <= :room`, ExpressionAttributeValues: { ':n': n, ':room': limit - n },
      }));
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') {
        throw new StorageError(429, `Your plan’s ${limit.toLocaleString('en-US')} vector ${field} for this month are used up. Upgrade your plan for more.`);
      }
      throw err;
    }
  }

  async function embedTexts(owner, index, texts) {
    const out = await deps.embed(owner, index.model, texts, { dimensions: index.dimensions });
    return out.data;
  }

  // ---------------------------------------------------------------- operations

  async function createIndex(owner, name, body, plan) {
    const problem = indexNameError(name);
    if (problem) throw new StorageError(400, problem);
    const [spec, specProblem] = cleanIndexSpec(body);
    if (specProblem) throw new StorageError(400, specProblem);
    const existing = await get(indexKey(owner, name));
    if (existing) {
      if (existing.dimensions !== spec.dimensions || existing.metric !== spec.metric || (existing.model || null) !== spec.model) {
        throw new StorageError(409, `${name} already exists with ${existing.dimensions} dimensions (${existing.metric}${existing.model ? `, ${existing.model}` : ''}). Delete it first to change that.`);
      }
      return existing;
    }
    const limit = vectorLimitsFor(plan).indexes;
    if ((await listIndexes(owner)).length >= limit) throw new StorageError(403, `Your plan includes ${limit} vector indexes. Delete one, or upgrade your plan.`);
    const awsName = awsIndexName(owner, name);
    await deps.engine.createIndex(awsName, spec, [TEXT_KEY]);
    const row = { ...indexKey(owner, name), name, awsName, ...spec, createdAt: new Date().toISOString() };
    await deps.ddb.send(new PutCommand({ TableName: T(), Item: row }));
    return row;
  }

  async function deleteIndex(owner, name) {
    const index = await indexOf(owner, name);
    await deps.engine.deleteIndex(index.awsName);
    await deps.ddb.send(new DeleteCommand({ TableName: T(), Key: indexKey(owner, name) }));
  }

  async function upsert(owner, name, list) {
    const index = await indexOf(owner, name);
    const [items, problem] = cleanVectors(list, index);
    if (problem) throw new StorageError(400, problem);
    await meter(owner, 'writes', items.length);
    const texts = items.filter((v) => v.text !== undefined);
    if (texts.length) {
      // The AI Gateway embeds at most 32 texts a call.
      for (let i = 0; i < texts.length; i += 32) {
        const chunk = texts.slice(i, i + 32);
        const data = await embedTexts(owner, index, chunk.map((v) => v.text));
        chunk.forEach((v, j) => { v.values = data[j]; });
      }
    }
    await deps.engine.put(index.awsName, items.map(({ id, values, metadata }) => ({ id, values, metadata })));
    return { count: items.length, ids: items.map((v) => v.id) };
  }

  // `vector`: numbers, or text for an index with a model.
  async function query(owner, name, vector, options = {}) {
    const index = await indexOf(owner, name);
    const [opts, problem] = cleanQuery(options);
    if (problem) throw new StorageError(400, problem);
    let values = vector;
    if (typeof vector === 'string') {
      if (!index.model) throw new StorageError(400, 'This index has no embedding model, so query it with a vector (numbers), not text.');
      if (!vector.trim()) throw new StorageError(400, 'Send some text to search for.');
      [values] = await embedTexts(owner, index, [vector.slice(0, 20_000)]);
    }
    if (!Array.isArray(values) || values.length !== index.dimensions || !values.every((n) => typeof n === 'number' && Number.isFinite(n))) {
      throw new StorageError(400, `Query with ${index.dimensions} numbers${index.model ? ' or with text' : ''}.`);
    }
    await meter(owner, 'queries', 1);
    const found = await deps.engine.query(index.awsName, values, opts);
    return {
      matches: found.map((m) => ({ id: m.id, score: Math.round(scoreOf(m.distance, index.metric) * 1e6) / 1e6, ...(opts.returnMetadata ? { metadata: m.metadata } : {}) })),
      count: found.length,
    };
  }

  async function getByIds(owner, name, ids, returnValues = false) {
    const index = await indexOf(owner, name);
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_UPSERT || !ids.every((id) => typeof id === 'string' && id)) throw new StorageError(400, `Send 1–${MAX_UPSERT} ids.`);
    return deps.engine.get(index.awsName, ids, returnValues === true);
  }

  async function deleteByIds(owner, name, ids) {
    const index = await indexOf(owner, name);
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_UPSERT || !ids.every((id) => typeof id === 'string' && id)) throw new StorageError(400, `Send 1–${MAX_UPSERT} ids.`);
    await deps.engine.remove(index.awsName, ids);
    return { count: ids.length, ids };
  }

  const publicIndex = (row) => ({ name: row.sk, dimensions: row.dimensions, metric: row.metric, model: row.model || null, createdAt: row.createdAt });

  // env.VECTORS ops from the platform function.
  async function perform(owner, request) {
    const { op, store } = request;
    if (op === 'vectors.upsert') return upsert(owner, store, request.vectors);
    if (op === 'vectors.query') return query(owner, store, request.vector, request.options || {});
    if (op === 'vectors.get') return getByIds(owner, store, request.ids, request.returnValues);
    if (op === 'vectors.delete') return deleteByIds(owner, store, request.ids);
    if (op === 'vectors.describe') return publicIndex(await indexOf(owner, store));
    throw new StorageError(400, `Unknown vectors operation ${op}.`);
  }

  // ---------------------------------------------------------------- API routes

  async function routes(event, method, path, who, { json, error, parseJson }) {
    if (!T()) return error(503, 'Vector search isn’t switched on yet.');
    const owner = who.userId;
    if (path === '/vectors' && method === 'GET') {
      const usage = await get(vectorUsageKey(owner, monthOf()));
      return json(200, {
        indexes: (await listIndexes(owner)).map(publicIndex),
        usage: { month: monthOf(), writes: usage?.writes || 0, queries: usage?.queries || 0, limits: vectorLimitsFor(who.plan) },
        plan: who.plan,
      });
    }
    const match = path.match(/^\/vectors\/([^/]+)(\/upsert|\/query|\/get|\/delete)?$/);
    if (!match) return error(404, 'not_found');
    const name = decodeURIComponent(match[1]);
    if (!match[2] && method === 'PUT') return json(200, { index: publicIndex(await createIndex(owner, name, parseJson(event) || {}, who.plan)) });
    if (!match[2] && method === 'GET') return json(200, { index: publicIndex(await indexOf(owner, name)) });
    if (!match[2] && method === 'DELETE') {
      await deleteIndex(owner, name);
      return json(200, { deleted: name });
    }
    if (method !== 'POST') return error(404, 'not_found');
    const body = parseJson(event);
    if (!body) return error(400, 'Invalid JSON body.');
    if (match[2] === '/upsert') return json(200, await upsert(owner, name, body.vectors));
    if (match[2] === '/query') return json(200, await query(owner, name, body.vector ?? body.text, body));
    if (match[2] === '/get') return json(200, { vectors: await getByIds(owner, name, body.ids, body.returnValues) });
    if (match[2] === '/delete') return json(200, await deleteByIds(owner, name, body.ids));
    return error(404, 'not_found');
  }

  return { createIndex, deleteIndex, upsert, query, getByIds, deleteByIds, perform, routes, listIndexes };
}
