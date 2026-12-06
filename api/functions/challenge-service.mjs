// Lyrcloud Challenge (rules in challenge.mjs): sites and their keys, the verify endpoint, metering, and the
// copy of each site's settings in the challenge CDN's KeyValueStore. Used by the API (/challenge routes, and
// the public POST /challenge/v1/verify) and the platform function (env.CHALLENGE.verify()).
//
// Data table rows:
//   chsite#<owner>     sk <sitekey>   { name, hosts, difficulty, secretHash, createdAt }
//   chkey#<sitekey>    sk k           { owner }               who owns a site key
//   chsecret#<hash>    sk s           { owner, sitekey }      which site a secret belongs to
//   chused#<xx>        sk <hash>      { expiresAt }           challenges already redeemed (TTL)
//   chusage#<owner>    sk <month>     { verifications, failed, chargedCents }
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  challengeKey, challengeLimitsFor, checkToken, cleanHosts, DIFFICULTY, edgeValue, hostAllowed, newSecret, newSitekey, overageCents,
  SECRET_RE, secretHash, secretKey, siteByKey, siteError, sitesPk, SITEKEY_RE, usageKey, usedKey,
} from './challenge.mjs';
import { StorageError } from './storage.mjs';

const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);

// deps: { ddb, dataTable, creditTable?, planOf, secret: async () => platform secret, kvs: { put, delete, get }, kvsArn, edgeUrl }
export function createChallengeService(deps) {
  const T = () => deps.dataTable;
  const fail = (status, message) => new StorageError(status, message);
  const nowIso = () => new Date().toISOString();
  const get = async (Key) => (await deps.ddb.send(new GetCommand({ TableName: T(), Key, ConsistentRead: true }))).Item;
  const put = (Item, extra = {}) => deps.ddb.send(new PutCommand({ TableName: T(), Item, ...extra }));
  const del = (Key) => deps.ddb.send(new DeleteCommand({ TableName: T(), Key }));

  let key;
  const signingKey = async () => (key ??= challengeKey(await deps.secret()));
  let keySynced = false;
  async function syncEdge(sitekey, site) {
    if (!deps.kvsArn) throw fail(503, 'Challenge isn’t switched on yet.');
    if (!keySynced) {
      const k = await signingKey();
      if ((await deps.kvs.get(deps.kvsArn, '__key')) !== k) await deps.kvs.put(deps.kvsArn, '__key', k);
      keySynced = true;
    }
    if (site) await deps.kvs.put(deps.kvsArn, `s:${sitekey}`, edgeValue(site));
    else await deps.kvs.delete(deps.kvsArn, `s:${sitekey}`);
  }

  const publicSite = (row) => ({ sitekey: row.sk, name: row.name, hosts: row.hosts || [], difficulty: row.difficulty, createdAt: row.createdAt, updatedAt: row.updatedAt || null });
  async function sitesOf(owner) {
    const { Items = [] } = await deps.ddb.send(new QueryCommand({ TableName: T(), KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': sitesPk(owner) } }));
    return Items;
  }
  async function siteOf(owner, sitekey) {
    if (!SITEKEY_RE.test(String(sitekey))) throw fail(400, 'That isn’t a site key (lc_…).');
    const row = await get({ pk: sitesPk(owner), sk: sitekey });
    if (!row) throw fail(404, `You have no site ${sitekey}.`);
    return row;
  }

  async function createSite(owner, plan, body = {}) {
    const name = body.name === undefined ? 'My site' : body.name;
    const difficulty = body.difficulty ?? 'normal';
    const problem = siteError({ name, difficulty });
    if (problem) throw fail(400, problem);
    const [hosts, hostProblem] = cleanHosts(body.hosts);
    if (hostProblem) throw fail(400, hostProblem);
    const limit = challengeLimitsFor(plan).sites;
    if ((await sitesOf(owner)).length >= limit) throw fail(403, `Your plan includes ${limit} challenge sites. Delete one, or upgrade your plan.`);
    const sitekey = newSitekey();
    const secret = newSecret();
    const row = { pk: sitesPk(owner), sk: sitekey, name: name.trim(), hosts, difficulty, secretHash: secretHash(secret), createdAt: nowIso() };
    await syncEdge(sitekey, row);
    await put(row);
    await put({ ...siteByKey(sitekey), owner });
    await put({ ...secretKey(row.secretHash), owner, sitekey });
    return { site: publicSite(row), secret };
  }

  async function updateSite(owner, sitekey, body = {}) {
    const row = await siteOf(owner, sitekey);
    const problem = siteError({ name: body.name, difficulty: body.difficulty });
    if (problem) throw fail(400, problem);
    const [hosts, hostProblem] = body.hosts === undefined ? [row.hosts, null] : cleanHosts(body.hosts);
    if (hostProblem) throw fail(400, hostProblem);
    const next = { ...row, name: body.name?.trim() ?? row.name, difficulty: body.difficulty ?? row.difficulty, hosts, updatedAt: nowIso() };
    await syncEdge(sitekey, next);
    await put(next);
    return publicSite(next);
  }

  async function rotateSecret(owner, sitekey) {
    const row = await siteOf(owner, sitekey);
    const secret = newSecret();
    const hash = secretHash(secret);
    await put({ ...secretKey(hash), owner, sitekey });
    await put({ ...row, secretHash: hash, updatedAt: nowIso() });
    await del(secretKey(row.secretHash));
    return { sitekey, secret };
  }

  async function deleteSite(owner, sitekey) {
    const row = await siteOf(owner, sitekey);
    await syncEdge(sitekey, null);
    await del(secretKey(row.secretHash));
    await del(siteByKey(sitekey));
    await del({ pk: row.pk, sk: row.sk });
    return { deleted: sitekey };
  }

  // Counts a successful verification; false when past the plan and credit can't cover it.
  async function meter(owner) {
    const limits = challengeLimitsFor(await deps.planOf(owner));
    const add = async (field, n) => (await deps.ddb.send(new UpdateCommand({ TableName: T(), Key: usageKey(owner, monthOf()), UpdateExpression: `ADD ${field} :n`, ExpressionAttributeValues: { ':n': n }, ReturnValues: 'ALL_NEW' }))).Attributes;
    const usage = await add('verifications', 1);
    const owed = overageCents(usage.verifications, limits.verifications) - (usage.chargedCents || 0);
    if (owed <= 0) return true;
    if (deps.creditTable) {
      try {
        await deps.ddb.send(new UpdateCommand({
          TableName: deps.creditTable, Key: { pk: `credit#${owner}`, sk: 'credit' }, UpdateExpression: 'ADD cents :neg SET updatedAt = :t', ConditionExpression: 'cents >= :c',
          ExpressionAttributeValues: { ':neg': -owed, ':c': owed, ':t': nowIso() },
        }));
        await add('chargedCents', owed);
        return true;
      } catch (err) {
        if (err.name !== 'ConditionalCheckFailedException') throw err;
      }
    }
    await add('verifications', -1);
    return false;
  }
  const countFailure = (owner) => deps.ddb.send(new UpdateCommand({ TableName: T(), Key: usageKey(owner, monthOf()), UpdateExpression: 'ADD failed :n', ExpressionAttributeValues: { ':n': 1 } })).catch(() => {});

  // The answer every verify gives, in the shape CAPTCHA libraries expect.
  const answer = (success, codes = [], extra = {}) => ({ success, 'error-codes': codes, ...extra });

  async function redeem(owner, sitekey, response) {
    const [token, code] = checkToken(await signingKey(), response);
    if (code) {
      await countFailure(owner);
      return answer(false, [code]);
    }
    if (token.sitekey !== sitekey) {
      await countFailure(owner);
      return answer(false, ['sitekey-mismatch']);
    }
    const site = await get({ pk: sitesPk(owner), sk: sitekey });
    if (!site) return answer(false, ['invalid-input-secret']);
    if (!hostAllowed(token.host, site.hosts) || token.bits < (DIFFICULTY[site.difficulty] || 0)) {
      await countFailure(owner);
      return answer(false, ['invalid-input-response']);
    }
    try {
      await put({ ...usedKey(token.hash), expiresAt: token.exp + 120 }, { ConditionExpression: 'attribute_not_exists(pk)' });
    } catch (err) {
      if (err.name !== 'ConditionalCheckFailedException') throw err;
      await countFailure(owner);
      return answer(false, ['timeout-or-duplicate']);
    }
    if (!(await meter(owner))) return answer(false, ['quota-exceeded']);
    return answer(true, [], { challenge_ts: new Date((token.exp - 600) * 1000).toISOString(), hostname: token.host || null, sitekey });
  }

  // The public verify endpoint: { secret, response, remoteip? } as JSON or a form.
  async function verify({ secret, response } = {}) {
    if (!T()) return answer(false, ['internal-error']);
    if (typeof secret !== 'string' || !secret) return answer(false, ['missing-input-secret']);
    if (!SECRET_RE.test(secret)) return answer(false, ['invalid-input-secret']);
    const owner = await get(secretKey(secretHash(secret)));
    if (!owner) return answer(false, ['invalid-input-secret']);
    return redeem(owner.owner, owner.sitekey, response);
  }

  // env.CHALLENGE.verify(response): any of the owner's sites, no secret needed.
  async function verifyFor(owner, response) {
    const sitekey = typeof response === 'string' ? response.split('|')[1] : null;
    if (!sitekey || !SITEKEY_RE.test(sitekey)) return answer(false, [response ? 'invalid-input-response' : 'missing-input-response']);
    const site = await get(siteByKey(sitekey));
    if (!site || site.owner !== owner) return answer(false, ['sitekey-mismatch']);
    return redeem(owner, sitekey, response);
  }

  async function overview(owner, plan) {
    const [rows, usage] = await Promise.all([sitesOf(owner), get(usageKey(owner, monthOf()))]);
    return {
      sites: rows.map(publicSite).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      endpoint: deps.edgeUrl || null,
      usage: { month: monthOf(), verifications: usage?.verifications || 0, failed: usage?.failed || 0, chargedCents: usage?.chargedCents || 0, limits: challengeLimitsFor(plan) },
      plan,
    };
  }

  async function perform(owner, request) {
    if (request.op === 'challenge.verify') return verifyFor(owner, request.response);
    throw fail(400, `Unknown challenge operation ${request.op}.`);
  }

  // POST /challenge/v1/verify needs no sign-in: the secret is the credential.
  function publicBody(event) {
    let raw = event.body || '';
    if (event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
    const type = String(event.headers?.['content-type'] || '');
    if (type.includes('application/json') || raw.trim().startsWith('{')) {
      try {
        return JSON.parse(raw);
      } catch {
        return {};
      }
    }
    return Object.fromEntries(new URLSearchParams(raw));
  }
  async function verifyRoute(event) {
    const body = { ...(event.queryStringParameters || {}), ...publicBody(event) };
    const out = await verify(body);
    return { statusCode: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' }, body: JSON.stringify(out) };
  }

  async function routes(event, method, path, who, { json, error, parseJson }) {
    if (!T()) return error(503, 'Challenge isn’t switched on yet.');
    const owner = who.userId;
    if (path === '/challenge' && method === 'GET') return json(200, await overview(owner, who.plan));
    if (path === '/challenge/sites' && method === 'POST') return json(200, await createSite(owner, who.plan, parseJson(event) || {}));
    // Your own sites' tokens without the secret: what env.CHALLENGE does, for lyrcloud dev and the CLI.
    if (path === '/challenge/verify' && method === 'POST') return json(200, await verifyFor(owner, (parseJson(event) || {}).response));
    const match = path.match(/^\/challenge\/sites\/([^/]+)(\/rotate-secret)?$/);
    if (!match) return error(404, 'not_found');
    const sitekey = decodeURIComponent(match[1]);
    if (match[2] && method === 'POST') return json(200, await rotateSecret(owner, sitekey));
    if (method === 'GET') return json(200, { site: publicSite(await siteOf(owner, sitekey)) });
    if (method === 'POST') return json(200, { site: await updateSite(owner, sitekey, parseJson(event) || {}) });
    if (method === 'DELETE') return json(200, await deleteSite(owner, sitekey));
    return error(404, 'not_found');
  }

  return { createSite, updateSite, rotateSecret, deleteSite, verify, verifyFor, verifyRoute, overview, perform, routes, signingKey };
}
