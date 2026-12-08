// Lyrcloud Edge Functions API, used by the `lyrcloud` CLI. Each function is its own Lambda function
// (lyrfn-<name>, running __lyrcloud/runtime.mjs around the customer's code) and is served at
// https://<name>.dev.lyr: an API Gateway custom domain mapped to the router (router.mjs), with a .lyr
// CNAME record pointing at it and a *.dev.lyr certificate from the Lyr Root CA.
//
//   GET    /functions                  your functions and plan limit
//   PUT    /functions/{name}           { code: base64 zip, main, vars? } create or redeploy
//   GET    /functions/{name}           one function
//   GET    /functions/{name}/logs      ?since=15m&next=token  recent log lines
//   DELETE /functions/{name}           take it down and free the name
//
// App platform (apps.mjs):
//   GET    /functions/{name}/secrets          secret names (values are never shown again)
//   PUT    /functions/{name}/secrets/{KEY}    { value } set a secret; running copies pick it up in seconds
//   DELETE /functions/{name}/secrets/{KEY}    remove a secret
//   GET    /functions/{name}/releases         the last 10 deploys, newest first
//   POST   /functions/{name}/rollback         { version } deploy an earlier release's code and settings again
//   POST   /functions/{name}/suspend          stop answering (and pause cron triggers) until resumed
//   POST   /functions/{name}/resume
//   GET    /functions/{name}/metrics          ?range=1h|24h|7d  requests, errors and duration
//
// Deploy tokens for CI (tokens.mjs):
//   GET    /functions/{name}/tokens           the function's tokens (never the token itself)
//   POST   /functions/{name}/tokens           { label? } -> { token } shown this once
//   DELETE /functions/{name}/tokens/{id}      revoke
//   PUT|GET|POST /ci/functions/{name}...      the same routes with `Authorization: Bearer lyr_…` instead of a
//                                             sign-in (no JWT authorizer): deploy, status, releases, rollback, logs
//   GET    /admin/functions            every function (staff)
//
// Storage (also reached from deployed functions through env bindings and platform.mjs):
//   GET    /storage                              namespaces and buckets your functions bind
//   GET    /storage/kv/{ns}/keys                 ?prefix=&cursor=  list keys
//   GET|PUT|DELETE /storage/kv/{ns}/keys/{key}  { value: base64, expirationTtl?, metadata? }
//   GET    /storage/buckets/{b}/objects          ?prefix=&cursor=&delimiter=  list objects
//   GET|PUT|DELETE /storage/buckets/{b}/objects/{key}  { body: base64, contentType? }
//
// AI Gateway (also env.AI in functions):
//   GET  /ai/models                 the catalog, marked with what your plan allows
//   GET  /ai/usage                  ?month=YYYY-MM  tokens by model, and your plan's budget
//   POST /ai/run                    { model?, input: { prompt | messages, system?, max_tokens? }, options?: { cache? } }
//   POST /ai/embed                  { model?, input: text | [texts], options?: { dimensions? } }
//
// Queues (queues.mjs, queue-service.mjs; also env.QUEUE.send() in functions):
//   GET    /queues                       your queues, this month's messages and the plan's allowance
//   PUT    /queues/{name}                create a queue (deploys also create the ones lyrcloud.json names)
//   GET    /queues/{name}                one queue and its latest dead letters
//   DELETE /queues/{name}                delete it (once no function consumes it)
//   POST   /queues/{name}/messages       { body, contentType?, delaySeconds? } or { messages: [...] }
//   GET    /queues/{name}/dead           messages that failed every retry
//   POST   /queues/{name}/replay         send the dead letters again
//   DELETE /queues/{name}/dead           drop the dead letters
//
// Vector search (vectors.mjs, vector-service.mjs on S3 Vectors; also env.VECTORS in functions):
//   GET    /vectors                      your indexes and this month's writes and queries
//   PUT    /vectors/{name}               { dimensions?, metric?, model? } create an index
//   GET|DELETE /vectors/{name}           one index / delete it and its vectors
//   POST   /vectors/{name}/upsert        { vectors: [{ id, values | text, metadata? }] }
//   POST   /vectors/{name}/query         { vector | text, topK?, filter?, returnMetadata? }
//   POST   /vectors/{name}/get|delete    { ids }
//
// Email sending (email.mjs, email-service.mjs; also env.EMAIL.send() in functions):
//   GET    /email                        sending domains, this month's and today's emails, any pause
//   PUT    /email/domains/{domain}       add a sending domain -> the DNS records that prove it
//   GET    /email/domains/{domain}       its status (checks SES again)
//   DELETE /email/domains/{domain}       stop sending from it
//   POST   /email/send                   { from, to, cc?, bcc?, replyTo?, subject, text?, html? }
//   DELETE /email/pause                  { userId } staff: lift a bounce/complaint pause
//
// Realtime (realtime.mjs, realtime-service.mjs; WebSockets on the platform function; also env.REALTIME):
//   GET    /realtime                     the WebSocket URL, open connections, busy channels, this month's use
//   POST   /realtime/token               { user?, channels?, publish?, info?, presence?, ttl? } -> { url, token }
//   POST   /realtime/publish             { channel, data } send to everyone in a channel
//   GET    /realtime/channels/{channel}  who is in it (presence)
//   POST   /realtime/disconnect          { user? } close a user's connections (or all of them)
//
// Workflows (workflows.mjs, workflow-service.mjs; runs in functions via runtime.mjs; also env.<BINDING>):
//   GET    /workflows                                  your workflows and this month's steps
//   GET|DELETE /workflows/{name}                       one workflow and its latest instances / delete it
//   GET|POST /workflows/{name}/instances               list / start one { id?, params? }
//   GET    /workflows/{name}/instances/{id}            status, output and every step
//   POST   /workflows/{name}/instances/{id}/events     { type, payload? } for step.waitForEvent
//   POST   /workflows/{name}/instances/{id}/terminate|resume
//
// Images (images.mjs, image-service.mjs; delivered by the images CDN and images-handler.mjs; also env.IMAGES):
//   GET    /images                       ?cursor=  your images, this month's transforms and the plan's allowance
//   POST   /images                       { data: base64 | url, id?, metadata?, private? } upload one
//   POST   /images/direct-upload         { id?, metadata?, private? } -> a one-time form the browser posts to
//   GET|POST|DELETE /images/{id}         one image and its URLs / { metadata?, private? } / delete it
//   POST   /images/{id}/signed-url       { variant?, expiresIn? } a link to a private image
//
// Browser rendering (browser.mjs, browser-service.mjs; headless Chrome in browser-handler.mjs; also env.BROWSER):
//   GET    /browser                      this month's browser time and renders, and the plan's allowance
//   POST   /browser/screenshot|pdf|content|scrape   { url | html, ...options } -> { contentType, data | text | result }
//
// Challenge (challenge.mjs, challenge-service.mjs; puzzles issued at the edge by challenge-edge.js; also env.CHALLENGE):
//   GET    /challenge                    your sites, the endpoint and this month's verifications
//   POST   /challenge/sites              { name?, hosts?, difficulty? } -> { site, secret } (the secret is shown once)
//   GET|POST|DELETE /challenge/sites/{sitekey}   one site / { name?, hosts?, difficulty? } / delete it
//   POST   /challenge/sites/{sitekey}/rotate-secret   a new secret; the old one stops working
//   POST   /challenge/v1/verify          { secret, response } -> { success, error-codes } (no sign-in; the secret is the key)
//
// Uptime monitors (monitors.mjs, monitor-service.mjs; checked by { task: 'monitor-run' } every minute):
//   GET    /monitors                     your monitors (status, 24 h uptime), status pages and the plan's limits
//   POST   /monitors                     { url, name?, method?, interval?, timeout?, expect?, keyword?, keywordMode?, emails?, webhook?, paused? }
//   POST   /monitors/test                { url, ... } one check now, nothing saved
//   GET    /monitors/incidents           recent outages
//   GET|POST|DELETE /monitors/{id}       ?range=24h|7d|30d|90d history and incidents / change it / delete it
//   POST   /monitors/{id}/test           check it now without changing its state
//   POST   /monitors/pages               { slug, title?, monitors } a public status page; POST|DELETE /monitors/pages/{slug}
//   GET    /status/{slug}[/badge.svg]    the public status page's data (no sign-in; cached at the edge)
//
// Links (links.mjs, link-service.mjs; redirects served by the links CDN and links-edge.js; clicks counted by
// { task: 'links-stats' } every 15 minutes from the CDN's logs):
//   GET    /links                        your links, domains, this month's clicks and the plan's limits
//   POST   /links                        { target, slug?, domain?, title? } a short link
//   GET|POST|DELETE /links/{id}          ?days=7|30|90 one link and its clicks / { target?, title? } / delete it
//   POST   /links/domains                { domain } your own short domain -> the DNS records to add
//   GET|DELETE /links/domains/{domain}   its status (moves it along) / remove it (once it has no links)
//   POST   /links/domains/{domain}/root  { target } where the bare domain goes
//
// Backups (account-backups.mjs; restore points written nightly by Lyr Backup, api/backup/accounts.mjs):
//   GET|POST /backups                   restore points the plan keeps / back up now
//   GET  /backups/{id}                  what it holds (?download=1: all of it as JSON)
//   POST /backups/{id}/restore          { collection: kv:<ns> | links | monitors | files[:<bucket>] }
//
// Lyrcloud Access (access.mjs):
//   POST /access/grant              { to } from www.lyrcloud.com/access/: checks the signed-in visitor
//                                   against the function's allow-list, logs it, returns the ticket URL
//   GET  /functions/{name}/access-log   ?since=7d  allow/deny decisions (owner)
//
// Application Security (security.mjs, enforced by the router):
//   GET  /functions/{name}/security-log ?since=7d  blocked and logged requests (owner)
//
// A daily EventBridge rule sends { task: 'renew-certificate' } to keep the *.dev.lyr certificate fresh.
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ACMClient, ImportCertificateCommand } from '@aws-sdk/client-acm';
import {
  ApiGatewayV2Client,
  CreateApiMappingCommand,
  CreateDomainNameCommand,
  DeleteApiMappingCommand,
  DeleteDomainNameCommand,
  GetApiMappingsCommand,
  GetDomainNameCommand,
} from '@aws-sdk/client-apigatewayv2';
import { CloudWatchLogsClient, CreateLogGroupCommand, DeleteLogGroupCommand, FilterLogEventsCommand, PutRetentionPolicyCommand } from '@aws-sdk/client-cloudwatch-logs';
import { CloudWatchClient, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, ListObjectVersionsCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import {
  CreateScheduleCommand,
  DeleteScheduleCommand,
  ListSchedulesCommand,
  SchedulerClient,
  UpdateScheduleCommand,
} from '@aws-sdk/client-scheduler';
import {
  CreateFunctionCommand,
  DeleteFunctionCommand,
  GetFunctionConfigurationCommand,
  InvokeCommand,
  LambdaClient,
  UpdateFunctionCodeCommand,
  UpdateFunctionConfigurationCommand,
} from '@aws-sdk/client-lambda';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { isStaff, planFor, roleFor } from '../account/roles.mjs';
import { issueCertificate } from '../domains/lyrca.mjs';
import { createAudit } from '../domains/audit.mjs';
import {
  archiveError,
  certNeedsRenewal,
  cleanAssets,
  cleanVars,
  FUNCTIONS_DOMAIN_DEFAULT,
  functionNameError,
  hostFor,
  lambdaName,
  limitFor,
  LOG_RETENTION_DAYS,
  MAX_CODE_BYTES,
  mainError,
  parseSince,
  RUNTIME_ENTRY,
  RUNTIME_HANDLER,
} from './rules.mjs';
import { cleanAccess, isAllowed, newNonce, sign, TICKET_SECONDS, verify as verifyAccess } from './access.mjs';
import { aiLimitsFor, listModels, usageOf } from './ai.mjs';
import {
  appStatus,
  cleanCrons,
  cronLimitsFor,
  MAX_SECRETS,
  releaseObjectKey,
  releasesPk,
  releaseSk,
  RELEASES_KEPT,
  scheduledEvent,
  scheduleName,
  schedulePrefix,
  sealSecret,
  secretNameError,
  secretsPk,
  secretValueError,
} from './apps.mjs';
import { createDbRoutes } from './db-routes.mjs';
import { createQueueService } from './queue-service.mjs';
import { createWorkflowService } from './workflow-service.mjs';
import { createEmailService } from './email-service.mjs';
import { createMonitorService } from './monitor-service.mjs';
import { createLinkService } from './link-service.mjs';
import { createAccountBackups } from './account-backups.mjs';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { Route53Client } from '@aws-sdk/client-route-53';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { cleanConsumers } from './queues.mjs';
import { engine as dbEngine } from './db-lazy.mjs';
import { labelError, MAX_TOKENS, newToken, parseToken, secretMatches, tokenKey, tokenMayCall, tokensPk } from './tokens.mjs';
import { cleanSecurity } from './security.mjs';
import { browser, challenge, images, performAny, platformSecret, realtime, vectors } from './platform.mjs';
import { cleanBindings, perform, signToken, StorageError } from './storage.mjs';
import { addZipEntry, listZip, ZipError } from './zip.mjs';

const env = process.env;
const TABLE = env.TABLE_NAME;
const USERS_TABLE = env.USERS_TABLE_NAME;
const DOMAINS_TABLE = env.DOMAINS_TABLE_NAME; // holds the .lyr registry (lyr#dev.lyr)
const DOMAIN = env.FUNCTIONS_DOMAIN || FUNCTIONS_DOMAIN_DEFAULT;
const EXEC_ROLE_ARN = env.EXEC_ROLE_ARN;
const INGRESS_API_ID = env.INGRESS_API_ID;
const PLATFORM_FUNCTION = env.PLATFORM_FUNCTION;
const LYR_CA_SECRET_NAME = env.LYR_CA_SECRET_NAME;
const SUPER_ADMIN_EMAIL = env.SUPER_ADMIN_EMAIL || 'lyrclouds@gmail.com';
const FUNCTION_MEMORY = Number(env.FUNCTION_MEMORY_MB || 256);
const FUNCTION_TIMEOUT = Number(env.FUNCTION_TIMEOUT_SECONDS || 25); // under API Gateway's 30 s, room for AI calls
const FUNCTION_RUNTIME = 'nodejs24.x'; // existing functions move onto it at their next deploy
const RUNTIME_VERSION = 2; // 2: secrets and scheduled(); stored on each function at deploy

export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
export const lambda = new LambdaClient({});
export const apigw = new ApiGatewayV2Client({});
export const acm = new ACMClient({});
export const logs = new CloudWatchLogsClient({});
export const secrets = new SecretsManagerClient({});
export const s3 = new S3Client({});
export const scheduler = new SchedulerClient({});
export const cloudwatch = new CloudWatchClient({});
export const timing = { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

let runtimeSource;
const runtime = () => (runtimeSource ??= readFileSync(new URL('./runtime.mjs', import.meta.url)));

// ---------------------------------------------------------------- helpers

const json = (statusCode, body) => ({ statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(body) });
const error = (statusCode, message) => json(statusCode, { error: message });
const now = () => new Date().toISOString();
const fnKey = (name) => ({ pk: `fn#${name}`, sk: 'fn' });
const CERT_KEY = { pk: 'system', sk: 'certificate' };
const LYR_KEY = { pk: `lyr#${DOMAIN}`, sk: 'lyr' };
const DATA_TABLE = env.DATA_TABLE_NAME;
const OBJECTS_BUCKET = env.OBJECTS_BUCKET; // also keeps each function's last releases under __releases/
const SCHEDULE_GROUP = env.SCHEDULE_GROUP;
const SCHEDULER_ROLE_ARN = env.SCHEDULER_ROLE_ARN;
const ACCESS_LOG_DAYS = 90;
// Queues (queue-service.mjs): deploys attach consumers, suspend pauses them, /queues manages them.
export const queues = createQueueService({
  ddb, lambda, scheduler, dataTable: DATA_TABLE, scheduleGroup: SCHEDULE_GROUP, schedulerRoleArn: SCHEDULER_ROLE_ARN,
  platformArn: EXEC_ROLE_ARN && PLATFORM_FUNCTION ? `arn:aws:lambda:${env.AWS_REGION}:${EXEC_ROLE_ARN.split(':')[4]}:function:${PLATFORM_FUNCTION}` : null,
  secret: () => platformSecret(), planOf: (owner) => planOfOwner(owner), functionName: (fn) => lambdaName(fn),
});
// Workflows (workflow-service.mjs): deploys register the workflows a function runs, /workflows manages instances.
export const workflows = createWorkflowService({
  ddb, lambda, scheduler, dataTable: DATA_TABLE, creditTable: env.CREDIT_TABLE_NAME, scheduleGroup: SCHEDULE_GROUP, schedulerRoleArn: SCHEDULER_ROLE_ARN,
  platformArn: EXEC_ROLE_ARN && PLATFORM_FUNCTION ? `arn:aws:lambda:${env.AWS_REGION}:${EXEC_ROLE_ARN.split(':')[4]}:function:${PLATFORM_FUNCTION}` : null,
  secret: () => platformSecret(), planOf: (owner) => planOfOwner(owner), functionName: (fn) => lambdaName(fn),
});
// Email sending (email-service.mjs): sending domains, /email routes, and SES bounce/complaint events.
export const ses = new SESv2Client({});
export const route53 = new Route53Client({});
export const email = createEmailService({
  ddb, ses, route53, dataTable: DATA_TABLE, domainsTable: DOMAINS_TABLE, creditTable: env.CREDIT_TABLE_NAME, configSet: env.EMAIL_CONFIG_SET,
  planOf: (owner) => planOfOwner(owner), isStaff,
});
// Uptime monitors (monitor-service.mjs): /monitors routes, the once-a-minute runner and public status pages.
export const monitors = createMonitorService({
  ddb, ses, dataTable: DATA_TABLE, mailFrom: env.MONITOR_MAIL_FROM || 'Lyrcloud Monitors <no-reply@lyrcloud.com>',
  planOf: (owner) => planOfOwner(owner),
  emailOf: async (owner) => (await ddb.send(new GetCommand({ TableName: USERS_TABLE, Key: { userId: owner } }))).Item?.email || null,
});
// Links (link-service.mjs): short links as S3 website redirects behind the links CDN, customer domains as
// CloudFront tenants, and clicks counted from the CDN's logs by { task: 'links-stats' }.
export const links = createLinkService({
  ddb, s3, acm: new ACMClient({ region: 'us-east-1' }), cloudfront: new CloudFrontClient({ region: 'us-east-1' }),
  dataTable: DATA_TABLE, creditTable: env.CREDIT_TABLE_NAME, bucket: env.LINKS_BUCKET, logsBucket: env.LINKS_LOGS_BUCKET,
  sharedUrl: env.LINKS_URL, tenantDistribution: env.LINKS_TENANT_DIST, planOf: (owner) => planOfOwner(owner),
});
// Backups (account-backups.mjs): every account's nightly and "Back up now" restore points from Lyr Backup.
export const accountBackups = createAccountBackups({
  ddb, s3, lambda, unmarshall,
  commands: {
    Query: QueryCommand, Put: PutCommand, Delete: DeleteCommand, Get: GetCommand, ListObjectsV2: ListObjectsV2Command, GetObject: GetObjectCommand,
    ListObjectVersions: ListObjectVersionsCommand, CopyObject: CopyObjectCommand, PutObject: PutObjectCommand, Invoke: InvokeCommand,
  },
  snapshotBucket: env.BACKUP_BUCKET, mirrorBucket: env.BACKUP_MIRROR_BUCKET, objectsBucket: env.OBJECTS_BUCKET, linksBucket: env.LINKS_BUCKET,
  dataTable: env.DATA_TABLE_NAME, backupFunction: env.BACKUP_FUNCTION, planOf: (owner) => planOfOwner(owner),
});
// The account's audit log, kept in the domains table next to the domains API's entries.
const audit = createAudit({ ddb: { send: (cmd) => (DOMAINS_TABLE ? ddb.send(cmd) : Promise.resolve({})) }, TABLE: DOMAINS_TABLE, commands: { PutCommand, QueryCommand } });
const getItem = async (key, table = TABLE) => (await ddb.send(new GetCommand({ TableName: table, Key: key }))).Item;
const isConditionFailure = (err) => err?.name === 'ConditionalCheckFailedException';

function parseJson(event) {
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body || '';
    return JSON.parse(raw || '{}');
  } catch {
    return null;
  }
}

async function queryAll(input) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(new QueryCommand({ TableName: TABLE, ...input, ExclusiveStartKey }));
    items.push(...(page.Items || []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

const functionsOf = (ownerId) => queryAll({ IndexName: 'byOwner', KeyConditionExpression: 'ownerId = :o', ExpressionAttributeValues: { ':o': ownerId } });

export class UserError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

const publicFunction = (item) => ({
  name: item.name,
  url: `https://${hostFor(item.name, DOMAIN)}`,
  status: appStatus(item),
  suspended: item.suspended === true,
  main: item.main || null,
  crons: (item.crons || []).map((entry) => entry.cron),
  consumes: (item.queueConsumers || []).map((c) => c.queue),
  secrets: item.secretCount || 0,
  // Deployed before secrets existed: its runtime can't read them until the next deploy.
  needsRedeploy: (item.runtime || 1) < RUNTIME_VERSION,
  vars: Object.keys(item.vars || {}),
  bindings: item.bindings || [],
  access: item.access ? { allow: item.access.allow, paths: item.access.paths } : null,
  security: item.security || null,
  assets: item.assets || null,
  codeBytes: item.codeBytes || 0,
  deploys: item.deploys || 0,
  createdAt: item.createdAt,
  updatedAt: item.updatedAt || null,
  lastError: item.lastError || null,
});

async function caller(event) {
  const userId = event.requestContext?.authorizer?.jwt?.claims?.sub;
  if (!userId) return null;
  const profile = (await ddb.send(new GetCommand({ TableName: USERS_TABLE, Key: { userId } }))).Item || { userId };
  return { userId, profile, role: roleFor(profile, SUPER_ADMIN_EMAIL), plan: planFor(profile), email: profile.email || event.requestContext.authorizer.jwt.claims.email || null };
}

// Retries `work` while AWS says to slow down (API Gateway allows few domain changes a minute).
async function patiently(work, { tries = 6, delay = 1500 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (err) {
      const slowDown = err?.name === 'TooManyRequestsException' || err?.name === 'ThrottlingException' || err?.$metadata?.httpStatusCode === 429;
      const busy = err?.name === 'ResourceConflictException';
      if ((!slowDown && !busy) || attempt >= tries) throw err;
      await timing.sleep(delay * attempt);
    }
  }
}

// ---------------------------------------------------------------- certificate

// A *.dev.lyr certificate from the Lyr Root CA, imported into ACM so API Gateway can serve it.
// Renewal re-imports into the same ACM certificate, so every custom domain picks it up.
export async function ensureCertificate({ force = false } = {}) {
  const current = await getItem(CERT_KEY);
  if (!force && !certNeedsRenewal(current)) return current;
  const ca = JSON.parse((await secrets.send(new GetSecretValueCommand({ SecretId: LYR_CA_SECRET_NAME }))).SecretString || '{}');
  if (!ca.keyPem || !ca.certPem) throw new Error('The Lyr Root CA secret has no key yet. Run scripts/lyr-root-ca.mjs first.');
  // RSA, which every API Gateway endpoint type accepts.
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const issued = issueCertificate({ caKeyPem: ca.keyPem, caCertPem: ca.certPem, name: DOMAIN, publicKey });
  const { CertificateArn } = await acm.send(new ImportCertificateCommand({
    Certificate: Buffer.from(issued.certPem),
    PrivateKey: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })),
    CertificateChain: Buffer.from(ca.certPem),
    ...(current?.arn ? { CertificateArn: current.arn } : { Tags: [{ Key: 'lyrcloud', Value: 'edge-functions' }] }),
  }));
  const item = { ...CERT_KEY, arn: CertificateArn, notAfter: issued.notAfter, serial: issued.serial, issuedAt: now() };
  await ddb.send(new PutCommand({ TableName: TABLE, Item: item }));
  console.log('Certificate for', DOMAIN, current?.arn ? 'renewed' : 'created', CertificateArn, 'until', issued.notAfter);
  return item;
}

// ---------------------------------------------------------------- .lyr records

// Points (or with target null, stops pointing) name.dev.lyr at its API Gateway domain in the .lyr registry.
// The registry item is shared by every function, so writes are optimistic and retried on a clash.
export async function setLyrRecord(host, target) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const entry = await getItem(LYR_KEY, DOMAINS_TABLE);
    const records = (entry?.records || []).filter((record) => record.name !== host);
    if (target) records.push({ type: 'CNAME', name: host, values: [target], ttl: 300 });
    records.sort((a, b) => a.name.localeCompare(b.name));
    const version = entry?.fnVersion || 0;
    const item = {
      kind: 'lyr', name: DOMAIN, owner: 'Lyrcloud', note: 'Lyrcloud Edge Functions. Records are managed automatically by the functions API.', createdAt: now(),
      ...(entry || {}),
      ...LYR_KEY, records, updatedAt: now(), fnVersion: version + 1,
    };
    const condition = !entry
      ? { ConditionExpression: 'attribute_not_exists(pk)' }
      : entry.fnVersion
        ? { ConditionExpression: 'fnVersion = :v', ExpressionAttributeValues: { ':v': version } }
        : { ConditionExpression: 'attribute_not_exists(fnVersion)' };
    try {
      await ddb.send(new PutCommand({ TableName: DOMAINS_TABLE, Item: item, ...condition }));
      return;
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
      await timing.sleep(50 + Math.floor(Math.random() * 200));
    }
  }
  throw new Error(`Couldn’t update the ${DOMAIN} records: too many changes at once.`);
}

// ---------------------------------------------------------------- AWS resources for one function

async function waitUntilReady(functionName) {
  for (let i = 0; i < 40; i += 1) {
    const config = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: functionName }));
    if (config.State === 'Failed' || config.LastUpdateStatus === 'Failed') {
      throw new UserError(500, `Lambda couldn’t prepare the function: ${config.StateReason || config.LastUpdateStatusReason || 'unknown reason'}`);
    }
    if (config.State === 'Active' && config.LastUpdateStatus !== 'InProgress') return config;
    await timing.sleep(500);
  }
  throw new UserError(504, 'The function is taking longer than usual to start. Run deploy again in a minute.');
}

// The Lambda environment for a function's settings. LYR_SECRETS counts secret changes: when it isn't
// "0" the runtime fetches the secrets on a cold start, and a new value replaces running copies.
async function environmentFor({ name, main, vars, bindings, ownerId, assets, secretsVersion }) {
  return {
    Variables: {
      LYR_MAIN: main || '',
      LYR_ASSETS: assets ? JSON.stringify(assets) : '',
      LYR_VARS: JSON.stringify(vars || {}),
      LYR_BINDINGS: JSON.stringify(bindings || []),
      LYR_PLATFORM: PLATFORM_FUNCTION || '',
      LYR_TOKEN: signToken(await platformSecret(), { fn: name, owner: ownerId }),
      LYR_SECRETS: String(secretsVersion || 0),
      NODE_OPTIONS: '--enable-source-maps',
    },
  };
}

async function putLambda(name, zip, main, vars, bindings, ownerId, assets = null, secretsVersion = 0) {
  const FunctionName = lambdaName(name);
  const Environment = await environmentFor({ name, main, vars, bindings, ownerId, assets, secretsVersion });
  let exists = true;
  try {
    await lambda.send(new GetFunctionConfigurationCommand({ FunctionName }));
  } catch (err) {
    if (err.name !== 'ResourceNotFoundException') throw err;
    exists = false;
  }
  if (!exists) {
    const LogGroup = `/aws/lambda/${FunctionName}`;
    try {
      await logs.send(new CreateLogGroupCommand({ logGroupName: LogGroup, tags: { lyrcloud: 'edge-functions' } }));
    } catch (err) {
      if (err.name !== 'ResourceAlreadyExistsException') throw err;
    }
    await logs.send(new PutRetentionPolicyCommand({ logGroupName: LogGroup, retentionInDays: LOG_RETENTION_DAYS }));
    // A brand-new IAM role can take a few seconds before Lambda may use it: retried by patiently().
    await patiently(() => lambda.send(new CreateFunctionCommand({
      FunctionName,
      Runtime: FUNCTION_RUNTIME,
      Architectures: ['arm64'],
      Handler: RUNTIME_HANDLER,
      Role: EXEC_ROLE_ARN,
      Code: { ZipFile: zip },
      MemorySize: FUNCTION_MEMORY,
      Timeout: FUNCTION_TIMEOUT,
      Environment,
      Tags: { lyrcloud: 'edge-functions', 'lyrcloud:owner': ownerId },
    })));
    return waitUntilReady(FunctionName);
  }
  await waitUntilReady(FunctionName);
  await patiently(() => lambda.send(new UpdateFunctionConfigurationCommand({ FunctionName, Runtime: FUNCTION_RUNTIME, Environment, MemorySize: FUNCTION_MEMORY, Timeout: FUNCTION_TIMEOUT, Handler: RUNTIME_HANDLER })));
  await waitUntilReady(FunctionName);
  await patiently(() => lambda.send(new UpdateFunctionCodeCommand({ FunctionName, ZipFile: zip })));
  return waitUntilReady(FunctionName);
}

// The custom domain name.dev.lyr, mapped to the router. Returns API Gateway's target host for the CNAME.
async function ensureDomain(name) {
  const DomainName = hostFor(name, DOMAIN);
  let domain;
  try {
    domain = await apigw.send(new GetDomainNameCommand({ DomainName }));
  } catch (err) {
    if (err.name !== 'NotFoundException') throw err;
    const cert = await ensureCertificate();
    try {
      domain = await patiently(() => apigw.send(new CreateDomainNameCommand({
        DomainName,
        DomainNameConfigurations: [{ CertificateArn: cert.arn, EndpointType: 'REGIONAL', SecurityPolicy: 'TLS_1_2' }],
        Tags: { lyrcloud: 'edge-functions' },
      })), { tries: 5, delay: 2000 });
    } catch (createErr) {
      if (createErr.name === 'TooManyRequestsException') {
        throw new UserError(503, `Your code is deployed, but ${DomainName} couldn’t be set up yet because many addresses are being created right now. Run deploy again in a minute.`);
      }
      if (createErr.name === 'LimitExceededException') {
        throw new UserError(503, `Your code is deployed, but Lyrcloud has reached its limit of addresses. Contact support to get ${DomainName} switched on.`);
      }
      throw createErr;
    }
  }
  const { Items = [] } = await apigw.send(new GetApiMappingsCommand({ DomainName }));
  if (!Items.some((mapping) => mapping.ApiId === INGRESS_API_ID)) {
    for (const mapping of Items) await apigw.send(new DeleteApiMappingCommand({ DomainName, ApiMappingId: mapping.ApiMappingId }));
    await patiently(() => apigw.send(new CreateApiMappingCommand({ DomainName, ApiId: INGRESS_API_ID, Stage: '$default' })));
  }
  return domain.DomainNameConfigurations?.[0]?.ApiGatewayDomainName;
}

// Deletes a custom domain and its mappings; throws TooManyRequestsException when API Gateway is busy.
async function deleteDomain(DomainName, tries) {
  try {
    const { Items = [] } = await apigw.send(new GetApiMappingsCommand({ DomainName }));
    for (const mapping of Items) await patiently(() => apigw.send(new DeleteApiMappingCommand({ DomainName, ApiMappingId: mapping.ApiMappingId })), { tries });
    await patiently(() => apigw.send(new DeleteDomainNameCommand({ DomainName })), { tries });
  } catch (err) {
    if (err.name !== 'NotFoundException') throw err;
  }
}

// The function stops answering first (record and Lambda gone), then its address is removed. API
// Gateway allows few domain changes a minute, so a busy address is left for the daily cleanup.
async function removeFunctionResources(name) {
  const FunctionName = lambdaName(name);
  const DomainName = hostFor(name, DOMAIN);
  await setLyrRecord(DomainName, null);
  try {
    await lambda.send(new DeleteFunctionCommand({ FunctionName }));
  } catch (err) {
    if (err.name !== 'ResourceNotFoundException') throw err;
  }
  try {
    await logs.send(new DeleteLogGroupCommand({ logGroupName: `/aws/lambda/${FunctionName}` }));
  } catch (err) {
    if (err.name !== 'ResourceNotFoundException') throw err;
  }
  try {
    await deleteDomain(DomainName, 3);
  } catch (err) {
    if (err.name !== 'TooManyRequestsException') throw err;
    await ddb.send(new PutCommand({ TableName: DATA_TABLE, Item: { pk: 'cleanup#domain', sk: name, at: now() } }));
  }
}

// Daily: remove addresses left behind by busy deletes, unless the name has been deployed again since.
export async function cleanupDomains() {
  const { Items = [] } = await ddb.send(new QueryCommand({ TableName: DATA_TABLE, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': 'cleanup#domain' } }));
  let removed = 0;
  for (const row of Items) {
    if (!(await getItem(fnKey(row.sk)))) {
      try {
        await deleteDomain(hostFor(row.sk, DOMAIN), 6);
        removed += 1;
      } catch (err) {
        if (err.name === 'TooManyRequestsException') break;
        throw err;
      }
    }
    await ddb.send(new DeleteCommand({ TableName: DATA_TABLE, Key: { pk: row.pk, sk: row.sk } }));
  }
  return removed;
}

// ---------------------------------------------------------------- routes

async function deploy(event, name, who) {
  const body = parseJson(event);
  if (!body) return error(400, 'Invalid JSON body.');
  const checked = checkUpload(body, who);
  if (checked.problem) return error(checked.status || 400, checked.problem);
  return release(name, who, checked.settings, checked.code, { note: typeof body.message === 'string' ? body.message.slice(0, 200) : null });
}

// An upload's settings and code, checked: { settings, code } or { problem, status? }.
function checkUpload(body, who) {
  const error = (status, problem) => ({ status, problem });
  const [assets, assetsProblem] = cleanAssets(body.assets);
  if (assetsProblem) return error(400, assetsProblem);
  // "main": null deploys a static-only project (assets and no code).
  const main = body.main === undefined ? 'index.js' : body.main;
  if (main === null && !assets) return error(400, 'Set "main" to your entry file, or "assets" to a folder of files to serve.');
  const mainProblem = main === null ? null : mainError(main);
  if (mainProblem) return error(400, mainProblem);
  const [vars, varsProblem] = cleanVars(body.vars);
  if (varsProblem) return error(400, varsProblem);
  const [bindings, bindingsProblem] = cleanBindings({ kv: body.kv, buckets: body.buckets, ai: body.ai, databases: body.databases, queues: body.queues, email: body.email, vectors: body.vectors, realtime: body.realtime, workflows: body.workflows, images: body.images, browser: body.browser, challenge: body.challenge }, vars);
  if (bindingsProblem) return error(400, bindingsProblem);
  const [consumers, consumersProblem] = cleanConsumers(body.queues);
  if (consumersProblem) return error(400, consumersProblem);
  if ((consumers.length || bindings.some((b) => b.type === 'queue')) && !DATA_TABLE) return error(503, 'Queues aren’t switched on yet.');
  const [access, accessProblem] = cleanAccess(body.access);
  if (accessProblem) return error(400, accessProblem);
  const [security, securityProblem] = cleanSecurity(body.security);
  if (securityProblem) return error(400, securityProblem);
  const [crons, cronsProblem] = cleanCrons(body.crons, who.plan);
  if (cronsProblem) return error(400, cronsProblem);
  if (crons.length && !SCHEDULE_GROUP) return error(503, 'Cron triggers aren’t switched on yet. Remove "crons" from lyrcloud.json and deploy again.');
  const code = typeof body.code === 'string' && body.code ? Buffer.from(body.code, 'base64') : Buffer.isBuffer(body.code) ? body.code : null;
  if (!code) return error(400, 'Send the code as a base64 zip in "code".');
  if (code.length > MAX_CODE_BYTES) return error(413, `Functions can be at most ${MAX_CODE_BYTES / 1024 / 1024} MB zipped.`);
  let entries;
  try {
    entries = listZip(code);
  } catch (err) {
    if (err instanceof ZipError) return error(400, err.message);
    throw err;
  }
  const archiveProblem = archiveError(entries, main, assets?.dir);
  if (archiveProblem) return error(400, archiveProblem);
  return { settings: { main, vars, bindings, access, security, assets, crons, consumers }, code };
}

// Puts `code` live with `settings` as the function's next release, and keeps a copy for rollback.
async function release(name, who, settings, code, { note = null, rollbackOf = null } = {}) {
  const { main, vars, bindings, access, security, assets, crons, consumers = [] } = settings;
  let item = await getItem(fnKey(name));
  if (item && item.ownerId !== who.userId) return error(409, `${hostFor(name, DOMAIN)} is taken. Choose another name in lyrcloud.json.`);
  if (item?.disabled && !isStaff(who.role)) return error(403, 'This function has been disabled by Lyrcloud. Contact support.');
  if (!item) {
    const limit = limitFor(who.plan);
    const mine = await functionsOf(who.userId);
    if (mine.length >= limit) return error(403, `Your plan includes ${limit} function${limit === 1 ? '' : 's'}. Delete one with \`lyrcloud delete\`, or upgrade your plan.`);
    item = { ...fnKey(name), kind: 'function', name, ownerId: who.userId, ownerEmail: who.email, status: 'deploying', deploys: 0, createdAt: now() };
    try {
      await ddb.send(new PutCommand({ TableName: TABLE, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }));
    } catch (err) {
      if (isConditionFailure(err)) return error(409, `${hostFor(name, DOMAIN)} was just taken. Choose another name.`);
      throw err;
    }
  }

  // Queues first: a queue that another function already consumes stops the deploy before anything changes.
  const producers = (bindings || []).filter((b) => b.type === 'queue').map((b) => b.name);
  if (DATA_TABLE && (consumers.length || producers.length || item.queueConsumers?.length)) {
    try {
      await queues.syncFunction(who.userId, name, consumers, producers, who.plan, item.suspended === true);
    } catch (err) {
      if (err instanceof StorageError) {
        if (!item.deploys) await ddb.send(new DeleteCommand({ TableName: TABLE, Key: fnKey(name) }));
        return error(err.status, err.message);
      }
      throw err;
    }
  }

  // Workflows: this function runs the ones it lists (another function already running one stops the deploy).
  if (DATA_TABLE) {
    try {
      await workflows.syncFunction(who.userId, name, (bindings || []).filter((b) => b.type === 'workflow').map((b) => b.name), who.plan);
    } catch (err) {
      if (err instanceof StorageError) {
        if (!item.deploys) await ddb.send(new DeleteCommand({ TableName: TABLE, Key: fnKey(name) }));
        return error(err.status, err.message);
      }
      throw err;
    }
  }

  const zip = addZipEntry(code, RUNTIME_ENTRY, runtime());
  try {
    await putLambda(name, zip, main, vars, bindings, who.userId, assets, item.secretsVersion || 0);
    const target = await ensureDomain(name);
    await setLyrRecord(hostFor(name, DOMAIN), target);
    await syncSchedules(name, crons, item.suspended === true);
  } catch (err) {
    const message = err instanceof UserError ? err.message : 'The deploy failed on Lyrcloud’s side. Please try again.';
    await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...item, status: item.deploys ? item.status : 'failed', lastError: message, updatedAt: now() } }));
    if (err instanceof UserError) return error(err.statusCode, err.message);
    throw err;
  }
  const version = (item.deploys || 0) + 1;
  const saved = {
    ...item, status: 'live', main, vars, bindings, access: access || undefined, security: security || undefined, assets: assets || undefined,
    crons: crons?.length ? crons : undefined, queueConsumers: consumers.length ? consumers : undefined, codeBytes: code.length, deploys: version, updatedAt: now(), lastError: undefined,
    runtime: RUNTIME_VERSION,
  };
  delete saved.lastError;
  await ddb.send(new PutCommand({ TableName: TABLE, Item: saved }));
  await keepRelease(saved, code, { version, by: who.actor || who.email, note, rollbackOf }).catch((err) => console.error('Couldn’t keep release', name, version, err));
  return json(200, { function: publicFunction(saved), release: version });
}

// ---------------------------------------------------------------- releases

async function keepRelease(item, code, { version, by, note, rollbackOf }) {
  if (!OBJECTS_BUCKET || !DATA_TABLE) return;
  const { name, ownerId } = item;
  await s3.send(new PutObjectCommand({ Bucket: OBJECTS_BUCKET, Key: releaseObjectKey(ownerId, name, version), Body: code, ContentType: 'application/zip' }));
  await ddb.send(new PutCommand({
    TableName: DATA_TABLE,
    Item: {
      pk: releasesPk(ownerId, name), sk: releaseSk(version), version, at: now(), by: by || null, note: note || null, rollbackOf: rollbackOf || null,
      codeBytes: code.length,
      settings: { main: item.main ?? null, vars: item.vars || {}, bindings: item.bindings || [], access: item.access || null, security: item.security || null, assets: item.assets || null, crons: item.crons || [], consumers: item.queueConsumers || [] },
    },
  }));
  // Only the newest few are kept.
  const all = await releasesOf(item);
  for (const old of all.slice(RELEASES_KEPT)) await dropRelease(item, old.version);
}

async function dropRelease(item, version) {
  await s3.send(new DeleteObjectCommand({ Bucket: OBJECTS_BUCKET, Key: releaseObjectKey(item.ownerId, item.name, version) }));
  await ddb.send(new DeleteCommand({ TableName: DATA_TABLE, Key: { pk: releasesPk(item.ownerId, item.name), sk: releaseSk(version) } }));
}

async function releasesOf(item) {
  if (!DATA_TABLE) return [];
  const { Items = [] } = await ddb.send(new QueryCommand({
    TableName: DATA_TABLE, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': releasesPk(item.ownerId, item.name) }, ScanIndexForward: false,
  }));
  return Items.sort((a, b) => b.version - a.version);
}

const publicRelease = (row, current) => ({
  version: row.version, at: row.at, by: row.by, note: row.note, rollbackOf: row.rollbackOf, codeBytes: row.codeBytes,
  main: row.settings?.main ?? null, crons: (row.settings?.crons || []).map((c) => c.cron), current: row.version === current,
});

async function rollback(event, item, who) {
  const body = parseJson(event) || {};
  const all = await releasesOf(item);
  const version = body.version === undefined ? all.find((row) => row.version < (item.deploys || 0))?.version : Number(body.version);
  const row = all.find((r) => r.version === version);
  if (!row) return error(404, version ? `Release ${version} isn’t kept any more. Lyrcloud keeps the last ${RELEASES_KEPT}.` : 'There’s no earlier release to roll back to.');
  if (row.version === item.deploys) return error(400, `Release ${version} is already live.`);
  const object = await s3.send(new GetObjectCommand({ Bucket: OBJECTS_BUCKET, Key: releaseObjectKey(item.ownerId, item.name, version) }));
  const code = Buffer.from(await object.Body.transformToByteArray());
  const settings = { ...row.settings, crons: [] };
  // Crons are checked against today's plan, which may have changed since.
  const [crons, problem] = cleanCrons((row.settings?.crons || []).map((c) => c.cron), who.plan);
  if (problem) return error(400, `Release ${version} can’t come back as it was: ${problem}`);
  settings.crons = crons;
  return release(item.name, who, settings, code, { note: `Rollback to release ${version}`, rollbackOf: version });
}

// ---------------------------------------------------------------- cron triggers

async function schedulesOf(name) {
  const found = [];
  let NextToken;
  do {
    const page = await scheduler.send(new ListSchedulesCommand({ GroupName: SCHEDULE_GROUP, NamePrefix: schedulePrefix(name), NextToken }));
    found.push(...(page.Schedules || []).map((s) => s.Name));
    NextToken = page.NextToken;
  } while (NextToken);
  return found;
}

// Makes the function's schedules match `crons`; paused ones stay but don't fire.
async function syncSchedules(name, crons = [], paused = false) {
  if (!SCHEDULE_GROUP) return;
  const existing = new Set(await schedulesOf(name));
  const target = `arn:aws:lambda:${env.AWS_REGION}:${EXEC_ROLE_ARN.split(':')[4]}:function:${lambdaName(name)}`;
  for (const [index, entry] of crons.entries()) {
    const Name = scheduleName(name, index);
    const input = {
      Name, GroupName: SCHEDULE_GROUP, ScheduleExpression: entry.expression, ScheduleExpressionTimezone: 'UTC',
      FlexibleTimeWindow: { Mode: 'OFF' }, State: paused ? 'DISABLED' : 'ENABLED',
      Target: { Arn: target, RoleArn: SCHEDULER_ROLE_ARN, Input: JSON.stringify(scheduledEvent(entry.cron)), RetryPolicy: { MaximumRetryAttempts: 0 } },
      Description: `Lyrcloud cron ${entry.cron}`,
    };
    await patiently(() => scheduler.send(existing.has(Name) ? new UpdateScheduleCommand(input) : new CreateScheduleCommand(input)));
    existing.delete(Name);
  }
  for (const Name of existing) {
    try {
      await patiently(() => scheduler.send(new DeleteScheduleCommand({ Name, GroupName: SCHEDULE_GROUP })));
    } catch (err) {
      if (err.name !== 'ResourceNotFoundException') throw err;
    }
  }
}

// ---------------------------------------------------------------- secrets

async function secretsList(item) {
  const { Items = [] } = await ddb.send(new QueryCommand({
    TableName: DATA_TABLE, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': secretsPk(item.ownerId, item.name) },
  }));
  return Items.map((row) => ({ name: row.sk, updatedAt: row.updatedAt, digest: row.digest })).sort((a, b) => a.name.localeCompare(b.name));
}

// After a change, running copies are replaced (a new LYR_SECRETS value) so the next request sees it.
async function secretsChanged(item, count) {
  const saved = { ...item, secretsVersion: (item.secretsVersion || 0) + 1, secretCount: count, updatedAt: now() };
  await ddb.send(new PutCommand({ TableName: TABLE, Item: saved }));
  if (item.status === 'live') {
    const FunctionName = lambdaName(item.name);
    await waitUntilReady(FunctionName);
    const Environment = await environmentFor({ ...saved, ownerId: item.ownerId });
    await patiently(() => lambda.send(new UpdateFunctionConfigurationCommand({ FunctionName, Environment })));
  }
  return saved;
}

async function secretRoutes(event, method, item, key, who) {
  if (item.ownerId !== who.userId && who.role !== 'superadmin') return error(403, 'Only the owner can see or change this function’s secrets.');
  if (!DATA_TABLE) return error(503, 'Secrets aren’t switched on.');
  if (!key && method === 'GET') return json(200, { secrets: await secretsList(item) });
  if (!key) return error(404, 'not_found');
  const problem = secretNameError(key);
  if (problem) return error(400, problem);
  const pk = secretsPk(item.ownerId, item.name);
  if (method === 'PUT') {
    const body = parseJson(event);
    if (!body) return error(400, 'Invalid JSON body.');
    const valueProblem = secretValueError(body.value);
    if (valueProblem) return error(400, valueProblem);
    const list = await secretsList(item);
    if (!list.some((s) => s.name === key) && list.length >= MAX_SECRETS) return error(403, `A function can have at most ${MAX_SECRETS} secrets.`);
    const secret = await platformSecret();
    // A short fingerprint so people can tell which value is set, without revealing it.
    const digest = createHmac('sha256', secret).update(`${pk}/${key}/${body.value}`).digest('hex').slice(0, 8);
    await ddb.send(new PutCommand({ TableName: DATA_TABLE, Item: { pk, sk: key, value: sealSecret(secret, { owner: item.ownerId, fn: item.name, name: key }, body.value), digest, updatedAt: now(), by: who.email || null } }));
    const saved = await secretsChanged(item, list.some((s) => s.name === key) ? list.length : list.length + 1);
    return json(200, { secret: { name: key, digest }, function: publicFunction(saved) });
  }
  if (method === 'DELETE') {
    const list = await secretsList(item);
    if (!list.some((s) => s.name === key)) return error(404, `${item.name} has no secret called ${key}.`);
    await ddb.send(new DeleteCommand({ TableName: DATA_TABLE, Key: { pk, sk: key } }));
    const saved = await secretsChanged(item, list.length - 1);
    return json(200, { deleted: key, function: publicFunction(saved) });
  }
  return error(404, 'not_found');
}

async function dropSecretsAndReleases(item) {
  if (!DATA_TABLE) return;
  for (const s of await secretsList(item)) await ddb.send(new DeleteCommand({ TableName: DATA_TABLE, Key: { pk: secretsPk(item.ownerId, item.name), sk: s.name } }));
  if (OBJECTS_BUCKET) for (const r of await releasesOf(item)) await dropRelease(item, r.version);
}

// ---------------------------------------------------------------- deploy tokens

async function tokensOf(item) {
  if (!DATA_TABLE) return [];
  const { Items = [] } = await ddb.send(new QueryCommand({
    TableName: DATA_TABLE, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': tokensPk(item.ownerId, item.name) },
  }));
  const rows = [];
  for (const row of Items) {
    const full = await getItem(tokenKey(row.sk), DATA_TABLE);
    if (full) rows.push(full);
  }
  return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

const publicToken = (row) => ({ id: row.id, label: row.label || null, createdAt: row.createdAt, createdBy: row.createdBy || null, lastUsedAt: row.lastUsedAt || null });

async function dropToken(item, id) {
  await ddb.send(new DeleteCommand({ TableName: DATA_TABLE, Key: tokenKey(id) }));
  await ddb.send(new DeleteCommand({ TableName: DATA_TABLE, Key: { pk: tokensPk(item.ownerId, item.name), sk: id } }));
}

async function dropTokens(item) {
  for (const row of await tokensOf(item)) await dropToken(item, row.id);
}

async function tokenRoutes(event, method, item, id, who) {
  if (who.viaToken) return error(403, 'Deploy tokens can’t manage tokens.');
  if (item.ownerId !== who.userId && who.role !== 'superadmin') return error(403, 'Only the owner can manage this function’s deploy tokens.');
  if (!DATA_TABLE) return error(503, 'Deploy tokens aren’t switched on.');
  if (!id && method === 'GET') return json(200, { tokens: (await tokensOf(item)).map(publicToken), max: MAX_TOKENS });
  if (!id && method === 'POST') {
    const body = parseJson(event) || {};
    const problem = labelError(body.label);
    if (problem) return error(400, problem);
    if ((await tokensOf(item)).length >= MAX_TOKENS) return error(403, `A function can have at most ${MAX_TOKENS} deploy tokens. Revoke one first.`);
    const made = newToken();
    const row = { ...tokenKey(made.id), id: made.id, hash: made.hash, owner: item.ownerId, fn: item.name, label: body.label || null, createdAt: now(), createdBy: who.email || null };
    await ddb.send(new PutCommand({ TableName: DATA_TABLE, Item: row }));
    await ddb.send(new PutCommand({ TableName: DATA_TABLE, Item: { pk: tokensPk(item.ownerId, item.name), sk: made.id, createdAt: row.createdAt } }));
    return json(200, { token: made.token, ...publicToken(row) });
  }
  if (id && method === 'DELETE') {
    const row = await getItem(tokenKey(id), DATA_TABLE);
    if (!row || row.owner !== item.ownerId || row.fn !== item.name) return error(404, `${item.name} has no token ${id}.`);
    await dropToken(item, id);
    return json(200, { revoked: id });
  }
  return error(404, 'not_found');
}

// /ci/functions/<name>… with a deploy token: checked, then handled as the owner would be, within the
// few actions tokens may take.
async function ciRoutes(event, method, path) {
  const header = event.headers?.authorization || event.headers?.Authorization || '';
  const parsed = parseToken(header.replace(/^Bearer\s+/i, ''));
  if (!parsed || !DATA_TABLE) return error(401, 'Send a deploy token as Authorization: Bearer lyr_…');
  const row = await getItem(tokenKey(parsed.id), DATA_TABLE);
  if (!row || !secretMatches(parsed.secret, row.hash)) return error(401, 'This deploy token isn’t valid or has been revoked.');
  const inner = path.slice('/ci'.length);
  const match = inner.match(/^\/functions\/([^/]+)(\/[a-z-]+)?$/);
  if (!match || decodeURIComponent(match[1]).toLowerCase() !== row.fn) return error(403, `This token only works for ${row.fn}.`);
  if (!tokenMayCall(method, match[2] || '')) return error(403, 'Deploy tokens can deploy, read status, releases and logs, and roll back. Use your own sign-in for anything else.');
  const item = await getItem(fnKey(row.fn));
  if (!item || item.ownerId !== row.owner) return error(401, 'This deploy token’s function no longer exists.');
  const profile = (await ddb.send(new GetCommand({ TableName: USERS_TABLE, Key: { userId: row.owner } }))).Item || { userId: row.owner };
  if (profile.disabled === true) return error(403, 'This account has been disabled.');
  const who = {
    userId: row.owner, profile, role: roleFor(profile, SUPER_ADMIN_EMAIL), plan: planFor(profile), email: profile.email || null,
    viaToken: row.id, actor: `CI token ${row.label || row.id}`,
  };
  // Last used, at most once a minute.
  if (!row.lastUsedAt || Date.now() - Date.parse(row.lastUsedAt) > 60_000) {
    await ddb.send(new PutCommand({ TableName: DATA_TABLE, Item: { ...row, lastUsedAt: now() } })).catch((err) => console.error('Token last-used update failed', err));
  }
  // Logged in the owner's audit log as "CI token <label>", described like the signed-in route it stands for.
  const asSignedIn = { ...event, requestContext: { ...event.requestContext, http: { ...event.requestContext?.http, path: inner } } };
  return audit.audited(who, asSignedIn, () => functionRoutes(event, method, inner, who).catch(failed));
}

// ---------------------------------------------------------------- suspend and resume

async function setSuspended(item, suspended) {
  const saved = { ...item, suspended: suspended || undefined, updatedAt: now() };
  if (!suspended) delete saved.suspended;
  await ddb.send(new PutCommand({ TableName: TABLE, Item: saved }));
  await syncSchedules(item.name, item.crons || [], suspended);
  // Queue messages wait while the consumer is suspended and are delivered when it resumes.
  if (DATA_TABLE && item.queueConsumers?.length) await queues.setConsumerPaused(item.ownerId, item.name, suspended);
  return json(200, { function: publicFunction(saved) });
}

// ---------------------------------------------------------------- metrics

const METRIC_RANGES = { '1h': { ms: 3_600_000, period: 60 }, '24h': { ms: 86_400_000, period: 900 }, '7d': { ms: 7 * 86_400_000, period: 3600 } };

async function readMetrics(event, item) {
  const range = METRIC_RANGES[event.queryStringParameters?.range || '24h'] ? event.queryStringParameters?.range || '24h' : null;
  if (!range) return error(400, 'Use range=1h, 24h or 7d.');
  const { ms, period } = METRIC_RANGES[range];
  const end = new Date(Math.ceil(Date.now() / (period * 1000)) * period * 1000);
  const start = new Date(end.getTime() - ms);
  const metric = (Id, MetricName, Stat) => ({
    Id, ReturnData: true,
    MetricStat: { Metric: { Namespace: 'AWS/Lambda', MetricName, Dimensions: [{ Name: 'FunctionName', Value: lambdaName(item.name) }] }, Period: period, Stat },
  });
  const res = await cloudwatch.send(new GetMetricDataCommand({
    StartTime: start, EndTime: end, ScanBy: 'TimestampAscending',
    MetricDataQueries: [metric('requests', 'Invocations', 'Sum'), metric('errors', 'Errors', 'Sum'), metric('p50', 'Duration', 'p50'), metric('p95', 'Duration', 'p95')],
  }));
  // Every period gets a point (stamped with its start), so charts have no gaps where nothing ran.
  const times = [];
  for (let t = start.getTime(); t < end.getTime(); t += period * 1000) times.push(t);
  const series = {};
  for (const result of res.MetricDataResults || []) {
    const byTime = new Map((result.Timestamps || []).map((stamp, i) => [new Date(stamp).getTime(), result.Values[i]]));
    series[result.Id] = times.map((t) => {
      const v = byTime.get(t);
      return v === undefined ? (result.Id.startsWith('p') ? null : 0) : Math.round(v * 100) / 100;
    });
  }
  const sum = (list = []) => list.reduce((a, b) => a + (b || 0), 0);
  return json(200, {
    range, period, times: times.map((t) => new Date(t).toISOString()), series,
    totals: { requests: sum(series.requests), errors: sum(series.errors) },
  });
}

async function readLogs(event, name) {
  const query = event.queryStringParameters || {};
  const startTime = parseSince(query.since);
  if (startTime === null) return error(400, 'Use since like 15m, 2h or 1d.');
  try {
    const page = await logs.send(new FilterLogEventsCommand({
      logGroupName: `/aws/lambda/${lambdaName(name)}`,
      startTime,
      limit: Math.min(Number(query.limit) || 500, 1000),
      ...(query.next ? { nextToken: query.next } : {}),
    }));
    const events = (page.events || [])
      .filter((line) => !/^(START|END|REPORT|INIT_START) RequestId|^INIT_START/.test(line.message || ''))
      .map((line) => ({ id: line.eventId, time: new Date(line.timestamp).toISOString(), message: (line.message || '').replace(/\n$/, '') }));
    return json(200, { events, next: page.nextToken || null });
  } catch (err) {
    if (err.name === 'ResourceNotFoundException') return json(200, { events: [], next: null });
    throw err;
  }
}

async function functionRoutes(event, method, path, who) {
  if (path === '/functions' && method === 'GET') {
    const items = (await functionsOf(who.userId)).sort((a, b) => a.name.localeCompare(b.name));
    return json(200, { functions: items.map(publicFunction), limit: limitFor(who.plan), plan: who.plan, domain: DOMAIN });
  }
  const match = path.match(/^\/functions\/([^/]+)(\/logs|\/access-log|\/security-log|\/purge|\/releases|\/rollback|\/suspend|\/resume|\/metrics|\/secrets(?:\/[^/]+)?|\/tokens(?:\/[^/]+)?)?$/);
  if (!match) return error(404, 'not_found');
  const name = decodeURIComponent(match[1]).toLowerCase();
  const problem = functionNameError(name);
  if (problem) return error(400, problem);
  if (method === 'PUT' && !match[2]) return deploy(event, name, who);

  const item = await getItem(fnKey(name));
  const mayRead = item && (item.ownerId === who.userId || isStaff(who.role));
  if (!mayRead) return error(404, `You have no function called ${name}.`);
  if (match[2] === '/logs' && method === 'GET') return readLogs(event, name);
  if (match[2] === '/access-log' && method === 'GET') return readAccessLog(event, item);
  if (match[2] === '/security-log' && method === 'GET') return readSecurityLog(event, item);
  if (match[2] === '/purge' && method === 'POST') {
    if (item.ownerId !== who.userId && who.role !== 'superadmin') return error(403, 'Only the owner can purge this function’s cache.');
    return purgeCache(event, item);
  }
  const owner = item.ownerId === who.userId || who.role === 'superadmin';
  if (match[2]?.startsWith('/tokens')) return tokenRoutes(event, method, item, match[2].slice('/tokens/'.length), who);
  if (match[2]?.startsWith('/secrets')) return secretRoutes(event, method, item, match[2].slice('/secrets/'.length) ? decodeURIComponent(match[2].slice('/secrets/'.length)) : '', who);
  if (match[2] === '/releases' && method === 'GET') {
    return json(200, { releases: (await releasesOf(item)).map((row) => publicRelease(row, item.deploys)), kept: RELEASES_KEPT });
  }
  if (match[2] === '/metrics' && method === 'GET') return readMetrics(event, item);
  if (['/rollback', '/suspend', '/resume'].includes(match[2]) && method === 'POST') {
    if (!owner) return error(403, 'Only the owner can change this function.');
    if (item.disabled && !isStaff(who.role)) return error(403, 'This function has been disabled by Lyrcloud. Contact support.');
    if (match[2] === '/rollback') {
      if (!OBJECTS_BUCKET) return error(503, 'Releases aren’t switched on.');
      return rollback(event, item, who);
    }
    return setSuspended(item, match[2] === '/suspend');
  }
  if (!match[2] && method === 'GET') {
    return json(200, { function: publicFunction(item), limits: { crons: cronLimitsFor(who.plan), releasesKept: RELEASES_KEPT, secrets: MAX_SECRETS } });
  }
  if (!match[2] && method === 'DELETE') {
    if (item.ownerId !== who.userId && who.role !== 'superadmin') return error(403, 'Only the owner can delete this function.');
    await syncSchedules(name, [], true);
    await dropSecretsAndReleases(item);
    await dropTokens(item);
    if (DATA_TABLE && item.queueConsumers?.length) await queues.detachFunction(item.ownerId, name);
    if (DATA_TABLE) await workflows.detachFunction(item.ownerId, name);
    await removeFunctionResources(name);
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: fnKey(name) }));
    return json(200, { deleted: name });
  }
  return error(404, 'not_found');
}

// ---------------------------------------------------------------- storage routes (CLI)

function segments(event) {
  // rawPath keeps %2F inside keys; each segment is decoded on its own.
  const raw = event.rawPath || event.requestContext?.http?.path || '';
  return raw.split('/').filter((part, i) => i > 0).map((part) => decodeURIComponent(part));
}

async function storageRoutes(event, method, who) {
  const parts = segments(event);
  const query = event.queryStringParameters || {};
  if (parts.length === 1 && method === 'GET') {
    const kv = new Set();
    const buckets = new Set();
    for (const fn of await functionsOf(who.userId)) {
      for (const binding of fn.bindings || []) {
        if (binding.type === 'kv') kv.add(binding.name);
        else if (binding.type === 'bucket') buckets.add(binding.name);
      }
    }
    return json(200, { kv: [...kv].sort(), buckets: [...buckets].sort() });
  }
  const [, kind, store, collection, ...rest] = parts;
  const key = rest.join('/');
  const call = (request) => perform(who.userId, { store, ...request });
  if (kind === 'kv' && collection === 'keys') {
    if (!key && method === 'GET') return json(200, await call({ op: 'kv.list', options: { prefix: query.prefix, cursor: query.cursor, limit: query.limit } }));
    if (key && method === 'GET') {
      const found = await call({ op: 'kv.get', key });
      return found ? json(200, found) : error(404, `No key ${key} in ${store}.`);
    }
    if (key && method === 'PUT') {
      const body = parseJson(event);
      if (!body) return error(400, 'Invalid JSON body.');
      await call({ op: 'kv.put', key, value: body.value, options: { expirationTtl: body.expirationTtl, metadata: body.metadata } });
      return json(200, { ok: true });
    }
    if (key && method === 'DELETE') return json(200, await call({ op: 'kv.delete', key }));
  }
  if (kind === 'buckets' && collection === 'objects') {
    if (!key && method === 'GET') return json(200, await call({ op: 'object.list', options: { prefix: query.prefix, cursor: query.cursor, delimiter: query.delimiter, limit: query.limit } }));
    if (key && method === 'GET') {
      const found = await call({ op: 'object.get', key });
      return found ? json(200, found) : error(404, `No object ${key} in ${store}.`);
    }
    if (key && method === 'PUT') {
      const body = parseJson(event);
      if (!body) return error(400, 'Invalid JSON body.');
      return json(200, await call({ op: 'object.put', key, value: body.body, options: { contentType: body.contentType } }));
    }
    if (key && method === 'DELETE') return json(200, await call({ op: 'object.delete', key }));
  }
  return error(404, 'not_found');
}

// ---------------------------------------------------------------- access

async function logAccess(item, entry) {
  const at = new Date();
  await ddb.send(new PutCommand({
    TableName: DATA_TABLE,
    Item: {
      pk: `access#${item.ownerId}#${item.name}`, sk: `${at.toISOString()}#${newNonce()}`,
      ...entry, expiresAt: Math.floor(at.getTime() / 1000) + ACCESS_LOG_DAYS * 86400,
    },
  }));
}

async function grantAccess(event, who) {
  const body = parseJson(event);
  const request = verifyAccess(await platformSecret(), 'request', body?.to);
  if (!request) return error(400, 'This sign-in link has expired. Open the function’s address again.');
  const item = await getItem(fnKey(request.fn));
  if (!item) return error(404, 'That function no longer exists.');
  const host = hostFor(item.name, DOMAIN);
  if (!item.access) return json(200, { url: `https://${host}${request.ret}` });
  const email = who.email || null;
  if (!email) return error(400, 'Your Lyrcloud account has no email address. Add one in Account settings.');
  const allowed = isAllowed(item.access, email, item.ownerEmail);
  await logAccess(item, { email, allowed, path: request.ret.slice(0, 300), ip: event.requestContext?.http?.sourceIp || null, userAgent: String(event.headers?.['user-agent'] || '').slice(0, 300) });
  if (!allowed) return json(403, { error: `${email} isn’t allowed to open ${host}. Ask its owner to add you.`, email, host });
  const ticket = sign(await platformSecret(), 'ticket', { fn: item.name, email, ret: request.ret, nonce: newNonce() }, TICKET_SECONDS);
  return json(200, { url: `https://${host}/__lyrcloud/access?ticket=${encodeURIComponent(ticket)}`, email, host });
}

async function readAccessLog(event, item) {
  const since = parseSince(event.queryStringParameters?.since || '7d');
  if (since === null) return error(400, 'Use since like 1h, 7d or 30d.');
  const { Items = [] } = await ddb.send(new QueryCommand({
    TableName: DATA_TABLE,
    KeyConditionExpression: 'pk = :pk AND sk >= :since',
    ExpressionAttributeValues: { ':pk': `access#${item.ownerId}#${item.name}`, ':since': new Date(since).toISOString() },
    ScanIndexForward: false,
    Limit: 500,
  }));
  return json(200, { events: Items.map((row) => ({ time: row.sk.split('#')[0], email: row.email, allowed: row.allowed, path: row.path, ip: row.ip })) });
}

// ---------------------------------------------------------------- cache

// The router keeps cached responses under pk "cache#<name>#<deploys>.<cacheVersion>", sk the path and
// query. A new deploy, or a full purge (a new cacheVersion), starts an empty cache; old entries expire.
export const cacheVersionOf = (item) => `${item.deploys || 0}.${item.cacheVersion || 0}`;

async function purgeCache(event, item) {
  const body = parseJson(event) || {};
  const pk = `cache#${item.name}#${cacheVersionOf(item)}`;
  if (typeof body.path === 'string') {
    if (!body.path.startsWith('/')) return error(400, 'path must start with /.');
    await ddb.send(new DeleteCommand({ TableName: DATA_TABLE, Key: { pk, sk: body.path } }));
    return json(200, { purged: 'path', path: body.path });
  }
  if (typeof body.prefix === 'string') {
    if (!body.prefix.startsWith('/')) return error(400, 'prefix must start with /.');
    let count = 0;
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(new QueryCommand({
        TableName: DATA_TABLE, KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)', ExpressionAttributeValues: { ':pk': pk, ':p': body.prefix },
        ProjectionExpression: 'pk, sk', ExclusiveStartKey,
      }));
      for (const row of page.Items || []) {
        await ddb.send(new DeleteCommand({ TableName: DATA_TABLE, Key: { pk: row.pk, sk: row.sk } }));
        count += 1;
      }
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey && count < 10_000);
    return json(200, { purged: 'prefix', prefix: body.prefix, count });
  }
  const saved = { ...item, cacheVersion: (item.cacheVersion || 0) + 1, updatedAt: now() };
  await ddb.send(new PutCommand({ TableName: TABLE, Item: saved }));
  return json(200, { purged: 'all' });
}

async function readSecurityLog(event, item) {
  const since = parseSince(event.queryStringParameters?.since || '7d');
  if (since === null) return error(400, 'Use since like 1h, 7d or 30d.');
  const { Items = [] } = await ddb.send(new QueryCommand({
    TableName: DATA_TABLE,
    KeyConditionExpression: 'pk = :pk AND sk >= :since',
    ExpressionAttributeValues: { ':pk': `sec#${item.ownerId}#${item.name}`, ':since': new Date(since).toISOString() },
    ScanIndexForward: false,
    Limit: 500,
  }));
  return json(200, { events: Items.map((row) => ({ time: row.sk.split('#')[0], rule: row.rule, action: row.action, ip: row.ip, method: row.method, path: row.path, userAgent: row.userAgent })) });
}

async function aiRoutes(event, method, path, who) {
  if (path === '/ai/models' && method === 'GET') return json(200, { models: listModels(who.plan), plan: who.plan });
  if (path === '/ai/usage' && method === 'GET') {
    const when = event.queryStringParameters?.month;
    if (when && !/^\d{4}-\d{2}$/.test(when)) return error(400, 'Use month=YYYY-MM.');
    return json(200, { ...(await usageOf(who.userId, when || undefined)), plan: who.plan, limits: aiLimitsFor(who.plan) });
  }
  if ((path === '/ai/run' || path === '/ai/embed') && method === 'POST') {
    const body = parseJson(event);
    if (!body) return error(400, 'Invalid JSON body.');
    return json(200, await performAny(who.userId, { op: path === '/ai/run' ? 'ai.run' : 'ai.embed', model: body.model, input: body.input, options: body.options || {} }));
  }
  return error(404, 'not_found');
}

async function adminRoutes(method, path, who) {
  if (!isStaff(who.role)) return error(403, 'Staff only.');
  if (path === '/admin/functions' && method === 'GET') {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(new ScanCommand({ TableName: TABLE, FilterExpression: '#k = :f', ExpressionAttributeNames: { '#k': 'kind' }, ExpressionAttributeValues: { ':f': 'function' }, ExclusiveStartKey }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    const certificate = await getItem(CERT_KEY);
    return json(200, {
      functions: items.sort((a, b) => a.name.localeCompare(b.name)).map((item) => ({ ...publicFunction(item), ownerEmail: item.ownerEmail || null })),
      certificate: certificate ? { notAfter: certificate.notAfter, issuedAt: certificate.issuedAt } : null,
    });
  }
  return error(404, 'not_found');
}

// ---------------------------------------------------------------- SQL databases (db-routes.mjs)

export const databases = createDbRoutes({
  ddb, json, error, parseJson, now, dataTable: DATA_TABLE, creditTable: env.CREDIT_TABLE_NAME, engine: dbEngine,
  performAny: (owner, request) => performAny(owner, request), cap: Number(env.DB_GLOBAL_CAP) || undefined,
});

async function planOfOwner(userId) {
  const profile = (await ddb.send(new GetCommand({ TableName: USERS_TABLE, Key: { userId } }))).Item || { userId };
  return planFor(profile);
}

// ---------------------------------------------------------------- entry

export const handler = async (event) => {
  if (event.task === 'monitor-run') return monitors.run();
  if (event.task === 'links-stats') return links.stats();
  if (event.task === 'db-meter') return databases.meter({ planOf: planOfOwner });
  if (event.source === 'aws.ses') return email.onEvent(event);
  if (event.task === 'renew-certificate' || event.source === 'aws.events') {
    const cert = await ensureCertificate({ force: event.force === true });
    const domainsRemoved = DATA_TABLE ? await cleanupDomains() : 0;
    return { arn: cert.arn, notAfter: cert.notAfter, domainsRemoved };
  }
  const method = event.requestContext?.http?.method;
  const path = event.requestContext?.http?.path || '';
  try {
    if (path.startsWith('/ci/')) return await ciRoutes(event, method, path);
    if (path === '/challenge/v1/verify' && (method === 'POST' || method === 'GET')) return await challenge.verifyRoute(event);
    if (path.startsWith('/status/') && method === 'GET') return await monitors.statusRoute(path);
    const who = await caller(event);
    if (!who) return error(401, 'Sign in again with `lyrcloud login`.');
    if (who.profile.disabled === true && who.role !== 'superadmin') return error(403, 'This account has been disabled.');
    // Every change lands in the account's audit log (shared with the domains API; see domains/audit.mjs).
    return await audit.audited(who, event, () => signedInRoutes(event, method, path, who));
  } catch (err) {
    return failed(err);
  }
};

function failed(err) {
  console.error('Functions API failed', err);
  if (err instanceof UserError) return error(err.statusCode, err.message);
  if (err instanceof StorageError) return error(err.status, err.message);
  if (err instanceof URIError) return error(400, 'That key isn’t encoded correctly.');
  return error(500, 'Something went wrong on Lyrcloud’s side. Please try again.');
}

// Errors become responses here, so the audit log sees the status the caller got.
async function signedInRoutes(event, method, path, who) {
  try {
    if (path.startsWith('/admin/')) return await adminRoutes(method, path, who);
    if (path === '/functions' || path.startsWith('/functions/')) return await functionRoutes(event, method, path, who);
    if (path === '/storage' || path.startsWith('/storage/')) return await storageRoutes(event, method, who);
    if (path.startsWith('/ai/')) return await aiRoutes(event, method, path, who);
    if (path === '/databases' || path.startsWith('/databases/')) return await databases.routes(event, method, path, who);
    if (path === '/queues' || path.startsWith('/queues/')) return await queues.routes(event, method, path, who, { json, error, parseJson });
    if (path === '/email' || path.startsWith('/email/')) return await email.routes(event, method, path, who, { json, error, parseJson });
    if (path === '/vectors' || path.startsWith('/vectors/')) return await vectors.routes(event, method, path, who, { json, error, parseJson });
    if (path === '/realtime' || path.startsWith('/realtime/')) return await realtime.routes(event, method, path, who, { json, error, parseJson });
    if (path === '/workflows' || path.startsWith('/workflows/')) return await workflows.routes(event, method, path, who, { json, error, parseJson });
    if (path === '/images' || path.startsWith('/images/')) return await images.routes(event, method, path, who, { json, error, parseJson });
    if (path === '/browser' || path.startsWith('/browser/')) return await browser.routes(event, method, path, who, { json, error, parseJson });
    if (path === '/challenge' || path.startsWith('/challenge/')) return await challenge.routes(event, method, path, who, { json, error, parseJson });
    if (path === '/monitors' || path.startsWith('/monitors/')) return await monitors.routes(event, method, path, who, { json, error, parseJson });
    if (path === '/links' || path.startsWith('/links/')) return await links.routes(event, method, path, who, { json, error, parseJson });
    if (path === '/backups' || path.startsWith('/backups/')) return await accountBackups.routes(event, method, path, who, { json, error, parseJson });
    if (path === '/access/grant' && method === 'POST') return await grantAccess(event, who);
    return error(404, 'not_found');
  } catch (err) {
    return failed(err);
  }
}
