// The Lyrcloud platform function. Deployed functions' env bindings (env.MY_KV, env.MY_BUCKET, see
// runtime.mjs) invoke it with { token, op, store, ... }. The token is signed by the API at deploy time
// and names the function's owner, so a function only ever reaches its own owner's storage.
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { openSecret, secretsPk } from './apps.mjs';
import { dbKey, dbNameError, queryError } from './databases.mjs';
import { engine, isQueryError } from './db-lazy.mjs';
import { listModels, planOf, runChat, runEmbed } from './ai.mjs';
import { createVectorService } from './vector-service.mjs';
import { vectorEngine } from './vector-lazy.mjs';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { SchedulerClient } from '@aws-sdk/client-scheduler';
import { createQueueService } from './queue-service.mjs';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { createEmailService } from './email-service.mjs';
import { ApiGatewayManagementApiClient, DeleteConnectionCommand, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import { createRealtimeService } from './realtime-service.mjs';
import { createWorkflowService } from './workflow-service.mjs';
import { S3Client } from '@aws-sdk/client-s3';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { createImageService } from './image-service.mjs';
import { presign } from './image-lazy.mjs';
import { createBrowserService } from './browser-service.mjs';
import { createChallengeService } from './challenge-service.mjs';
import { kvs as challengeKvs } from './challenge-lazy.mjs';
import { ddb as storageDdb, perform, readToken, StorageError } from './storage.mjs';

// Storage and AI operations for one owner; shared with the API's /storage and /ai routes.
export async function performAny(owner, request) {
  if (request.op === 'db.query') return queryDatabase(owner, request);
  if (request.op === 'ai.run') return runChat(owner, request.model || undefined, request.input, request.options || {});
  if (request.op === 'ai.embed') return runEmbed(owner, request.model || undefined, request.input, request.options || {});
  if (request.op === 'ai.models') return listModels(await planOf(owner));
  if (String(request.op).startsWith('vectors.')) return vectors.perform(owner, request);
  if (String(request.op).startsWith('realtime.')) return realtime.perform(owner, request);
  if (String(request.op).startsWith('images.')) return images.perform(owner, request);
  if (String(request.op).startsWith('browser.')) return browser.perform(owner, request);
  if (String(request.op).startsWith('challenge.')) return challenge.perform(owner, request);
  return perform(owner, request);
}

// Vector search: env.VECTORS in functions and the API's /vectors routes.
export const vectors = createVectorService({
  ddb: storageDdb, engine: vectorEngine,
  get dataTable() { return process.env.DATA_TABLE_NAME; },
  planOf: (owner) => planOf(owner),
  embed: (owner, model, texts, options) => runEmbed(owner, model, texts, options),
});

export const secrets = new SecretsManagerClient({});
let secret;
export async function platformSecret() {
  if (process.env.PLATFORM_SECRET) return process.env.PLATFORM_SECRET;
  secret ??= (await secrets.send(new GetSecretValueCommand({ SecretId: process.env.PLATFORM_SECRET_NAME }))).SecretString;
  return secret;
}

export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// One SQL statement on one of the owner's databases (env.DB, the API's /query and `lyrcloud db query`).
export async function queryDatabase(owner, { store, sql, params }) {
  const nameProblem = dbNameError(store);
  if (nameProblem) throw new StorageError(400, nameProblem);
  const problem = queryError(sql, params);
  if (problem) throw new StorageError(400, problem);
  const { Item: db } = await ddb.send(new GetCommand({ TableName: process.env.DATA_TABLE_NAME, Key: dbKey(owner, store) }));
  if (!db) throw new StorageError(404, `You have no database called ${store}. Create it with lyrcloud db create ${store}.`);
  if (db.paused) throw new StorageError(402, `${store} is paused because your Lyrcloud credit ran out. Add credit to start it again.`);
  if (db.status !== 'active') throw new StorageError(409, `${store} is still being set up. Try again in a minute.`);
  try {
    return await engine.query(db.endpoint, sql, params || []);
  } catch (err) {
    if (isQueryError(err)) throw new StorageError(400, err.message);
    throw err;
  }
}

// The function's own secrets, opened: { NAME: value }. Only the function named in the token gets them.
export async function secretsFor(who) {
  const { Items = [] } = await ddb.send(new QueryCommand({
    TableName: process.env.DATA_TABLE_NAME, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': secretsPk(who.owner, who.fn) },
  }));
  const secret = await platformSecret();
  const out = {};
  for (const row of Items) {
    const value = openSecret(secret, { owner: who.owner, fn: who.fn, name: row.sk }, row.value);
    if (value !== null) out[row.sk] = value;
  }
  return out;
}

// Queues: env.QUEUE.send() from producers, retries from consumers, and delayed batches released by schedules.
export const queues = createQueueService({
  ddb: storageDdb, lambda: new LambdaClient({}), scheduler: new SchedulerClient({}),
  get dataTable() { return process.env.DATA_TABLE_NAME; },
  get scheduleGroup() { return process.env.SCHEDULE_GROUP; },
  get schedulerRoleArn() { return process.env.SCHEDULER_ROLE_ARN; },
  get platformArn() { return process.env.PLATFORM_FUNCTION_ARN; },
  secret: () => platformSecret(), planOf: (owner) => planOf(owner), functionName: (fn) => `lyrfn-${fn}`,
});

// Email: env.EMAIL.send() from verified sending domains.
export const email = createEmailService({
  ddb: storageDdb, ses: new SESv2Client({}),
  get dataTable() { return process.env.DATA_TABLE_NAME; },
  get creditTable() { return process.env.CREDIT_TABLE_NAME; },
  get configSet() { return process.env.EMAIL_CONFIG_SET; },
  planOf: (owner) => planOf(owner),
});

// Realtime: the WebSocket API's $connect/$disconnect/$default events, env.REALTIME and the API's /realtime routes.
let wsClient;
const sockets = {
  client: () => (wsClient ??= new ApiGatewayManagementApiClient({ endpoint: process.env.REALTIME_ENDPOINT })),
  async post(id, text) {
    try {
      await sockets.client().send(new PostToConnectionCommand({ ConnectionId: id, Data: Buffer.from(text) }));
      return true;
    } catch (err) {
      if (err.name === 'GoneException' || err.$metadata?.httpStatusCode === 410) return false;
      throw err;
    }
  },
  async close(id) {
    try {
      await sockets.client().send(new DeleteConnectionCommand({ ConnectionId: id }));
    } catch (err) {
      if (err.name !== 'GoneException') throw err;
    }
  },
};
export const realtime = createRealtimeService({
  ddb: storageDdb, sockets,
  get dataTable() { return process.env.DATA_TABLE_NAME; },
  get creditTable() { return process.env.CREDIT_TABLE_NAME; },
  planOf: (owner) => planOf(owner), secret: () => platformSecret(), url: () => process.env.REALTIME_URL || null,
});

// Images: env.IMAGES in functions and the API's /images routes. The images Lambda checks uploads and makes variants.
export const images = createImageService({
  ddb: storageDdb, s3: new S3Client({}), lambda: new LambdaClient({}), cloudfront: new CloudFrontClient({}),
  get bucket() { return process.env.IMAGES_BUCKET; },
  get dataTable() { return process.env.DATA_TABLE_NAME; },
  get creditTable() { return process.env.CREDIT_TABLE_NAME; },
  get imagesUrl() { return process.env.IMAGES_URL; },
  get distributionId() { return process.env.IMAGES_DISTRIBUTION_ID; },
  get inspectFunction() { return process.env.IMAGES_FUNCTION; },
  secret: () => platformSecret(), planOf: (owner) => planOf(owner), presign,
});

// Browser rendering: env.BROWSER in functions and the API's /browser routes (headless Chrome in lyrcloud-browser).
export const browser = createBrowserService({
  ddb: storageDdb, lambda: new LambdaClient({}),
  get dataTable() { return process.env.DATA_TABLE_NAME; },
  get creditTable() { return process.env.CREDIT_TABLE_NAME; },
  get functionName() { return process.env.BROWSER_FUNCTION; },
  get cap() { return Number(process.env.BROWSER_GLOBAL_CAP) || undefined; },
  planOf: (owner) => planOf(owner),
});

// Challenge (bot checks for forms): env.CHALLENGE.verify() in functions, the API's /challenge routes and the
// public /challenge/v1/verify. Puzzles are issued at the edge (challenge-edge.js), not here.
export const challenge = createChallengeService({
  ddb: storageDdb, kvs: challengeKvs,
  get dataTable() { return process.env.DATA_TABLE_NAME; },
  get creditTable() { return process.env.CREDIT_TABLE_NAME; },
  get kvsArn() { return process.env.CHALLENGE_KVS_ARN; },
  get edgeUrl() { return process.env.CHALLENGE_URL; },
  secret: () => platformSecret(), planOf: (owner) => planOf(owner),
});

// Workflows: env.SIGNUP in functions, the runtime's load/commit, and signed wake-ups from schedules.
export const workflows = createWorkflowService({
  ddb: storageDdb, lambda: new LambdaClient({}), scheduler: new SchedulerClient({}),
  get dataTable() { return process.env.DATA_TABLE_NAME; },
  get creditTable() { return process.env.CREDIT_TABLE_NAME; },
  get scheduleGroup() { return process.env.SCHEDULE_GROUP; },
  get schedulerRoleArn() { return process.env.SCHEDULER_ROLE_ARN; },
  get platformArn() { return process.env.PLATFORM_FUNCTION_ARN; },
  secret: () => platformSecret(), planOf: (owner) => planOf(owner), functionName: (fn) => `lyrfn-${fn}`,
});

export const handler = async (event) => {
  if (event?.lyrcloud === 'queue-release') return queues.release(event);
  if (event?.lyrcloud === 'workflow-wake') return workflows.wake(event);
  if (event?.requestContext?.eventType && event.requestContext.connectionId) {
    try {
      return await realtime.socket(event);
    } catch (err) {
      console.error('Realtime event failed', event.requestContext.eventType, err);
      return { statusCode: 500 };
    }
  }
  const who = readToken(await platformSecret(), event?.token);
  if (!who) return { ok: false, status: 401, error: 'This function’s storage token isn’t valid. Deploy it again.' };
  try {
    if (event.op === 'secrets.get') return { ok: true, result: await secretsFor(who) };
    if (event.op === 'email.send') return { ok: true, result: await email.send(who.owner, event.message) };
    if (event.op === 'queue.send') return { ok: true, result: await queues.send(who.owner, event.store, event.messages) };
    if (event.op === 'queue.retry') return { ok: true, result: await queues.retry(who, event.store, event.items) };
    if (String(event.op).startsWith('workflow.')) return { ok: true, result: await workflows.perform(who, event) };
    return { ok: true, result: await performAny(who.owner, event) };
  } catch (err) {
    if (err instanceof StorageError) return { ok: false, status: err.status, error: err.message };
    console.error('Storage call failed', who.fn, event?.op, err);
    return { ok: false, status: 500, error: 'Lyrcloud had a problem with that call. Try again.' };
  }
};
