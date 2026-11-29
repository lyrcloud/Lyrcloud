// Workspaces: the API (with ECS, the load balancer, S3 and DynamoDB faked) and the gate that runs in
// each workspace (infra/workspace/gate.mjs), including that both sides read each other's tokens.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { beforeEach, test } from 'node:test';
import { ECSClient } from '@aws-sdk/client-ecs';
import { ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { S3Client } from '@aws-sdk/client-s3';

Object.assign(process.env, {
  AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'AKIATEST', AWS_SECRET_ACCESS_KEY: 'secret',
  WS_CLUSTER_ARN: 'arn:aws:ecs:us-east-1:1:cluster/lyrcloud-workspaces', WS_TASK_DEFINITION: 'lyrcloud-workspace',
  WS_LISTENER_ARN: 'arn:listener', WS_SUBNETS: 'subnet-a,subnet-b', WS_SECURITY_GROUP: 'sg-1', WS_VPC_ID: 'vpc-1',
  WS_BUCKET: 'homes', WS_DOMAIN: 'ws.lyrcloud.app',
});
const rules = await import('./workspace-rules.mjs');
const { createWorkspaces } = await import('./workspaces.mjs');
const gateModule = await import('../../infra/workspace/gate.mjs');
const { seal, unseal } = await import('./github.mjs');

// ---------------------------------------------------------------- fakes

let items;
let calls;
let homeExists;
let fetchCalls;
const PROJECTS_SECRET = 'projects-secret';

const ddb = {
  async send(command) {
    const name = command.constructor.name;
    const input = command.input;
    const k = (key) => `${key.pk}|${key.sk}`;
    if (name === 'ScanCommand') return { Items: [...items.values()].filter((item) => item.sk === input.ExpressionAttributeValues[':s']) };
    if (name !== 'UpdateCommand') throw new Error(`unexpected ${name}`);
    const item = items.get(k(input.Key)) || { ...input.Key };
    const names = input.ExpressionAttributeNames || {};
    const values = input.ExpressionAttributeValues || {};
    if (input.ConditionExpression) {
      const [left, right] = input.ConditionExpression.split(' = ');
      if (item[names[left] || left] !== values[right]) throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
    }
    for (const [, clause, body] of input.UpdateExpression.matchAll(/(SET|REMOVE|ADD) (.*?)(?= (?:SET|REMOVE|ADD) |$)/g)) {
      for (const part of body.split(', ')) {
        if (clause === 'SET') {
          const [field, token] = part.split(' = ');
          item[names[field] || field] = values[token];
        } else if (clause === 'REMOVE') delete item[names[part] || part];
        else {
          const [field, token] = part.split(' ');
          item[field] = (item[field] || 0) + values[token];
        }
      }
    }
    items.set(k(input.Key), item);
    return { Attributes: structuredClone(item) };
  },
};
const getItem = async (key) => structuredClone(items.get(`${key.pk}|${key.sk}`));
async function update(key, set, remove = []) {
  const item = items.get(`${key.pk}|${key.sk}`) || { ...key };
  Object.assign(item, set);
  for (const field of remove) delete item[field];
  items.set(`${key.pk}|${key.sk}`, item);
  return structuredClone(item);
}

ECSClient.prototype.send = async function send(command) {
  calls.push(['ecs', command.constructor.name, command.input]);
  if (command.constructor.name === 'RunTaskCommand') return { tasks: [{ taskArn: `arn:task/${calls.length}` }] };
  if (command.constructor.name === 'DescribeTasksCommand') return { tasks: [{ taskArn: command.input.tasks[0], lastStatus: 'PROVISIONING' }] };
  return {};
};
ElasticLoadBalancingV2Client.prototype.send = async function send(command) {
  calls.push(['elb', command.constructor.name, command.input]);
  const name = command.constructor.name;
  if (name === 'CreateTargetGroupCommand') return { TargetGroups: [{ TargetGroupArn: `arn:tg/${command.input.Name}` }] };
  if (name === 'CreateRuleCommand') return { Rules: [{ RuleArn: 'arn:rule/1' }] };
  if (name === 'DescribeTargetHealthCommand') return { TargetHealthDescriptions: [{ TargetHealth: { State: 'healthy' } }] };
  return {};
};
S3Client.prototype.send = async function send(command) {
  if (command.constructor.name === 'HeadObjectCommand') {
    if (homeExists) return {};
    throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
  }
  throw new Error(`unexpected S3 ${command.constructor.name}`);
};
globalThis.fetch = async (url, options) => {
  fetchCalls.push([url, options]);
  return { status: 202, ok: true, json: async () => ({}) };
};

const json = (statusCode, body) => ({ statusCode, body: JSON.stringify(body) });
const error = (statusCode, message) => json(statusCode, { error: message });
const parseJson = (event) => JSON.parse(event.body || '{}');
let githubConnected;
let githubRequests;
const workspaces = createWorkspaces({
  ddb, TABLE: 'projects', getItem, update, json, error, parseJson, seal, unseal,
  isStaff: (role) => role === 'admin' || role === 'superadmin',
  apiBase: () => 'https://api.example.com',
  getProjectsSecret: async () => PROJECTS_SECRET,
  userAccess: async () => (githubConnected ? { token: 'gho_usertoken', connection: { login: 'octo', installationId: 9, repositorySelection: 'all' } } : null),
  github: async (path, options) => {
    githubRequests.push([path, options]);
    return { id: 77, clone_url: `https://github.com/octo/${options.body.name}.git`, full_name: `octo/${options.body.name}`, html_url: `https://github.com/octo/${options.body.name}` };
  },
  includeInInstallation: async () => {},
});

const who = (plan = 'scale', role = 'user') => ({ userId: 'user-1', plan, role, profile: {} });
const call = async (method, path, body, person = who()) => {
  const res = await workspaces.routes({ body: body ? JSON.stringify(body) : undefined, requestContext: { domainName: 'api.example.com' } }, method, path, person);
  return { status: res.statusCode, body: JSON.parse(res.body) };
};
const ws = () => items.get('workspace#user-1|workspace');
const gateSecret = () => unseal(PROJECTS_SECRET, ws().gateSecret);
const taskEvent = (lastStatus, extra = {}) => ({
  source: 'aws.ecs',
  detail: { group: 'lyr-workspace', startedBy: 'user-1', taskArn: ws().taskArn, lastStatus, ...extra },
});

beforeEach(() => {
  items = new Map();
  calls = [];
  fetchCalls = [];
  homeExists = false;
  githubConnected = false;
  githubRequests = [];
});

async function startRunning() {
  await call('POST', '/projects/workspace/start');
  await workspaces.onTaskEvent(taskEvent('RUNNING', {
    startedAt: new Date(Date.now() - 90 * 60_000).toISOString(),
    attachments: [{ type: 'ElasticNetworkInterface', details: [{ name: 'privateIPv4Address', value: '10.92.0.5' }] }],
  }));
}

// ---------------------------------------------------------------- rules

test('plans: Launch has no workspace, Scale and Enterprise do, staff always do', () => {
  assert.equal(rules.workspaceLimitsFor('launch'), null);
  assert.equal(rules.workspaceLimitsFor('scale').hoursPerMonth, 60);
  assert.equal(rules.workspaceLimitsFor('launch', true).cpu, 2048);
});

test('remote URLs: https only, never with credentials in them', () => {
  assert.equal(rules.cleanRemoteUrl('https://gitlab.com/me/app.git'), 'https://gitlab.com/me/app.git');
  assert.equal(rules.cleanRemoteUrl('https://user:pass@gitlab.com/me/app.git'), null);
  assert.equal(rules.cleanRemoteUrl('http://gitlab.com/me/app.git'), null);
  assert.equal(rules.cleanRemoteUrl('https://gitlab.com/me/$(id)'), null);
  assert.equal(rules.folderError('..'), rules.folderError('a/b'));
  assert.equal(rules.folderError('my-app'), null);
  assert.equal(rules.branchError('--upload-pack=x') !== null, true);
  assert.equal(rules.folderFromUrl('https://github.com/o/My.App.git'), 'My.App');
  assert.equal(rules.tokenUser('gitlab.com'), 'oauth2');
});

test('the API and the gate read each other’s tokens and stamps', () => {
  const token = rules.sealToken('s3cret', { w: 'abc', action: { type: 'open' } });
  assert.equal(gateModule.openToken('s3cret', token).w, 'abc');
  assert.equal(gateModule.openToken('other', token), null);
  assert.equal(rules.openToken('s3cret', gateModule.sealToken('s3cret', { w: 'x' })).w, 'x');
  assert.ok(rules.stampValid('s3cret', 'save', gateModule.stamp('s3cret', 'save')));
  assert.ok(!rules.stampValid('s3cret', 'shutdown', gateModule.stamp('s3cret', 'save')));
  assert.equal(rules.openToken('s3cret', rules.sealToken('s3cret', { w: 'x' }, -1)), null);
});

// ---------------------------------------------------------------- API

test('Launch accounts are told to upgrade', async () => {
  const res = await call('POST', '/projects/workspace/start', null, who('launch'));
  assert.equal(res.status, 403);
  const status = await call('GET', '/projects/workspace', null, who('launch'));
  assert.equal(status.body.workspace.allowed, false);
});

test('start runs one Fargate task at the plan’s size, restoring saved files', async () => {
  homeExists = true;
  const res = await call('POST', '/projects/workspace/start');
  assert.equal(res.status, 202);
  assert.equal(res.body.workspace.status, 'starting');
  const run = calls.find(([, name]) => name === 'RunTaskCommand')[2];
  assert.equal(run.overrides.cpu, '1024');
  assert.equal(run.startedBy, 'user-1');
  const vars = Object.fromEntries(run.overrides.containerOverrides[0].environment.map((e) => [e.name, e.value]));
  assert.equal(vars.LYR_HOST, `${ws().wsid}.ws.lyrcloud.app`);
  assert.equal(vars.LYR_GATE_SECRET, gateSecret());
  assert.match(vars.LYR_RESTORE_URL, /^https:\/\/homes\.s3\.us-east-1\.amazonaws\.com\/homes\/user-1\.tar\.zst\?/);
  assert.equal(vars.LYR_MAX_MINUTES, '480');
  // Pressing Start again doesn't start a second task.
  assert.equal((await call('POST', '/projects/workspace/start')).status, 200);
  assert.equal(calls.filter(([, name]) => name === 'RunTaskCommand').length, 1);
});

test('a running task gets a route; the workspace is ready once the load balancer sees it healthy', async () => {
  await startRunning();
  assert.equal(ws().status, 'running');
  const rule = calls.find(([, name]) => name === 'CreateRuleCommand')[2];
  assert.deepEqual(rule.Conditions[0].HostHeaderConfig.Values, [`${ws().wsid}.ws.lyrcloud.app`]);
  assert.deepEqual(calls.find(([, name]) => name === 'RegisterTargetsCommand')[2].Targets, [{ Id: '10.92.0.5', Port: 8080 }]);
  const status = await call('GET', '/projects/workspace');
  assert.equal(status.body.workspace.ready, true);
});

test('clone links carry the connected GitHub token, sealed so only that workspace can read it', async () => {
  githubConnected = true;
  assert.equal((await call('POST', '/projects/workspace/open', { type: 'clone', url: 'https://github.com/octo/app' })).status, 409);
  await startRunning();
  const res = await call('POST', '/projects/workspace/open', { type: 'clone', url: 'https://github.com/octo/app', branch: 'dev' });
  assert.equal(res.status, 200);
  const url = new URL(res.body.url);
  assert.equal(url.host, `${ws().wsid}.ws.lyrcloud.app`);
  const payload = gateModule.openToken(gateSecret(), url.searchParams.get('t'));
  assert.deepEqual(payload.action, { type: 'clone', url: 'https://github.com/octo/app', folder: 'app', branch: 'dev', auth: { username: 'x-access-token', token: 'gho_usertoken' } });
  assert.equal(payload.githubToken, 'gho_usertoken');
});

test('push to a new GitHub repository creates it first; other hosts take their own token', async () => {
  githubConnected = true;
  await startRunning();
  const res = await call('POST', '/projects/workspace/open', { type: 'push', folder: 'app', github: { name: 'app-copy', private: true } });
  assert.equal(res.body.repo.fullName, 'octo/app-copy');
  assert.equal(githubRequests[0][0], '/user/repos');
  const gitlab = await call('POST', '/projects/workspace/open', { type: 'push', folder: 'app', url: 'https://gitlab.com/me/app.git', token: 'glpat-1' });
  const payload = gateModule.openToken(gateSecret(), new URL(gitlab.body.url).searchParams.get('t'));
  assert.deepEqual(payload.action.auth, { username: 'oauth2', token: 'glpat-1' });
  assert.equal((await call('POST', '/projects/workspace/open', { type: 'push', folder: '../etc', url: 'https://gitlab.com/me/app.git' })).status, 400);
});

test('only the workspace’s own gate can get an upload link', async () => {
  await startRunning();
  const save = (body) => workspaces.publicSave({ body: JSON.stringify({ workspaceId: ws().wsid, ...body }) });
  assert.equal((await save({ phase: 'url', stamp: rules.stamp('wrong', 'save') })).statusCode, 403);
  const link = await save({ phase: 'url', stamp: rules.stamp(gateSecret(), 'save') });
  assert.match(JSON.parse(link.body).url, /homes\/user-1\.tar\.zst\?.*X-Amz-Signature=/);
  await save({ phase: 'done', bytes: 1234, stamp: rules.stamp(gateSecret(), 'save') });
  assert.equal(ws().lastSaveBytes, 1234);
});

test('stop asks the gate to save and exit; the stopped task frees its route and counts its time once', async () => {
  await startRunning();
  const res = await call('POST', '/projects/workspace/stop');
  assert.equal(res.body.workspace.status, 'stopping');
  assert.equal(fetchCalls[0][0], `https://${ws().wsid}.ws.lyrcloud.app/_lyr/shutdown`);
  assert.ok(rules.stampValid(gateSecret(), 'shutdown', fetchCalls[0][1].headers['x-lyr-stamp']));
  assert.ok(!calls.some(([, name]) => name === 'StopTaskCommand'));
  const stopped = taskEvent('STOPPED', { startedAt: new Date(Date.now() - 90 * 60_000).toISOString(), stoppedAt: new Date().toISOString() });
  await workspaces.onTaskEvent(stopped);
  await workspaces.onTaskEvent(stopped);
  assert.equal(ws().status, 'stopped');
  assert.equal(ws().gateSecret, undefined);
  assert.ok(calls.some(([, name]) => name === 'DeleteRuleCommand'));
  assert.equal(items.get(`wsusage#user-1|${rules.monthKey()}`).minutes, 90);
});

test('a month’s hours used up means no more starts', async () => {
  items.set(`wsusage#user-1|${rules.monthKey()}`, { pk: 'wsusage#user-1', sk: rules.monthKey(), minutes: 60 * 60 });
  const res = await call('POST', '/projects/workspace/start');
  assert.equal(res.status, 429);
});

// ---------------------------------------------------------------- gate

async function startGate(run) {
  const exits = [];
  const gate = gateModule.createGate({
    env: { LYR_GATE_SECRET: 'gate-secret', LYR_WORKSPACE_ID: 'abc123abc123', LYR_HOST: 'abc123abc123.ws.lyrcloud.app', LYR_API: 'https://api.example.com' },
    run: run || (async () => ({ code: 0, output: '' })),
    exit: (code) => exits.push(code),
  });
  gate.server.listen(0, '127.0.0.1');
  await once(gate.server, 'listening');
  const base = `http://127.0.0.1:${gate.server.address().port}`;
  return { gate, base, exits, close: () => gate.server.close() };
}

const realFetch = (await import('node:http')).default;
function request(url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = realFetch.request(url, { method, headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('gate: a launch link signs in once, then the cookie works and the link can’t be reused', async () => {
  const { base, close } = await startGate();
  try {
    assert.equal((await request(`${base}/`)).status, 401);
    const token = rules.sealToken('gate-secret', { w: 'abc123abc123', action: { type: 'terminal' } });
    const first = await request(`${base}/_lyr/launch?t=${encodeURIComponent(token)}`);
    assert.equal(first.status, 302);
    assert.equal(first.headers.location, '/terminal/');
    const cookie = first.headers['set-cookie'][0].split(';')[0];
    assert.match(cookie, /^__Host-lyr_ws=/);
    assert.equal((await request(`${base}/_lyr/launch?t=${encodeURIComponent(token)}`)).status, 403);
    const wrong = rules.sealToken('gate-secret', { w: 'someoneelse', action: { type: 'open' } });
    assert.equal((await request(`${base}/_lyr/launch?t=${encodeURIComponent(wrong)}`)).status, 403);
    // Signed in, but a state-changing request from another site (a user site on lyrcloud.app) is refused.
    const foreign = await request(`${base}/some/path`, { method: 'POST', headers: { cookie, origin: 'https://evil.lyrcloud.app' } });
    assert.equal(foreign.status, 403);
  } finally {
    close();
  }
});

test('gate: clone jobs pass the token as a header, never in the URL, and blank it from the log', async () => {
  const ran = [];
  const { gate, base, close } = await startGate(async (args, cwd, secrets) => {
    ran.push(args);
    return { code: 0, output: `fetched with ${secrets[0] || ''}\n`.split(secrets[0] || '\u0000').join('***') };
  });
  try {
    const token = rules.sealToken('gate-secret', { w: 'abc123abc123', action: { type: 'clone', url: 'https://gitlab.com/me/app.git', folder: 'app', auth: { username: 'oauth2', token: 'glpat-1' } } });
    const res = await request(`${base}/_lyr/launch?t=${encodeURIComponent(token)}`);
    assert.equal(res.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const clone = ran.find((args) => args.includes('clone'));
    assert.ok(clone.every((arg) => !arg.includes('glpat-1@')));
    assert.ok(clone.includes(`http.https://gitlab.com/.extraHeader=Authorization: Basic ${Buffer.from('oauth2:glpat-1').toString('base64')}`));
    const job = [...gate.jobs.values()][0];
    assert.equal(job.state, 'done');
    assert.ok(!job.log.includes('glpat-1'));
  } finally {
    close();
  }
});

test('gate: only the API can tell it to stop', async () => {
  const { base, exits, close } = await startGate();
  globalThis.fetch = async (url) => {
    fetchCalls.push([url]);
    return { ok: true, status: 200, json: async () => ({ url: 'https://upload.example' }) };
  };
  try {
    assert.equal((await request(`${base}/_lyr/shutdown`, { method: 'POST', headers: { 'x-lyr-stamp': rules.stamp('nope', 'shutdown') } })).status, 403);
    assert.equal((await request(`${base}/_lyr/shutdown`, { method: 'POST', headers: { 'x-lyr-stamp': rules.stamp('gate-secret', 'shutdown') } })).status, 202);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(exits, [0]);
  } finally {
    close();
  }
});
