// Edge Functions API with DynamoDB, Lambda, API Gateway, ACM, CloudWatch Logs and Secrets Manager faked.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ACMClient } from '@aws-sdk/client-acm';
import { ApiGatewayV2Client } from '@aws-sdk/client-apigatewayv2';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createRoot } from '../domains/lyrca.mjs';

Object.assign(process.env, {
  TABLE_NAME: 'functions', USERS_TABLE_NAME: 'users', DOMAINS_TABLE_NAME: 'domains', FUNCTIONS_DOMAIN: 'dev.lyr',
  EXEC_ROLE_ARN: 'arn:aws:iam::1:role/exec', INGRESS_API_ID: 'ingress', LYR_CA_SECRET_NAME: 'ca',
  PLATFORM_SECRET: 'test-secret', PLATFORM_FUNCTION: 'lyrcloud-functions-platform', DATA_TABLE_NAME: 'data',
  CREDIT_TABLE_NAME: 'credit', OBJECTS_BUCKET: 'objects', SCHEDULE_GROUP: 'lyrcloud-functions', SCHEDULER_ROLE_ARN: 'arn:aws:iam::1:role/scheduler', AWS_REGION: 'us-east-1',
  PLATFORM_FUNCTION_ARN: 'arn:aws:lambda:us-east-1:1:function:lyrcloud-functions-platform',
});
const { S3Client } = await import('@aws-sdk/client-s3');
const { SchedulerClient } = await import('@aws-sdk/client-scheduler');
let objects; // key -> Buffer
let schedules; // name -> input
S3Client.prototype.send = async function send(command) {
  const name = command.constructor.name;
  const { Key } = command.input;
  if (name === 'PutObjectCommand') { objects.set(Key, Buffer.from(command.input.Body)); return {}; }
  if (name === 'GetObjectCommand') {
    const body = objects.get(Key);
    if (!body) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
    return { Body: { transformToByteArray: async () => new Uint8Array(body) } };
  }
  if (name === 'DeleteObjectCommand') { objects.delete(Key); return {}; }
  throw new Error(`unexpected ${name}`);
};
SchedulerClient.prototype.send = async function send(command) {
  const name = command.constructor.name;
  const input = command.input;
  if (name === 'ListSchedulesCommand') return { Schedules: [...schedules.keys()].filter((n) => n.startsWith(input.NamePrefix)).map((Name) => ({ Name })) };
  if (name === 'CreateScheduleCommand' || name === 'UpdateScheduleCommand') {
    assert.equal(name === 'CreateScheduleCommand', !schedules.has(input.Name));
    schedules.set(input.Name, input);
    return {};
  }
  if (name === 'DeleteScheduleCommand') { schedules.delete(input.Name); return {}; }
  throw new Error(`unexpected ${name}`);
};
const { handler, timing } = await import('./index.mjs');
const { createZip, listZip } = await import('./zip.mjs');
timing.sleep = async () => {};

const root = createRoot();
let tables; // table -> Map("pk|sk" -> item)
let users;
let lambdas; // name -> { zip, env, state }
let domains; // host -> { mappings: [], target }
let certs;
let logGroups;
let throttleDomains;
let invokes; // async invocations [{ fn, event }]

const k = (key) => `${key.pk}|${key.sk}`;
const table = (name) => (tables[name] ??= new Map());
const awsError = (name) => Object.assign(new Error(name), { name });

DynamoDBDocumentClient.prototype.send = async function send(command) {
  const name = command.constructor.name;
  const input = command.input;
  if (input.TableName === 'users') return { Item: structuredClone(users.get(input.Key.userId)) };
  const t = table(input.TableName);
  if (name === 'GetCommand') return { Item: structuredClone(t.get(k(input.Key))) };
  if (name === 'PutCommand') {
    const existing = t.get(k(input.Item));
    const cond = input.ConditionExpression;
    if (cond === 'attribute_not_exists(pk)' && existing) throw awsError('ConditionalCheckFailedException');
    if (cond === 'attribute_not_exists(fnVersion)' && existing?.fnVersion) throw awsError('ConditionalCheckFailedException');
    if (cond === 'fnVersion = :v' && existing?.fnVersion !== input.ExpressionAttributeValues[':v']) throw awsError('ConditionalCheckFailedException');
    t.set(k(input.Item), structuredClone(input.Item));
    return {};
  }
  if (name === 'DeleteCommand') {
    t.delete(k(input.Key));
    return {};
  }
  if (name === 'QueryCommand' && input.ExpressionAttributeValues[':pk']) {
    return { Items: [...t.values()].filter((item) => item.pk === input.ExpressionAttributeValues[':pk']) };
  }
  if (name === 'QueryCommand') {
    const owner = input.ExpressionAttributeValues[':o'];
    return { Items: [...t.values()].filter((item) => item.ownerId === owner) };
  }
  if (name === 'ScanCommand') return { Items: [...t.values()].filter((item) => item.kind === 'function') };
  if (name === 'UpdateCommand') {
    const values = input.ExpressionAttributeValues;
    const item = structuredClone(t.get(k(input.Key)) || { ...input.Key });
    if (input.ConditionExpression === 'cents >= :c' && !((item.cents || 0) >= values[':c'])) throw awsError('ConditionalCheckFailedException');
    if (input.ConditionExpression === 'attribute_not_exists(sent) OR sent <= :room' && item.sent !== undefined && !(item.sent <= values[':room'])) throw awsError('ConditionalCheckFailedException');
    if (input.ConditionExpression === 'attribute_not_exists(messages) OR messages <= :room' && item.messages !== undefined && !(item.messages <= values[':room'])) throw awsError('ConditionalCheckFailedException');
    const set = /SET (.+?)(?: ADD|$)/.exec(input.UpdateExpression)?.[1] || '';
    for (const part of set.split(',').map((p) => p.trim()).filter(Boolean)) {
      const [field, ref] = part.split(/\s*=\s*/);
      if (/^:\w+$/.test(ref)) item[field] = values[ref];
    }
    const add = /ADD (.+?)(?: SET|$)/.exec(input.UpdateExpression)?.[1] || '';
    for (const part of add.split(',').map((p) => p.trim()).filter(Boolean)) {
      const [field, ref] = part.split(/\s+/);
      item[field] = (item[field] || 0) + values[ref];
    }
    t.set(k(input.Key), item);
    return { Attributes: structuredClone(item) };
  }
  throw new Error(`unexpected ${name}`);
};

LambdaClient.prototype.send = async function send(command) {
  const name = command.constructor.name;
  const { FunctionName } = command.input;
  if (name === 'GetFunctionConfigurationCommand') {
    if (!lambdas.has(FunctionName)) throw awsError('ResourceNotFoundException');
    return { State: 'Active', LastUpdateStatus: 'Successful' };
  }
  if (name === 'CreateFunctionCommand') {
    lambdas.set(FunctionName, { zip: command.input.Code.ZipFile, env: command.input.Environment.Variables, handler: command.input.Handler });
    return {};
  }
  if (name === 'UpdateFunctionCodeCommand') {
    lambdas.get(FunctionName).zip = command.input.ZipFile;
    return {};
  }
  if (name === 'UpdateFunctionConfigurationCommand') {
    lambdas.get(FunctionName).env = command.input.Environment.Variables;
    return {};
  }
  if (name === 'InvokeCommand') {
    assert.equal(command.input.InvocationType, 'Event');
    invokes.push({ fn: FunctionName, event: JSON.parse(Buffer.from(command.input.Payload).toString()) });
    return { StatusCode: 202 };
  }
  if (name === 'DeleteFunctionCommand') {
    lambdas.delete(FunctionName);
    return {};
  }
  throw new Error(`unexpected ${name}`);
};

ApiGatewayV2Client.prototype.send = async function send(command) {
  const name = command.constructor.name;
  const { DomainName } = command.input;
  const configs = (host) => ({ DomainNameConfigurations: [{ ApiGatewayDomainName: domains.get(host).target }] });
  if (name === 'GetDomainNameCommand') {
    if (!domains.has(DomainName)) throw awsError('NotFoundException');
    return configs(DomainName);
  }
  if (name === 'CreateDomainNameCommand') {
    if (throttleDomains) throw awsError('TooManyRequestsException');
    assert.equal(command.input.DomainNameConfigurations[0].CertificateArn, 'arn:cert:1');
    domains.set(DomainName, { mappings: [], target: `d-${DomainName.split('.')[0]}.execute-api.us-east-1.amazonaws.com` });
    return configs(DomainName);
  }
  if (name === 'GetApiMappingsCommand') {
    if (!domains.has(DomainName)) throw awsError('NotFoundException');
    return { Items: domains.get(DomainName).mappings };
  }
  if (name === 'CreateApiMappingCommand') {
    domains.get(DomainName).mappings.push({ ApiId: command.input.ApiId, ApiMappingId: 'm1' });
    return {};
  }
  if (name === 'DeleteApiMappingCommand') {
    domains.get(DomainName).mappings = [];
    return {};
  }
  if (name === 'DeleteDomainNameCommand' && throttleDomains) throw awsError('TooManyRequestsException');
  if (name === 'DeleteDomainNameCommand') {
    domains.delete(DomainName);
    return {};
  }
  throw new Error(`unexpected ${name}`);
};

ACMClient.prototype.send = async function send(command) {
  certs.push(command.input);
  assert.match(command.input.Certificate.toString(), /BEGIN CERTIFICATE/);
  return { CertificateArn: command.input.CertificateArn || 'arn:cert:1' };
};

SecretsManagerClient.prototype.send = async function send() {
  return { SecretString: JSON.stringify({ keyPem: root.keyPem, certPem: root.certPem }) };
};

CloudWatchLogsClient.prototype.send = async function send(command) {
  const name = command.constructor.name;
  if (name === 'CreateLogGroupCommand') { logGroups.add(command.input.logGroupName); return {}; }
  if (name === 'PutRetentionPolicyCommand') { assert.equal(command.input.retentionInDays, 7); return {}; }
  if (name === 'DeleteLogGroupCommand') { logGroups.delete(command.input.logGroupName); return {}; }
  if (name === 'FilterLogEventsCommand') {
    return { events: [
      { eventId: '1', timestamp: 1, message: 'START RequestId: abc Version: $LATEST\n' },
      { eventId: '2', timestamp: 2, message: '2026-01-01T00:00:00Z\tabc\tINFO\thello\n' },
    ] };
  }
  throw new Error(`unexpected ${name}`);
};

beforeEach(() => {
  tables = {};
  users = new Map([['u1', { userId: 'u1', email: 'one@example.com' }], ['u2', { userId: 'u2', email: 'two@example.com' }]]);
  lambdas = new Map();
  domains = new Map();
  certs = [];
  logGroups = new Set();
  throttleDomains = false;
  objects = new Map();
  schedules = new Map();
  invokes = [];
});

const call = (method, path, { user = 'u1', body, query } = {}) => handler({
  requestContext: { http: { method, path }, authorizer: { jwt: { claims: { sub: user } } } },
  body: body === undefined ? undefined : JSON.stringify(body),
  queryStringParameters: query,
});
const parse = (res) => ({ status: res.statusCode, ...JSON.parse(res.body) });
const code = (files = [{ name: 'index.js', data: 'export default { fetch() { return new Response("hi") } }' }]) => createZip(files).toString('base64');

test('deploy creates the Lambda, domain, certificate and .lyr record', async () => {
  const res = parse(await call('PUT', '/functions/hello-edge', { body: { code: code(), main: 'index.js', vars: { GREETING: 'hi' } } }));
  assert.equal(res.status, 200, res.error);
  assert.equal(res.function.url, 'https://hello-edge.dev.lyr');
  assert.equal(res.function.status, 'live');
  const fn = lambdas.get('lyrfn-hello-edge');
  assert.equal(fn.handler, '__lyrcloud/runtime.handler');
  assert.deepEqual(listZip(fn.zip).map((e) => e.name), ['index.js', '__lyrcloud/runtime.mjs']);
  assert.equal(fn.env.LYR_MAIN, 'index.js');
  assert.equal(fn.env.LYR_VARS, '{"GREETING":"hi"}');
  assert.deepEqual(domains.get('hello-edge.dev.lyr').mappings.map((m) => m.ApiId), ['ingress']);
  assert.equal(certs.length, 1);
  assert.ok(logGroups.has('/aws/lambda/lyrfn-hello-edge'));
  const lyr = table('domains').get('lyr#dev.lyr|lyr');
  assert.deepEqual(lyr.records, [{ type: 'CNAME', name: 'hello-edge.dev.lyr', values: ['d-hello-edge.execute-api.us-east-1.amazonaws.com'], ttl: 300 }]);

  // Redeploy updates in place and keeps the certificate.
  const again = parse(await call('PUT', '/functions/hello-edge', { body: { code: code(), main: 'index.js' } }));
  assert.equal(again.function.deploys, 2);
  assert.equal(certs.length, 1);
  assert.equal(lambdas.get('lyrfn-hello-edge').env.LYR_VARS, '{}');

  // A second function adds its record next to the first.
  await call('PUT', '/functions/other', { body: { code: code() } });
  assert.deepEqual(table('domains').get('lyr#dev.lyr|lyr').records.map((r) => r.name), ['hello-edge.dev.lyr', 'other.dev.lyr']);
});

test('names belong to whoever claimed them first', async () => {
  await call('PUT', '/functions/mine', { body: { code: code() } });
  const res = parse(await call('PUT', '/functions/mine', { user: 'u2', body: { code: code() } }));
  assert.equal(res.status, 409);
  assert.equal(parse(await call('GET', '/functions/mine', { user: 'u2' })).status, 404);
  assert.equal(parse(await call('DELETE', '/functions/mine', { user: 'u2' })).status, 404);
});

test('bad uploads are refused before anything is created', async () => {
  assert.equal(parse(await call('PUT', '/functions/x', { body: { code: 'bm90IGEgemlw' } })).status, 400);
  assert.match(parse(await call('PUT', '/functions/x', { body: { code: code(), main: 'main.js' } })).error, /isn’t in the upload/);
  assert.match(parse(await call('PUT', '/functions/Bad_Name', { body: { code: code() } })).error, /lowercase/);
  assert.equal(lambdas.size, 0);
  assert.equal(table('functions').size, 0);
});

test('plan limit', async () => {
  for (let i = 0; i < 5; i += 1) assert.equal((await call('PUT', `/functions/f${i}`, { body: { code: code() } })).statusCode, 200);
  const res = parse(await call('PUT', '/functions/f5', { body: { code: code() } }));
  assert.equal(res.status, 403);
  assert.match(res.error, /5 functions/);
});

test('a throttled domain still leaves the code deployed and says to retry', async () => {
  throttleDomains = true;
  const res = parse(await call('PUT', '/functions/slow', { body: { code: code() } }));
  assert.equal(res.status, 503);
  assert.match(res.error, /Run deploy again/);
  assert.ok(lambdas.has('lyrfn-slow'));
  throttleDomains = false;
  assert.equal((await call('PUT', '/functions/slow', { body: { code: code() } })).statusCode, 200);
});

test('list, logs and delete', async () => {
  await call('PUT', '/functions/hello', { body: { code: code() } });
  const list = parse(await call('GET', '/functions'));
  assert.deepEqual(list.functions.map((f) => f.name), ['hello']);
  assert.equal(list.limit, 5);
  const logs = parse(await call('GET', '/functions/hello/logs', { query: { since: '1h' } }));
  assert.deepEqual(logs.events.map((e) => e.id), ['2']);
  const del = parse(await call('DELETE', '/functions/hello'));
  assert.equal(del.deleted, 'hello');
  assert.equal(lambdas.size, 0);
  assert.equal(domains.size, 0);
  assert.equal(logGroups.size, 0);
  assert.deepEqual(table('domains').get('lyr#dev.lyr|lyr').records, []);
  assert.equal(parse(await call('GET', '/functions')).functions.length, 0);
});

test('the daily task renews the certificate in place when it is close to expiry', async () => {
  const first = await handler({ task: 'renew-certificate' });
  assert.equal(first.arn, 'arn:cert:1');
  await handler({ task: 'renew-certificate' });
  assert.equal(certs.length, 1); // still fresh
  const item = table('functions').get('system|certificate');
  item.notAfter = new Date(Date.now() + 5 * 86_400_000).toISOString();
  await handler({ task: 'renew-certificate' });
  assert.equal(certs.length, 2);
  assert.equal(certs[1].CertificateArn, 'arn:cert:1');
});

test('unsigned callers are turned away', async () => {
  const res = await handler({ requestContext: { http: { method: 'GET', path: '/functions' } } });
  assert.equal(res.statusCode, 401);
});

test('deploying with storage bindings gives the function a token for its owner', async () => {
  const { readToken } = await import('./storage.mjs');
  const res = parse(await call('PUT', '/functions/stored', { body: { code: code(), kv: { CACHE: 'cache' }, buckets: { FILES: 'uploads' }, ai: 'AI' } }));
  assert.equal(res.status, 200, res.error);
  assert.deepEqual(res.function.bindings.map((b) => b.binding), ['AI', 'CACHE', 'FILES']);
  const fnEnv = lambdas.get('lyrfn-stored').env;
  assert.equal(fnEnv.LYR_PLATFORM, 'lyrcloud-functions-platform');
  assert.deepEqual(JSON.parse(fnEnv.LYR_BINDINGS), [{ binding: 'AI', type: 'ai', name: 'ai' }, { binding: 'CACHE', type: 'kv', name: 'cache' }, { binding: 'FILES', type: 'bucket', name: 'uploads' }]);
  assert.deepEqual(readToken('test-secret', fnEnv.LYR_TOKEN), { fn: 'stored', owner: 'u1' });
  assert.match(parse(await call('PUT', '/functions/bad', { body: { code: code(), kv: { 'no good': 'x' } } })).error, /valid binding/);
  const storage = parse(await call('GET', '/storage'));
  assert.deepEqual(storage, { status: 200, kv: ['cache'], buckets: ['uploads'] });
});

test('a delete while API Gateway is busy still takes the function down, and the daily run removes the address', async () => {
  await call('PUT', '/functions/busy', { body: { code: code() } });
  throttleDomains = true;
  const res = parse(await call('DELETE', '/functions/busy'));
  assert.equal(res.status, 200, res.error);
  assert.equal(lambdas.has('lyrfn-busy'), false);
  assert.deepEqual(table('domains').get('lyr#dev.lyr|lyr').records, []);
  assert.ok(domains.has('busy.dev.lyr'));
  assert.ok(table('data').has('cleanup#domain|busy'));
  throttleDomains = false;
  const daily = await handler({ task: 'renew-certificate' });
  assert.equal(daily.domainsRemoved, 1);
  assert.equal(domains.has('busy.dev.lyr'), false);
  assert.equal(table('data').size, 0);
});

// ---------------------------------------------------------------- app platform

const fnCode = (text) => code([{ name: 'index.js', data: `export default { fetch() { return new Response(${JSON.stringify(text)}) } }` }]);

test('secrets are write-only, encrypted, and replace running copies', async () => {
  await call('PUT', '/functions/shop', { body: { code: code() } });
  assert.equal(lambdas.get('lyrfn-shop').env.LYR_SECRETS, '0');
  const set = parse(await call('PUT', '/functions/shop/secrets/API_KEY', { body: { value: 'sk_live_123' } }));
  assert.equal(set.status, 200, set.error);
  assert.equal(set.function.secrets, 1);
  assert.equal(lambdas.get('lyrfn-shop').env.LYR_SECRETS, '1');
  const row = table('data').get('secret#u1#shop|API_KEY');
  assert.ok(row.value && !row.value.includes('sk_live_123'));
  const { secrets } = parse(await call('GET', '/functions/shop/secrets'));
  assert.deepEqual(secrets.map((s) => s.name), ['API_KEY']);
  assert.equal(JSON.stringify(secrets).includes('sk_live_123'), false);
  assert.equal(parse(await call('GET', '/functions/shop/secrets', { user: 'u2' })).status, 404);
  assert.equal(parse(await call('PUT', '/functions/shop/secrets/LYR_X', { body: { value: 'x' } })).status, 400);

  // The platform hands the secret only to this function.
  const { secretsFor } = await import('./platform.mjs');
  const platformDdb = (await import('./platform.mjs')).ddb;
  platformDdb.send = DynamoDBDocumentClient.prototype.send.bind(platformDdb);
  assert.deepEqual(await secretsFor({ owner: 'u1', fn: 'shop' }), { API_KEY: 'sk_live_123' });

  // A redeploy keeps the secrets.
  await call('PUT', '/functions/shop', { body: { code: code() } });
  assert.equal(lambdas.get('lyrfn-shop').env.LYR_SECRETS, '1');
  const del = parse(await call('DELETE', '/functions/shop/secrets/API_KEY'));
  assert.equal(del.function.secrets, 0);
  assert.equal(lambdas.get('lyrfn-shop').env.LYR_SECRETS, '2');
  assert.equal(parse(await call('DELETE', '/functions/shop/secrets/API_KEY')).status, 404);
});

test('every deploy is a release, and rollback brings an old one back', async () => {
  await call('PUT', '/functions/shop', { body: { code: fnCode('one'), vars: { V: '1' } } });
  await call('PUT', '/functions/shop', { body: { code: fnCode('two'), vars: { V: '2' }, message: 'second' } });
  const { releases } = parse(await call('GET', '/functions/shop/releases'));
  assert.deepEqual(releases.map((r) => [r.version, r.current, r.note]), [[2, true, 'second'], [1, false, null]]);
  assert.equal(objects.size, 2);

  const back = parse(await call('POST', '/functions/shop/rollback', { body: {} }));
  assert.equal(back.status, 200, back.error);
  assert.equal(back.release, 3);
  assert.equal(lambdas.get('lyrfn-shop').env.LYR_VARS, '{"V":"1"}');
  assert.match(listZip(lambdas.get('lyrfn-shop').zip).map((e) => e.name).join(), /index.js/);
  const after = parse(await call('GET', '/functions/shop/releases')).releases;
  assert.deepEqual(after[0], { ...after[0], version: 3, rollbackOf: 1, current: true });
  assert.equal(parse(await call('POST', '/functions/shop/rollback', { body: { version: 3 } })).status, 400);
  assert.equal(parse(await call('POST', '/functions/shop/rollback', { user: 'u2', body: {} })).status, 404);

  // Only the newest 10 are kept.
  for (let i = 0; i < 9; i += 1) await call('PUT', '/functions/shop', { body: { code: code() } });
  const kept = parse(await call('GET', '/functions/shop/releases')).releases;
  assert.equal(kept.length, 10);
  assert.equal(kept.at(-1).version, 3);
  assert.equal(objects.size, 10);

  // Deleting the function removes its releases.
  await call('DELETE', '/functions/shop');
  assert.equal(objects.size, 0);
});

test('crons become schedules, pause with suspend, and go with delete', async () => {
  const res = parse(await call('PUT', '/functions/jobs', { body: { code: code(), crons: ['*/15 * * * *', '0 9 * * 1-5'] } }));
  assert.equal(res.status, 200, res.error);
  assert.deepEqual(res.function.crons, ['*/15 * * * *', '0 9 * * 1-5']);
  assert.deepEqual([...schedules.keys()], ['lyrfn-jobs.0', 'lyrfn-jobs.1']);
  const first = schedules.get('lyrfn-jobs.0');
  assert.equal(first.ScheduleExpression, 'cron(0/15 * * * ? *)');
  assert.equal(first.Target.Arn, 'arn:aws:lambda:us-east-1:1:function:lyrfn-jobs');
  assert.deepEqual(JSON.parse(first.Target.Input), { lyrcloud: 'scheduled', cron: '*/15 * * * *' });
  assert.equal(first.State, 'ENABLED');

  assert.equal(parse(await call('PUT', '/functions/jobs', { body: { code: code(), crons: ['* * * * *'] } })).status, 400);

  // Fewer crons on the next deploy remove the extra schedule.
  await call('PUT', '/functions/jobs', { body: { code: code(), crons: ['0 * * * *'] } });
  assert.deepEqual([...schedules.keys()], ['lyrfn-jobs.0']);

  const paused = parse(await call('POST', '/functions/jobs/suspend'));
  assert.equal(paused.function.status, 'suspended');
  assert.equal(schedules.get('lyrfn-jobs.0').State, 'DISABLED');
  assert.equal(table('functions').get('fn#jobs|fn').suspended, true);
  assert.equal(parse(await call('POST', '/functions/jobs/suspend', { user: 'u2' })).status, 404);
  const resumed = parse(await call('POST', '/functions/jobs/resume'));
  assert.equal(resumed.function.status, 'live');
  assert.equal(schedules.get('lyrfn-jobs.0').State, 'ENABLED');

  await call('DELETE', '/functions/jobs');
  assert.equal(schedules.size, 0);
});

// ---------------------------------------------------------------- deploy tokens

const ci = (method, path, token, body) => handler({
  requestContext: { http: { method, path } }, headers: token ? { authorization: `Bearer ${token}` } : {},
  body: body === undefined ? undefined : JSON.stringify(body),
});

test('deploy tokens deploy one function and nothing else', async () => {
  await call('PUT', '/functions/shop', { body: { code: code() } });
  await call('PUT', '/functions/blog', { body: { code: code() } });
  const made = parse(await call('POST', '/functions/shop/tokens', { body: { label: 'GitHub Actions' } }));
  assert.equal(made.status, 200, made.error);
  assert.match(made.token, /^lyr_[a-f0-9]{12}_[A-Za-z0-9_-]{43}$/);
  assert.equal(JSON.stringify([...table('data').values()]).includes(made.token.split('_').pop()), false, 'only a hash is stored');
  const listed = parse(await call('GET', '/functions/shop/tokens'));
  assert.deepEqual(listed.tokens.map((t) => t.label), ['GitHub Actions']);
  assert.equal(JSON.stringify(listed).includes(made.token), false);
  assert.equal(parse(await call('POST', '/functions/shop/tokens', { user: 'u2', body: {} })).status, 404);

  // CI deploys with the token.
  const deployed = parse(await ci('PUT', '/ci/functions/shop', made.token, { code: code(), message: 'from CI' }));
  assert.equal(deployed.status, 200, deployed.error);
  assert.equal(deployed.function.deploys, 2);
  const rel = parse(await call('GET', '/functions/shop/releases')).releases[0];
  assert.deepEqual([rel.by, rel.note], ['CI token GitHub Actions', 'from CI']);
  assert.ok(parse(await call('GET', '/functions/shop/tokens')).tokens[0].lastUsedAt);
  assert.equal(parse(await ci('GET', '/ci/functions/shop', made.token)).status, 200);
  assert.equal(parse(await ci('POST', '/ci/functions/shop/rollback', made.token, {})).status, 200);

  // ...but not another function, other actions, or token management.
  assert.equal(parse(await ci('PUT', '/ci/functions/blog', made.token, { code: code() })).status, 403);
  assert.equal(parse(await ci('GET', '/ci/functions/shop/secrets', made.token)).status, 403);
  assert.equal(parse(await ci('POST', '/ci/functions/shop/tokens', made.token, {})).status, 403);
  assert.equal(parse(await ci('POST', '/ci/functions/shop/suspend', made.token)).status, 403);
  assert.equal(parse(await ci('PUT', '/ci/functions/shop', 'lyr_000000000000_' + 'x'.repeat(43), { code: code() })).status, 401);
  assert.equal(parse(await ci('PUT', '/ci/functions/shop', made.token.slice(0, -1) + (made.token.endsWith('a') ? 'b' : 'a'), { code: code() })).status, 401);
  assert.equal(parse(await ci('PUT', '/ci/functions/shop', undefined, { code: code() })).status, 401);

  // Revoked tokens stop working; deleting the function removes its tokens.
  assert.equal(parse(await call('DELETE', `/functions/shop/tokens/${made.id}`)).status, 200);
  assert.equal(parse(await ci('GET', '/ci/functions/shop', made.token)).status, 401);
  const second = parse(await call('POST', '/functions/shop/tokens', { body: {} }));
  await call('DELETE', '/functions/shop');
  assert.equal([...table('data').keys()].some((key) => key.includes('dtoken')), false);
  assert.equal(parse(await ci('GET', '/ci/functions/shop', second.token)).status, 401);
});

// ---------------------------------------------------------------- SQL databases

const { engine: dbEngine } = await import('./db-lazy.mjs');
const { handler: platformHandler } = await import('./platform.mjs');
let clusters;
let queries;
let usageNext;
Object.assign(dbEngine, {
  createCluster: async ({ name }) => { const id = `c${clusters.size + 1}`; clusters.set(id, 'CREATING'); return { identifier: id, arn: `arn:${id}`, status: 'CREATING', endpoint: `${id}.dsql.us-east-1.on.aws` }; },
  clusterStatus: async (id) => clusters.get(id) || 'DELETED',
  deleteCluster: async (id) => { clusters.delete(id); },
  adminToken: async (endpoint, seconds) => `token-for-${endpoint}-${seconds}`,
  query: async (endpoint, sql, params) => { queries.push({ endpoint, sql, params }); return { columns: ['n'], rows: [[1]], rowCount: 1, command: 'SELECT', truncated: false, ms: 3 }; },
  usage: async (ids) => Object.fromEntries(ids.map((id) => [id, usageNext])),
});
beforeEach(() => {
  clusters = new Map();
  queries = [];
  usageNext = { dpu: 0, storageBytes: 0 };
});

test('databases: create, wait until ready, query, connect, delete, within plan quota', async () => {
  const made = parse(await call('PUT', '/databases/shop-db'));
  assert.equal(made.status, 200, made.error);
  assert.equal(made.database.status, 'creating');
  assert.equal(parse(await call('PUT', '/databases/second')).status, 403, 'Launch includes one database');
  assert.equal(parse(await call('POST', '/databases/shop-db/query', { body: { sql: 'select 1' } })).status, 409);

  clusters.set('c1', 'ACTIVE');
  const ready = parse(await call('GET', '/databases/shop-db'));
  assert.equal(ready.database.status, 'active');
  assert.equal(ready.database.host, 'c1.dsql.us-east-1.on.aws');

  const out = parse(await call('POST', '/databases/shop-db/query', { body: { sql: 'select $1::int as n', params: [1] } }));
  assert.equal(out.status, 200, out.error);
  assert.deepEqual(out.rows, [[1]]);
  assert.deepEqual(queries[0], { endpoint: 'c1.dsql.us-east-1.on.aws', sql: 'select $1::int as n', params: [1] });
  assert.equal(parse(await call('POST', '/databases/shop-db/query', { body: { sql: '' } })).status, 400);
  assert.equal(parse(await call('POST', '/databases/shop-db/query', { user: 'u2', body: { sql: 'select 1' } })).status, 404);

  const conn = parse(await call('POST', '/databases/shop-db/connect', { body: { minutes: 30 } }));
  assert.equal(conn.password, 'token-for-c1.dsql.us-east-1.on.aws-1800');
  assert.match(conn.url, /^postgresql:\/\/admin:.+@c1\.dsql\.us-east-1\.on\.aws:5432\/postgres\?sslmode=require$/);

  const list = parse(await call('GET', '/databases'));
  assert.deepEqual(list.databases.map((d) => d.name), ['shop-db']);
  assert.equal(list.usage.quota.databases, 1);

  assert.equal(parse(await call('DELETE', '/databases/shop-db')).status, 200);
  assert.equal(clusters.size, 0);
  assert.deepEqual(parse(await call('GET', '/databases')).databases, []);
  assert.equal([...table('data').keys()].some((key) => key.startsWith('dbindex')), false);
});

test('databases: env.DB reaches only its owner’s database', async () => {
  await call('PUT', '/databases/app-db');
  clusters.set('c1', 'ACTIVE');
  await call('GET', '/databases/app-db');
  const res = parse(await call('PUT', '/functions/shop', { body: { code: code(), databases: { DB: 'app-db' } } }));
  assert.equal(res.status, 200, res.error);
  assert.deepEqual(res.function.bindings, [{ binding: 'DB', type: 'db', name: 'app-db' }]);
  const token = lambdas.get('lyrfn-shop').env.LYR_TOKEN;
  const platformDdb = (await import('./platform.mjs')).ddb;
  platformDdb.send = DynamoDBDocumentClient.prototype.send.bind(platformDdb);
  const ok = await platformHandler({ token, op: 'db.query', store: 'app-db', sql: 'select 1' });
  assert.equal(ok.ok, true);
  const other = await platformHandler({ token, op: 'db.query', store: 'nope-db', sql: 'select 1' });
  assert.deepEqual([other.ok, other.status], [false, 404]);
  assert.equal(parse(await call('PUT', '/functions/shop', { body: { code: code(), databases: { DB: 'Bad Name' } } })).status, 400);
});

test('databases: the hourly meter bills overage from credit and pauses when it runs out', async () => {
  await call('PUT', '/databases/big-db');
  clusters.set('c1', 'ACTIVE');
  const row = table('data').get(`db#u1|big-db`);
  row.meteredTo = new Date(Date.now() - 3 * 3_600_000).toISOString();
  usageNext = { dpu: 1_250_000, storageBytes: 0 }; // 1M DPU over Launch's 250k -> $14
  const { databases } = await import('./index.mjs');
  const first = await databases.meter({ planOf: async () => 'launch' });
  assert.deepEqual(first, { owners: 1, paused: 1 });
  const listed = parse(await call('GET', '/databases'));
  assert.equal(listed.databases[0].status, 'paused');
  assert.equal(listed.usage.owedCents, 1400);
  assert.equal(parse(await call('POST', '/databases/big-db/query', { body: { sql: 'select 1' } })).status, 402);
  assert.equal(parse(await call('POST', '/databases/resume')).status, 402);

  // Credit added: resume charges what's owed and starts it again.
  table('credit').set('credit#u1|credit', { pk: 'credit#u1', sk: 'credit', cents: 2000 });
  const resumed = parse(await call('POST', '/databases/resume'));
  assert.equal(resumed.status, 200, resumed.error);
  assert.equal(resumed.credit, 600);
  assert.equal(parse(await call('GET', '/databases')).databases[0].status, 'active');
  assert.equal(parse(await call('GET', '/databases')).usage.owedCents, 0);

  // Nothing more used: the next run charges nothing.
  usageNext = { dpu: 0, storageBytes: 0 };
  table('data').get(`db#u1|big-db`).meteredTo = new Date(Date.now() - 2 * 3_600_000).toISOString();
  await databases.meter({ planOf: async () => 'launch' });
  assert.equal(table('credit').get('credit#u1|credit').cents, 600);
});

// ---------------------------------------------------------------- queues

const tokenOf = (fn) => lambdas.get(`lyrfn-${fn}`).env.LYR_TOKEN;
const platform = (fn, request) => platformHandler({ ...request, token: tokenOf(fn) });

test('queues: held until a consumer exists, delivered, delayed, retried, dead-lettered and replayed', async () => {
  const shop = parse(await call('PUT', '/functions/shop', { body: { code: code(), queues: { producers: { JOBS: 'jobs' } } } }));
  assert.equal(shop.status, 200);
  assert.deepEqual(JSON.parse(lambdas.get('lyrfn-shop').env.LYR_BINDINGS), [{ binding: 'JOBS', type: 'queue', name: 'jobs' }]);
  let list = parse(await call('GET', '/queues'));
  assert.deepEqual(list.queues.map((q) => [q.name, q.consumer]), [['jobs', null]]);

  // No consumer yet: the message waits.
  const sent = await platform('shop', { op: 'queue.send', store: 'jobs', messages: [{ body: { order: 1 }, contentType: 'json' }] });
  assert.equal(sent.ok, true);
  assert.equal(invokes.length, 0);
  assert.equal(parse(await call('GET', '/queues/jobs')).queue.held, 1);

  // A consumer arrives and gets it.
  const worker = parse(await call('PUT', '/functions/worker', { body: { code: code(), queues: { consumers: [{ queue: 'jobs', maxRetries: 1 }] } } }));
  assert.equal(worker.status, 200);
  assert.deepEqual(worker.function.consumes, ['jobs']);
  assert.equal(invokes.length, 1);
  assert.equal(invokes[0].fn, 'lyrfn-worker');
  assert.equal(invokes[0].event.lyrcloud, 'queue');
  assert.deepEqual(invokes[0].event.messages.map((m) => [m.body, m.attempts]), [[{ order: 1 }, 1]]);
  assert.equal(parse(await call('GET', '/queues/jobs')).queue.held, 0);

  // Straight through.
  await platform('shop', { op: 'queue.send', store: 'jobs', messages: [{ body: 'now', contentType: 'text' }] });
  assert.equal(invokes.length, 2);

  // Delayed: waits for a one-time schedule, which the platform function answers.
  await platform('shop', { op: 'queue.send', store: 'jobs', messages: [{ body: 'later', contentType: 'text', delaySeconds: 30 }] });
  assert.equal(invokes.length, 2);
  const [scheduleName, schedule] = [...schedules.entries()].find(([n]) => n.startsWith('lyrq-'));
  assert.ok(scheduleName);
  assert.equal(schedule.ActionAfterCompletion, 'DELETE');
  assert.match(schedule.ScheduleExpression, /^at\(/);
  assert.equal(schedule.Target.Arn, process.env.PLATFORM_FUNCTION_ARN);
  const input = JSON.parse(schedule.Target.Input);
  assert.deepEqual(await platformHandler({ ...input, sig: 'forged' }), { ok: false });
  assert.equal((await platformHandler(input)).released, 1);
  assert.equal(invokes.length, 3);
  assert.equal(invokes[2].event.messages[0].body, 'later');
  assert.equal((await platformHandler(input)).released, 0, 'a batch is released once');

  // Retries: only the consumer may ask; past maxRetries a message is dead.
  const message = invokes[1].event.messages[0];
  assert.equal((await platform('shop', { op: 'queue.retry', store: 'jobs', items: [{ message }] })).status, 403);
  const again = await platform('worker', { op: 'queue.retry', store: 'jobs', items: [{ message, error: 'boom' }] });
  assert.deepEqual(again.result, { retried: 1, dead: 0 });
  assert.equal(invokes[3].event.messages[0].attempts, 2);
  const dead = await platform('worker', { op: 'queue.retry', store: 'jobs', items: [{ message: invokes[3].event.messages[0], error: 'boom again' }] });
  assert.deepEqual(dead.result, { retried: 0, dead: 1 });
  const info = parse(await call('GET', '/queues/jobs'));
  assert.equal(info.queue.dead, 1);
  assert.equal(info.dead[0].error, 'boom again');
  assert.equal(info.dead[0].body, 'now');

  // Replay sends it again from attempt 1.
  assert.equal(parse(await call('POST', '/queues/jobs/replay')).replayed, 1);
  assert.equal(invokes.at(-1).event.messages[0].attempts, 1);
  assert.equal(parse(await call('GET', '/queues/jobs')).queue.dead, 0);

  // Sending from the API (CLI and dashboard).
  const fromApi = parse(await call('POST', '/queues/jobs/messages', { body: { body: { hello: 'world' } } }));
  assert.equal(fromApi.queued, 1);
  assert.deepEqual(invokes.at(-1).event.messages[0].body, { hello: 'world' });

  // Others can't see it; a second consumer is refused.
  assert.equal(parse(await call('GET', '/queues/jobs', { user: 'u2' })).status, 404);
  const other = parse(await call('PUT', '/functions/other', { body: { code: code(), queues: { consumers: ['jobs'] } } }));
  assert.equal(other.status, 409);
  assert.match(other.error, /already has a consumer, worker/);
  assert.equal(lambdas.has('lyrfn-other'), false);
  assert.equal(parse(await call('GET', '/functions/other')).status, 404);
});

test('queues: suspend holds messages until resume; delete frees the queue; monthly allowance', async () => {
  await call('PUT', '/functions/shop', { body: { code: code(), queues: { producers: { JOBS: 'jobs' } } } });
  await call('PUT', '/functions/worker', { body: { code: code(), queues: { consumers: ['jobs'] } } });
  await call('POST', '/functions/worker/suspend');
  await platform('shop', { op: 'queue.send', store: 'jobs', messages: [{ body: 1 }] });
  assert.equal(invokes.length, 0);
  assert.equal(parse(await call('GET', '/queues')).queues[0].paused, true);
  await call('POST', '/functions/worker/resume');
  assert.equal(invokes.length, 1);

  assert.equal(parse(await call('DELETE', '/queues/jobs')).status, 409, 'still consumed');
  await call('DELETE', '/functions/worker');
  assert.equal(parse(await call('GET', '/queues')).queues[0].consumer, null);
  // Deploying without the consumer also lets go of it.
  await call('PUT', '/functions/worker', { body: { code: code(), queues: { consumers: ['jobs'] } } });
  await call('PUT', '/functions/worker', { body: { code: code() } });
  assert.equal(parse(await call('GET', '/queues')).queues[0].consumer, null);
  assert.equal(parse(await call('DELETE', '/queues/jobs')).status, 200);
  assert.equal(parse(await call('POST', '/queues/jobs/messages', { body: { body: 1 } })).status, 404);

  // The Launch plan's monthly messages.
  assert.equal(parse(await call('PUT', '/queues/mail')).status, 200);
  const month = new Date().toISOString().slice(0, 7);
  table('data').set(`qusage#u1|${month}`, { pk: 'qusage#u1', sk: month, messages: 100_000 });
  const over = parse(await call('POST', '/queues/mail/messages', { body: { body: 1 } }));
  assert.equal(over.status, 429);
  assert.equal(parse(await call('GET', '/queues')).usage.messages, 100_000);

  // At most 5 queues on Launch.
  for (const n of ['a', 'b', 'c', 'd']) await call('PUT', `/queues/${n}`);
  assert.equal(parse(await call('PUT', '/queues/e')).status, 403);
});

// ---------------------------------------------------------------- email sending

const { SESv2Client } = await import('@aws-sdk/client-sesv2');
const { Route53Client } = await import('@aws-sdk/client-route-53');
let identities; // domain -> { verified, tokens }
let sentMail;
let dnsChanges;
SESv2Client.prototype.send = async function send(command) {
  const name = command.constructor.name;
  const input = command.input;
  if (name === 'CreateEmailIdentityCommand') {
    if (identities.has(input.EmailIdentity)) throw awsError('AlreadyExistsException');
    identities.set(input.EmailIdentity, { verified: false, tokens: ['tok1', 'tok2', 'tok3'] });
    return {};
  }
  if (name === 'GetEmailIdentityCommand') {
    const id = identities.get(input.EmailIdentity);
    if (!id) throw awsError('NotFoundException');
    return { VerifiedForSendingStatus: id.verified, DkimAttributes: { Status: id.verified ? 'SUCCESS' : 'PENDING', Tokens: id.tokens } };
  }
  if (name === 'SendEmailCommand') { sentMail.push(input); return { MessageId: `m${sentMail.length}` }; }
  throw new Error(`unexpected ${name}`);
};
Route53Client.prototype.send = async function send(command) {
  dnsChanges.push(command.input);
  return {};
};
beforeEach(() => {
  identities = new Map();
  sentMail = [];
  dnsChanges = [];
});

test('email: add a domain, verify it, send from a function, and stay within the plan', async () => {
  assert.equal(parse(await call('PUT', '/email/domains/lyrcloud.com')).status, 400);
  const added = parse(await call('PUT', '/email/domains/example.com'));
  assert.equal(added.domain.status, 'pending');
  assert.equal(added.domain.dnsManaged, false);
  assert.deepEqual(added.domain.records.map((r) => r.name), ['tok1._domainkey.example.com', 'tok2._domainkey.example.com', 'tok3._domainkey.example.com', '_dmarc.example.com']);
  assert.equal(parse(await call('PUT', '/email/domains/example.com', { user: 'u2' })).status, 409, 'one account per domain');

  const message = { from: 'Shop <hello@example.com>', to: 'ana@x.io', subject: 'Welcome', text: 'Hi Ana' };
  assert.equal(parse(await call('POST', '/email/send', { body: message })).status, 409, 'not verified yet');
  identities.get('example.com').verified = true;
  assert.equal(parse(await call('GET', '/email/domains/example.com')).domain.status, 'verified');

  await call('PUT', '/functions/shop', { body: { code: code(), email: 'EMAIL' } });
  assert.deepEqual(JSON.parse(lambdas.get('lyrfn-shop').env.LYR_BINDINGS), [{ binding: 'EMAIL', type: 'email', name: 'email' }]);
  const out = await platform('shop', { op: 'email.send', message });
  assert.deepEqual(out, { ok: true, result: { id: 'm1', recipients: 1 } });
  assert.equal(sentMail[0].FromEmailAddress, '"Shop" <hello@example.com>');
  assert.deepEqual(sentMail[0].EmailTags, [{ Name: 'lyr_owner', Value: 'u1' }]);
  assert.equal((await platform('shop', { op: 'email.send', message: { ...message, from: 'x@other.com' } })).status, 403);
  assert.equal(parse(await call('POST', '/email/send', { user: 'u2', body: message })).status, 403, 'someone else’s domain');

  const overview = parse(await call('GET', '/email'));
  assert.equal(overview.usage.sent, 1);
  assert.equal(overview.usage.today, 1);
  assert.equal(overview.usage.limits.monthly, 3000);

  // Daily cap.
  const day = new Date().toISOString().slice(0, 10);
  table('data').set(`emailday#u1|${day}`, { pk: 'emailday#u1', sk: day, sent: 200 });
  assert.equal(parse(await call('POST', '/email/send', { body: message })).status, 429);
  table('data').delete(`emailday#u1|${day}`);

  // Past the month's allowance: $1 per 1,000 from credit, refused (and not counted) without it.
  const month = new Date().toISOString().slice(0, 7);
  table('data').set(`emailusage#u1|${month}`, { pk: 'emailusage#u1', sk: month, sent: 3000 });
  assert.equal(parse(await call('POST', '/email/send', { body: message })).status, 402);
  assert.equal(table('data').get(`emailusage#u1|${month}`).sent, 3000);
  table('credit').set('credit#u1|credit', { pk: 'credit#u1', sk: 'credit', cents: 500 });
  assert.equal(parse(await call('POST', '/email/send', { body: message })).status, 200);
  assert.equal(table('credit').get('credit#u1|credit').cents, 499);
  assert.equal(parse(await call('POST', '/email/send', { body: message })).status, 200);
  assert.equal(table('credit').get('credit#u1|credit').cents, 499, 'one cent covers ten');

  assert.equal(parse(await call('DELETE', '/email/domains/example.com')).status, 200);
  assert.equal(parse(await call('POST', '/email/send', { body: message })).status, 403);
  assert.equal(parse(await call('PUT', '/email/domains/example.com', { user: 'u2' })).status, 409, 'the SES identity stays its owner’s');
  assert.equal(parse(await call('PUT', '/email/domains/example.com')).domain.status, 'verified', 'the owner can add it back');
});

test('email: Lyrcloud DNS gets DKIM records automatically; other accounts’ and existing identities are refused', async () => {
  table('domains').set('site#shop.io|site', { pk: 'site#shop.io', sk: 'site', domain: 'shop.io', ownerId: 'u1', zoneId: 'Z1' });
  const added = parse(await call('PUT', '/email/domains/shop.io'));
  assert.equal(added.domain.dnsManaged, true);
  assert.equal(dnsChanges[0].HostedZoneId, 'Z1');
  assert.deepEqual(dnsChanges[0].ChangeBatch.Changes.map((c) => [c.Action, c.ResourceRecordSet.Type, c.ResourceRecordSet.Name]), [
    ['UPSERT', 'CNAME', 'tok1._domainkey.shop.io'], ['UPSERT', 'CNAME', 'tok2._domainkey.shop.io'], ['UPSERT', 'CNAME', 'tok3._domainkey.shop.io'],
  ]);
  assert.equal(parse(await call('PUT', '/email/domains/shop.io', { user: 'u2' })).status, 409);
  table('domains').set('site#theirs.io|site', { pk: 'site#theirs.io', sk: 'site', domain: 'theirs.io', ownerId: 'u2', zoneId: 'Z2' });
  assert.equal(parse(await call('PUT', '/email/domains/theirs.io')).status, 409);
  identities.set('internal.io', { verified: true, tokens: [] });
  assert.equal(parse(await call('PUT', '/email/domains/internal.io')).status, 409, 'an identity Lyrcloud already has isn’t handed out');
  // Launch includes 2 sending domains.
  parse(await call('PUT', '/email/domains/two.io'));
  assert.equal(parse(await call('PUT', '/email/domains/three.io')).status, 403);
});

test('email: bounces and complaints pause sending', async () => {
  parse(await call('PUT', '/email/domains/example.com'));
  identities.get('example.com').verified = true;
  const month = new Date().toISOString().slice(0, 7);
  table('data').set(`emailusage#u1|${month}`, { pk: 'emailusage#u1', sk: month, sent: 100 });
  const bounce = { source: 'aws.ses', 'detail-type': 'Email Bounced', detail: { eventType: 'Bounce', bounce: { bounceType: 'Permanent' }, mail: { timestamp: new Date().toISOString(), tags: { lyr_owner: ['u1'] } } } };
  assert.deepEqual(await handler({ ...bounce, detail: { ...bounce.detail, bounce: { bounceType: 'Transient' } } }), { counted: false });
  for (let i = 0; i < 5; i += 1) assert.equal((await handler(bounce)).paused, false);
  assert.equal((await handler(bounce)).paused, true, '6 of 100 bounced');
  const res = parse(await call('POST', '/email/send', { body: { from: 'a@example.com', to: 'b@x.io', subject: 's', text: 't' } }));
  assert.equal(res.status, 403);
  assert.match(res.error, /paused/);
  assert.ok(parse(await call('GET', '/email')).paused.reason);
  assert.equal(parse(await call('DELETE', '/email/pause', { body: { userId: 'u1' } })).status, 403, 'only staff lift a pause');
});

// ---------------------------------------------------------------- vector search

const { vectorEngine } = await import('./vector-lazy.mjs');
let vstore; // awsName -> Map(id -> vector)
Object.assign(vectorEngine, {
  createIndex: async (name) => { vstore.set(name, new Map()); },
  deleteIndex: async (name) => { vstore.delete(name); },
  put: async (name, vectors) => { for (const v of vectors) vstore.get(name).set(v.id, v); },
  query: async (name, values, { topK }) => [...vstore.get(name).values()].slice(0, topK).map((v) => ({ id: v.id, distance: 0.1, metadata: v.metadata })),
  get: async (name, ids) => ids.map((id) => vstore.get(name).get(id)).filter(Boolean),
  remove: async (name, ids) => { for (const id of ids) vstore.get(name).delete(id); },
});
beforeEach(() => { vstore = new Map(); });

test('vectors: create through the API, use from a function, isolated per owner', async () => {
  assert.equal(parse(await call('PUT', '/vectors/docs', { body: { dimensions: 3, metric: 'cosine' } })).index.dimensions, 3);
  assert.equal(parse(await call('PUT', '/vectors/docs', { body: { dimensions: 3 } })).status, 200);
  assert.equal(parse(await call('PUT', '/vectors/docs', { body: { dimensions: 4 } })).status, 409);
  assert.equal(parse(await call('POST', '/vectors/docs/upsert', { body: { vectors: [{ id: 'a', values: [1, 0, 0], metadata: { t: 'x' } }] } })).count, 1);
  await call('PUT', '/functions/shop', { body: { code: code(), vectors: { VECTORS: 'docs' } } });
  assert.deepEqual(JSON.parse(lambdas.get('lyrfn-shop').env.LYR_BINDINGS), [{ binding: 'VECTORS', type: 'vectors', name: 'docs' }]);
  const res = await platform('shop', { op: 'vectors.query', store: 'docs', vector: [1, 0, 0], options: { topK: 3 } });
  assert.deepEqual(res.result, { matches: [{ id: 'a', score: 0.9, metadata: { t: 'x' } }], count: 1 });
  assert.equal(parse(await call('POST', '/vectors/docs/query', { user: 'u2', body: { vector: [1, 0, 0] } })).status, 404);
  const list = parse(await call('GET', '/vectors'));
  assert.deepEqual(list.indexes.map((i) => i.name), ['docs']);
  assert.equal(list.usage.writes, 1);
  assert.equal(list.usage.queries, 1);
  assert.equal(parse(await call('DELETE', '/vectors/docs')).status, 200);
  assert.equal(vstore.size, 0);
});
