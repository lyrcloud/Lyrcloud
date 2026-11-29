// Lyrcloud Workspaces: VS Code and a terminal in the browser, one Fargate task per person, reached at
// https://<id>.<WS_DOMAIN> through a shared load balancer. Part of the projects Lambda (index.mjs passes
// its helpers in), because it reuses the GitHub connection and the plan checks.
//
//   GET  /projects/workspace                 status, size, hours used this month
//   POST /projects/workspace/start           start it (Scale and Enterprise plans, and staff)
//   POST /projects/workspace/stop            save the files and stop
//   POST /projects/workspace/open            { type: open|terminal|clone|push, ... } → a one-time launch link
//   GET  /admin/workspaces                   every workspace (staff)
//   POST /admin/workspaces/{userId}/stop     stop someone's workspace (staff)
//   POST /public/workspace/save              the gate asks where to upload a snapshot (signed by the gate)
// ECS task state changes (EventBridge) attach and detach the load balancer route.
//
// Files: the gate packs /home/coder and PUTs it to s3://WS_BUCKET/homes/<userId>.tar.zst through a presigned
// URL from this API, so the containers themselves hold no AWS credentials and can't reach anyone else's files.
import { randomBytes } from 'node:crypto';
import { DescribeTasksCommand, ECSClient, RunTaskCommand, StopTaskCommand } from '@aws-sdk/client-ecs';
import {
  CreateRuleCommand,
  CreateTargetGroupCommand,
  DeleteRuleCommand,
  DeleteTargetGroupCommand,
  DescribeTargetHealthCommand,
  ElasticLoadBalancingV2Client,
  RegisterTargetsCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  branchError,
  cleanRemoteUrl,
  folderError,
  folderFromUrl,
  IDLE_MINUTES,
  MAX_SNAPSHOT_BYTES,
  monthKey,
  sealToken,
  stamp,
  stampValid,
  tokenUser,
  workspaceLimitsFor,
} from './workspace-rules.mjs';

const GROUP = 'lyr-workspace';
const CONTAINER = 'workspace';

export function createWorkspaces(deps) {
  const env = process.env;
  const { ddb, TABLE, getItem, update, json, error, parseJson, isStaff, seal, unseal, getProjectsSecret, userAccess, github, includeInInstallation } = deps;
  const available = Boolean(env.WS_CLUSTER_ARN && env.WS_TASK_DEFINITION && env.WS_LISTENER_ARN);
  const domain = env.WS_DOMAIN || 'ws.lyrcloud.app';
  const dashUrl = env.DASH_URL || 'https://www.lyrcloud.com/dash/';
  const ecs = new ECSClient({});
  const elb = new ElasticLoadBalancingV2Client({});
  const s3 = new S3Client({});

  const wsKey = (userId) => ({ pk: `workspace#${userId}`, sk: 'workspace' });
  const idKey = (wsid) => ({ pk: `wsid#${wsid}`, sk: 'wsid' });
  const usageKey = (userId, month = monthKey()) => ({ pk: `wsusage#${userId}`, sk: month });
  const homeKey = (userId) => `homes/${userId}.tar.zst`;
  const hostOf = (item) => `${item.wsid}.${domain}`;
  const now = () => new Date().toISOString();
  const limitsOf = (who) => workspaceLimitsFor(who.plan, isStaff(who.role));

  async function usedMinutes(userId) {
    return (await getItem(usageKey(userId)))?.minutes || 0;
  }

  // The workspace row, created (with its public id) the first time someone looks.
  async function workspaceOf(userId) {
    const item = await getItem(wsKey(userId));
    if (item) return item;
    const wsid = randomBytes(6).toString('hex');
    await ddb.send(new UpdateCommand({ TableName: TABLE, Key: idKey(wsid), UpdateExpression: 'SET userId = :u', ExpressionAttributeValues: { ':u': userId } }));
    return update(wsKey(userId), { userId, wsid, status: 'stopped', createdAt: now() });
  }

  async function view(who, item) {
    const limits = limitsOf(who);
    const access = await userAccess(who.userId).catch(() => null);
    return {
      available,
      allowed: Boolean(limits),
      plan: who.plan,
      limits: limits ? { ...limits, idleMinutes: IDLE_MINUTES } : null,
      usedMinutes: await usedMinutes(who.userId),
      status: item.status,
      ready: Boolean(item.ready),
      url: `https://${hostOf(item)}`,
      startedAt: item.startedAt || null,
      lastSavedAt: item.lastSavedAt || null,
      lastSaveBytes: item.lastSaveBytes || null,
      lastSaveError: item.lastSaveError || null,
      lastStoppedAt: item.lastStoppedAt || null,
      lastStopReason: item.lastStopReason || null,
      github: access ? { connected: true, login: access.connection.login } : { connected: false },
    };
  }

  // ------------------------------------------------ the load balancer route

  async function attachRoute(item, ip) {
    const { TargetGroups } = await elb.send(new CreateTargetGroupCommand({
      Name: `lyr-ws-${item.wsid}`,
      Protocol: 'HTTP',
      Port: 8080,
      VpcId: env.WS_VPC_ID,
      TargetType: 'ip',
      HealthCheckPath: '/_lyr/health',
      HealthCheckIntervalSeconds: 10,
      HealthyThresholdCount: 2,
      UnhealthyThresholdCount: 3,
      Matcher: { HttpCode: '200' },
      Tags: [{ Key: 'lyr:workspace', Value: item.wsid }],
    }));
    const tgArn = TargetGroups[0].TargetGroupArn;
    await elb.send(new RegisterTargetsCommand({ TargetGroupArn: tgArn, Targets: [{ Id: ip, Port: 8080 }] }));
    for (let attempt = 0; ; attempt += 1) {
      const priority = 1000 + Math.floor(Math.random() * 48000);
      try {
        const { Rules } = await elb.send(new CreateRuleCommand({
          ListenerArn: env.WS_LISTENER_ARN,
          Priority: priority,
          Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: [hostOf(item)] } }],
          Actions: [{ Type: 'forward', TargetGroupArn: tgArn }],
        }));
        return { tgArn, ruleArn: Rules[0].RuleArn };
      } catch (err) {
        if (err.name !== 'PriorityInUseException' || attempt >= 5) throw err;
      }
    }
  }

  async function detachRoute(item) {
    if (item.ruleArn) await elb.send(new DeleteRuleCommand({ RuleArn: item.ruleArn })).catch((err) => { if (err.name !== 'RuleNotFoundException') throw err; });
    if (item.tgArn) await elb.send(new DeleteTargetGroupCommand({ TargetGroupArn: item.tgArn })).catch((err) => { if (err.name !== 'TargetGroupNotFoundException') throw err; });
  }

  const taskIp = (task) => task.attachments?.find((a) => a.type === 'ElasticNetworkInterface' || a.type === 'eni')
    ?.details?.find((d) => d.name === 'privateIPv4Address')?.value;

  // ------------------------------------------------ task state

  async function onRunning(task) {
    const item = await getItem(wsKey(task.startedBy));
    if (!item || item.taskArn !== task.taskArn || item.status !== 'starting') return;
    const ip = taskIp(task);
    if (!ip) throw new Error(`No IP address on ${task.taskArn}`);
    const route = await attachRoute(item, ip);
    await update(wsKey(item.userId), { status: 'running', startedAt: task.startedAt ? new Date(task.startedAt).toISOString() : now(), ...route });
  }

  const STOP_REASONS = { idle: 'Stopped after 30 minutes without use', limit: 'Reached the session limit', stop: 'Stopped', staff: 'Stopped by Lyrcloud' };

  async function onStopped(task) {
    const item = await getItem(wsKey(task.startedBy));
    if (!item || item.taskArn !== task.taskArn) return;
    // Claim this stop once: EventBridge can deliver the same event twice.
    try {
      await ddb.send(new UpdateCommand({
        TableName: TABLE,
        Key: wsKey(item.userId),
        UpdateExpression: 'REMOVE taskArn',
        ConditionExpression: 'taskArn = :t',
        ExpressionAttributeValues: { ':t': task.taskArn },
      }));
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return;
      throw err;
    }
    await detachRoute(item);
    const started = task.startedAt ? new Date(task.startedAt).getTime() : null;
    const stopped = task.stoppedAt ? new Date(task.stoppedAt).getTime() : Date.now();
    const minutes = started ? Math.max(1, Math.ceil((stopped - started) / 60_000)) : 0;
    if (minutes) {
      await ddb.send(new UpdateCommand({
        TableName: TABLE,
        Key: usageKey(item.userId, monthKey(new Date(started))),
        UpdateExpression: 'ADD minutes :m SET expiresAt = :e',
        ExpressionAttributeValues: { ':m': minutes, ':e': Math.floor(Date.now() / 1000) + 400 * 86400 },
      }));
    }
    const reason = STOP_REASONS[item.stopReason] || (item.status === 'starting' ? `Couldn’t start: ${task.stoppedReason || 'unknown reason'}` : task.stoppedReason || 'Stopped');
    await update(wsKey(item.userId), { status: 'stopped', lastStoppedAt: now(), lastStopReason: reason }, ['gateSecret', 'ready', 'tgArn', 'ruleArn', 'stopReason', 'startedAt', 'checkedAt', 'stoppingAt']);
  }

  async function onTaskEvent(event) {
    const task = event.detail || {};
    if (task.group !== GROUP || !task.startedBy) return { ignored: true };
    if (task.lastStatus === 'RUNNING') await onRunning(task);
    if (task.lastStatus === 'STOPPED') await onStopped(task);
    return { ok: true };
  }

  // Catches up when an event was missed, and notices when the load balancer starts answering.
  async function reconcile(item) {
    if (!available || !['starting', 'running', 'stopping'].includes(item.status) || !item.taskArn) return item;
    if (item.checkedAt && Date.now() - item.checkedAt < 15_000 && (item.ready || item.status !== 'running')) return item;
    const { tasks = [] } = await ecs.send(new DescribeTasksCommand({ cluster: env.WS_CLUSTER_ARN, tasks: [item.taskArn] }));
    const task = tasks[0];
    if (!task || task.lastStatus === 'STOPPED') {
      await onStopped({ ...(task || {}), taskArn: item.taskArn, startedBy: item.userId, stoppedReason: task?.stoppedReason || 'The workspace stopped' });
      return getItem(wsKey(item.userId));
    }
    if (item.status === 'starting' && task.lastStatus === 'RUNNING') {
      await onRunning({ ...task, startedBy: item.userId });
      item = await getItem(wsKey(item.userId));
    }
    // A stop the gate didn't carry out (it hung or never got the message): stop the task outright.
    if (item.status === 'stopping' && item.stoppingAt && Date.now() - Date.parse(item.stoppingAt) > 10 * 60_000) {
      await ecs.send(new StopTaskCommand({ cluster: env.WS_CLUSTER_ARN, task: item.taskArn, reason: 'Stop timed out' }));
    }
    const set = { checkedAt: Date.now() };
    if (item.status === 'running' && !item.ready && item.tgArn) {
      const { TargetHealthDescriptions = [] } = await elb.send(new DescribeTargetHealthCommand({ TargetGroupArn: item.tgArn }));
      if (TargetHealthDescriptions.some((t) => t.TargetHealth?.State === 'healthy')) set.ready = true;
    }
    return update(wsKey(item.userId), set);
  }

  // ------------------------------------------------ start, stop, open

  async function start(event, who) {
    const limits = limitsOf(who);
    if (!limits) return error(403, 'Workspaces come with the Scale and Enterprise plans.');
    const item = await reconcile(await workspaceOf(who.userId));
    if (['starting', 'running'].includes(item.status)) return json(200, { workspace: await view(who, item) });
    if (item.status === 'stopping') return error(409, 'Your workspace is still saving its files. Try again in a moment.');
    const used = await usedMinutes(who.userId);
    const left = limits.hoursPerMonth * 60 - used;
    if (left < 5) return error(429, `You’ve used this month’s ${limits.hoursPerMonth} workspace hours.`);

    try {
      await ddb.send(new UpdateCommand({
        TableName: TABLE,
        Key: wsKey(who.userId),
        UpdateExpression: 'SET #s = :starting',
        ConditionExpression: '#s = :stopped',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':starting': 'starting', ':stopped': 'stopped' },
      }));
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return json(200, { workspace: await view(who, await getItem(wsKey(who.userId))) });
      throw err;
    }

    const gateSecret = randomBytes(32).toString('base64url');
    let restoreUrl = '';
    const hasHome = await s3.send(new HeadObjectCommand({ Bucket: env.WS_BUCKET, Key: homeKey(who.userId) })).then(() => true, () => false);
    if (hasHome) restoreUrl = await getSignedUrl(s3, new GetObjectCommand({ Bucket: env.WS_BUCKET, Key: homeKey(who.userId) }), { expiresIn: 3600 });
    const variables = {
      LYR_GATE_SECRET: gateSecret,
      LYR_WORKSPACE_ID: item.wsid,
      LYR_HOST: hostOf(item),
      LYR_API: deps.apiBase(event),
      LYR_DASH_URL: dashUrl,
      LYR_IDLE_MINUTES: String(IDLE_MINUTES),
      LYR_MAX_MINUTES: String(Math.min(limits.maxSessionHours * 60, left)),
      LYR_MAX_SNAPSHOT_BYTES: String(MAX_SNAPSHOT_BYTES),
      LYR_RESTORE_URL: restoreUrl,
    };
    try {
      const result = await ecs.send(new RunTaskCommand({
        cluster: env.WS_CLUSTER_ARN,
        taskDefinition: env.WS_TASK_DEFINITION,
        capacityProviderStrategy: [{ capacityProvider: env.WS_CAPACITY_PROVIDER || 'FARGATE', weight: 1 }],
        networkConfiguration: { awsvpcConfiguration: { subnets: String(env.WS_SUBNETS).split(','), securityGroups: [env.WS_SECURITY_GROUP], assignPublicIp: 'ENABLED' } },
        overrides: {
          cpu: String(limits.cpu),
          memory: String(limits.memory),
          containerOverrides: [{ name: CONTAINER, environment: Object.entries(variables).map(([name, value]) => ({ name, value })) }],
        },
        startedBy: who.userId,
        group: GROUP,
        tags: [{ key: 'lyr:user', value: who.userId }, { key: 'lyr:workspace', value: item.wsid }],
      }));
      const task = result.tasks?.[0];
      if (!task) throw new Error(result.failures?.[0]?.reason || 'No capacity right now');
      const saved = await update(wsKey(who.userId), { taskArn: task.taskArn, gateSecret: seal(await getProjectsSecret(), gateSecret), startRequestedAt: now() }, ['ready', 'stopReason', 'lastSaveError']);
      return json(202, { workspace: await view(who, saved) });
    } catch (err) {
      console.error('Starting a workspace failed', err);
      await update(wsKey(who.userId), { status: 'stopped', lastStopReason: `Couldn’t start: ${err.message}` });
      return error(503, 'Your workspace couldn’t start right now. Try again in a minute.');
    }
  }

  async function stopWorkspace(item, reason) {
    if (!['starting', 'running'].includes(item.status) || !item.taskArn) return item;
    const saved = await update(wsKey(item.userId), { status: 'stopping', stopReason: reason, stoppingAt: now() });
    // A running gate saves the files first (it may take longer than ECS waits after SIGTERM); otherwise stop the task.
    let asked = false;
    if (item.status === 'running' && item.gateSecret) {
      const secret = unseal(await getProjectsSecret(), item.gateSecret);
      asked = await fetch(`https://${hostOf(item)}/_lyr/shutdown`, { method: 'POST', headers: { 'x-lyr-stamp': stamp(secret, 'shutdown') }, signal: AbortSignal.timeout(5000) })
        .then((res) => res.status === 202, () => false);
    }
    if (!asked) await ecs.send(new StopTaskCommand({ cluster: env.WS_CLUSTER_ARN, task: item.taskArn, reason: `Lyrcloud: ${reason}` }));
    return saved;
  }

  async function launchLink(event, who, item) {
    if (item.status !== 'running' || !item.gateSecret) return error(409, 'Start your workspace first.');
    const body = parseJson(event);
    if (!body) return error(400, 'Invalid JSON body.');
    const type = body.type || 'open';
    const access = await userAccess(who.userId).catch(() => null);
    const githubToken = access?.token || null;
    const authFor = (url, token, username) => {
      const host = new URL(url).hostname;
      if (token) return { username: tokenUser(host, String(username || '').trim()), token: String(token).trim() };
      return host === 'github.com' && githubToken ? { username: 'x-access-token', token: githubToken } : null;
    };
    let action;
    let repo = null;
    if (type === 'open' || type === 'terminal') {
      if (body.folder && folderError(body.folder)) return error(400, folderError(body.folder));
      action = { type, folder: body.folder || null };
    } else if (type === 'clone') {
      const url = cleanRemoteUrl(body.url);
      if (!url) return error(400, 'Enter an https git URL, like https://github.com/owner/repo.');
      const folder = body.folder || folderFromUrl(url);
      const problem = folderError(folder) || branchError(body.branch);
      if (problem) return error(400, problem);
      action = { type, url, folder, branch: body.branch || null, auth: authFor(url, body.token, body.username) };
    } else if (type === 'push') {
      const problem = folderError(body.folder) || branchError(body.branch);
      if (problem) return error(400, problem);
      let url;
      if (body.github) {
        // A new repository on the connected GitHub account, then push to it.
        if (!access) return error(400, 'Connect GitHub first (on the Projects page).');
        const name = String(body.github.name || '').trim();
        if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) return error(400, 'Use a repository name of letters, numbers, dots, dashes and underscores.');
        const made = await github('/user/repos', { token: access.token, method: 'POST', body: { name, private: body.github.private !== false, auto_init: false } });
        await includeInInstallation(access, made.id);
        url = made.clone_url;
        repo = { fullName: made.full_name, url: made.html_url };
      } else {
        url = cleanRemoteUrl(body.url);
        if (!url) return error(400, 'Enter the https git URL to push to, without a password in it.');
      }
      action = { type, url, folder: body.folder, branch: body.branch || null, auth: authFor(url, body.token, body.username) };
    } else {
      return error(400, 'Type must be open, terminal, clone or push.');
    }
    const secret = unseal(await getProjectsSecret(), item.gateSecret);
    const token = sealToken(secret, { w: item.wsid, u: who.userId, action, githubToken });
    return json(200, { url: `https://${hostOf(item)}/_lyr/launch?t=${encodeURIComponent(token)}`, repo });
  }

  async function routes(event, method, path, who) {
    if (!available) return error(503, 'Workspaces aren’t switched on yet.');
    if (path === '/projects/workspace' && method === 'GET') {
      return json(200, { workspace: await view(who, await reconcile(await workspaceOf(who.userId))) });
    }
    if (path === '/projects/workspace/start' && method === 'POST') return start(event, who);
    const item = await reconcile(await workspaceOf(who.userId));
    if (path === '/projects/workspace/stop' && method === 'POST') return json(200, { workspace: await view(who, await stopWorkspace(item, 'stop')) });
    if (path === '/projects/workspace/open' && method === 'POST') {
      if (!limitsOf(who)) return error(403, 'Workspaces come with the Scale and Enterprise plans.');
      return launchLink(event, who, item);
    }
    return error(404, 'not_found');
  }

  async function adminRoutes(event, method, path) {
    if (path === '/admin/workspaces' && method === 'GET') {
      const items = [];
      let ExclusiveStartKey;
      do {
        const page = await ddb.send(new ScanCommand({ TableName: TABLE, FilterExpression: 'sk = :s', ExpressionAttributeValues: { ':s': 'workspace' }, ExclusiveStartKey }));
        items.push(...(page.Items || []));
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return json(200, {
        available,
        workspaces: items.map((item) => ({ userId: item.userId, wsid: item.wsid, status: item.status, startedAt: item.startedAt || null, lastSavedAt: item.lastSavedAt || null, lastStoppedAt: item.lastStoppedAt || null })),
      });
    }
    const match = path.match(/^\/admin\/workspaces\/([\w-]+)\/stop$/);
    if (match && method === 'POST') {
      const item = await getItem(wsKey(match[1]));
      if (!item) return error(404, 'No such workspace.');
      const saved = await stopWorkspace(item, 'staff');
      return json(200, { status: saved.status });
    }
    return error(404, 'not_found');
  }

  // The gate asks for an upload link and reports how the save went. It proves who it is with the
  // secret it was started with, which only this API and that one container know.
  async function publicSave(event) {
    const body = parseJson(event);
    const owner = body?.workspaceId && /^[a-f0-9]{12}$/.test(body.workspaceId) ? await getItem(idKey(body.workspaceId)) : null;
    const item = owner && (await getItem(wsKey(owner.userId)));
    if (!item?.gateSecret || !stampValid(unseal(await getProjectsSecret(), item.gateSecret), 'save', body.stamp)) return error(403, 'Not allowed.');
    // The gate stops itself when idle or at the session limit, saving first: remember why for the dashboard.
    if (['idle', 'limit'].includes(body.reason) && !item.stopReason) await update(wsKey(item.userId), { stopReason: body.reason });
    if (body.phase === 'url') {
      const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: env.WS_BUCKET, Key: homeKey(item.userId), ContentType: 'application/zstd' }), { expiresIn: 900 });
      return json(200, { url });
    }
    if (body.phase === 'done') {
      await update(wsKey(item.userId), { lastSavedAt: now(), lastSaveBytes: Number(body.bytes) || null }, ['lastSaveError']);
      return json(200, { ok: true });
    }
    if (body.phase === 'failed') {
      await update(wsKey(item.userId), { lastSaveError: body.error === 'too_big' ? `Your files are ${Math.round(Number(body.bytes) / 1024 ** 3 * 10) / 10} GB packed, over the ${MAX_SNAPSHOT_BYTES / 1024 ** 3} GB limit, so they weren’t saved. Delete build output or node_modules folders you don’t need.` : 'The last save failed.' });
      return json(200, { ok: true });
    }
    return error(400, 'Unknown phase.');
  }

  return { available, routes, adminRoutes, publicSave, onTaskEvent };
}
