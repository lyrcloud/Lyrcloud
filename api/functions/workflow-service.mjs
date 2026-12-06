// Lyrcloud Workflows (rules in workflows.mjs): instances, their saved steps, events, and wake-ups.
// Used by the platform function (env.WORKFLOW in functions, the runtime's load/commit, signed wake-ups
// from EventBridge Scheduler) and by the API (/workflows routes, deploys that register workflows).
//
// Data table rows:
//   wf#<owner>                         sk <workflow>  { fn } which function runs it
//   wfrun#<owner>#<workflow>           sk <id>        { status, version, params, output, error, wakeAt, waitingFor, crashes }
//   wfstep#<owner>#<workflow>#<id>     sk <step key>  { done, result, error, attempts, retryAt, until, waiting, timeoutAt }
//   wfevt#<owner>#<workflow>#<id>      sk <type>#<t>  { type, payload } events not yet taken by waitForEvent
//   wfusage#<owner>                    sk <month>     { steps, instances, chargedCents }
//
// An instance's `version` goes up every time a run starts. A run reports back (commit) with the version it
// was started with, and a wake-up carries the version it was scheduled for, so anything late or doubled is
// ignored.
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { CreateScheduleCommand } from '@aws-sdk/client-scheduler';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { atExpression } from './queues.mjs';
import {
  ACTIVE, eventsPk, FINISHED, instanceIdError, instanceKey, instancesPk, KEEP_DAYS, MAX_CRASHES, MAX_STEPS, newInstanceId, overageCents,
  signWake, sizeError, stepsPk, usageKey, wakeSignatureOk, WATCHDOG_MS, workflowKey, workflowLimitsFor, workflowNameError, workflowsPk,
} from './workflows.mjs';
import { StorageError } from './storage.mjs';
import { randomBytes } from 'node:crypto';

const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);
const ttl = (days) => Math.floor(Date.now() / 1000) + days * 86_400;
const RUNNING_STEP_DAYS = 400; // steps of an unfinished instance outlive its longest sleep

// deps: { ddb, lambda, scheduler, dataTable, creditTable?, scheduleGroup, schedulerRoleArn, platformArn, secret: async () => string,
//         planOf: async (owner) => plan, functionName: (fn) => Lambda name }
export function createWorkflowService(deps) {
  const T = () => deps.dataTable;
  const nowIso = () => new Date().toISOString();
  const get = async (Key) => (await deps.ddb.send(new GetCommand({ TableName: T(), Key, ConsistentRead: true }))).Item;
  const put = (Item, extra = {}) => deps.ddb.send(new PutCommand({ TableName: T(), Item, ...extra }));
  const del = (Key) => deps.ddb.send(new DeleteCommand({ TableName: T(), Key }));
  async function rowsOf(pk, { limit = Infinity, newestFirst = false } = {}) {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await deps.ddb.send(new QueryCommand({
        TableName: T(), KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk }, ExclusiveStartKey,
        ...(newestFirst ? { ScanIndexForward: true } : {}), ...(limit !== Infinity ? { Limit: Math.min(limit, 1000) } : {}),
      }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey && items.length < limit);
    return items.slice(0, limit);
  }
  const fail = (status, message) => new StorageError(status, message);

  // ---------------------------------------------------------------- workflows (registered by deploys)

  const listWorkflows = async (owner) => (await rowsOf(workflowsPk(owner))).sort((a, b) => a.sk.localeCompare(b.sk));

  // A deploy says which workflows the function runs: claim them, and let go of ones it no longer lists.
  async function syncFunction(owner, fn, names, plan) {
    const rows = await listWorkflows(owner);
    for (const name of names) {
      const problem = workflowNameError(name);
      if (problem) throw fail(400, problem);
      const row = rows.find((r) => r.sk === name);
      if (row?.fn && row.fn !== fn) throw fail(409, `The workflow ${name} already runs in ${row.fn}. Remove it from that function's lyrcloud.json first.`);
    }
    const fresh = names.filter((n) => !rows.some((r) => r.sk === n));
    const limit = workflowLimitsFor(plan).workflows;
    if (rows.length + fresh.length > limit) throw fail(403, `Your plan includes ${limit} workflows. Delete one with lyrcloud workflows delete, or upgrade your plan.`);
    for (const name of names) {
      const row = rows.find((r) => r.sk === name);
      await put({ ...workflowKey(owner, name), name, fn, createdAt: row?.createdAt || nowIso(), updatedAt: nowIso() });
    }
    for (const row of rows) {
      if (row.fn === fn && !names.includes(row.sk)) await put({ ...row, fn: null, updatedAt: nowIso() });
    }
  }
  async function detachFunction(owner, fn) {
    for (const row of await listWorkflows(owner)) if (row.fn === fn) await put({ ...row, fn: null, updatedAt: nowIso() });
  }

  async function workflowOf(owner, name) {
    const problem = workflowNameError(name);
    if (problem) throw fail(400, problem);
    const row = await get(workflowKey(owner, name));
    if (!row) throw fail(404, `You have no workflow called ${name}. Add "workflows": { "BINDING": "${name}" } to a function's lyrcloud.json and deploy it.`);
    return row;
  }

  async function instanceOf(owner, workflow, id) {
    const problem = instanceIdError(id);
    if (problem) throw fail(400, problem);
    const row = await get(instanceKey(owner, workflow, id));
    if (!row) throw fail(404, `${workflow} has no instance ${id}.`);
    return row;
  }

  // ---------------------------------------------------------------- billing

  async function spendCredit(owner, cents) {
    if (!deps.creditTable) return false;
    try {
      await deps.ddb.send(new UpdateCommand({
        TableName: deps.creditTable, Key: { pk: `credit#${owner}`, sk: 'credit' }, UpdateExpression: 'ADD cents :neg SET updatedAt = :t', ConditionExpression: 'cents >= :c',
        ExpressionAttributeValues: { ':neg': -cents, ':c': cents, ':t': nowIso() },
      }));
      return true;
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  }
  const addUsage = async (owner, field, n) => (await deps.ddb.send(new UpdateCommand({
    TableName: T(), Key: usageKey(owner, monthOf()), UpdateExpression: `ADD ${field} :n`, ExpressionAttributeValues: { ':n': n }, ReturnValues: 'ALL_NEW',
  }))).Attributes;

  // Counts steps; false when they go past the plan and credit can't cover them.
  async function meterSteps(owner, n) {
    if (n <= 0) return true;
    const limits = workflowLimitsFor(await deps.planOf(owner));
    const usage = await addUsage(owner, 'steps', n);
    const owed = overageCents(usage.steps, limits.steps) - (usage.chargedCents || 0);
    if (owed <= 0) return true;
    if (await spendCredit(owner, owed)) {
      await addUsage(owner, 'chargedCents', owed);
      return true;
    }
    return false;
  }
  async function canStart(owner) {
    const limits = workflowLimitsFor(await deps.planOf(owner));
    const usage = await get(usageKey(owner, monthOf()));
    if (!usage || (usage.steps || 0) < limits.steps) return true;
    const owed = overageCents((usage.steps || 0) + 1, limits.steps) - (usage.chargedCents || 0);
    return owed <= 0 || (await spendCredit(owner, owed).then(async (ok) => ok && (await addUsage(owner, 'chargedCents', owed), true)));
  }

  // ---------------------------------------------------------------- running

  async function schedule(row, at, kind) {
    const owner = row.ownerId;
    const wake = { owner, workflow: row.workflow, instance: row.sk, version: row.version, kind };
    await deps.scheduler.send(new CreateScheduleCommand({
      Name: `lyrw-${randomBytes(10).toString('hex')}`, GroupName: deps.scheduleGroup, ScheduleExpression: atExpression(Math.max(at, Date.now() + 1000)), ScheduleExpressionTimezone: 'UTC',
      FlexibleTimeWindow: { Mode: 'OFF' }, ActionAfterCompletion: 'DELETE', Description: `Lyrcloud workflow ${row.workflow} ${kind}`,
      Target: {
        Arn: deps.platformArn, RoleArn: deps.schedulerRoleArn, RetryPolicy: { MaximumRetryAttempts: 5 },
        Input: JSON.stringify({ lyrcloud: 'workflow-wake', ...wake, sig: signWake(await deps.secret(), wake) }),
      },
    }));
  }

  // Moves an instance from `fromVersion` to a new run: the function is invoked with the new version, and a
  // watchdog makes sure a run that never reports back is tried again. False if something else got there first.
  async function startRun(row, fromVersion, extra = {}) {
    const wf = await get(workflowKey(row.ownerId, row.workflow));
    const version = fromVersion + 1;
    const fn = wf?.fn || null;
    try {
      await deps.ddb.send(new UpdateCommand({
        TableName: T(), Key: { pk: row.pk, sk: row.sk }, ConditionExpression: 'version = :v',
        UpdateExpression: `SET ${['version = :n', '#s = :s', 'fn = :fn', 'updatedAt = :t', 'runStartedAt = :t', ...Object.keys(extra).map((k) => `#${k} = :${k}`)].join(', ')} REMOVE wakeAt, waitingFor`,
        ExpressionAttributeNames: { '#s': 'status', ...Object.fromEntries(Object.keys(extra).map((k) => [`#${k}`, k])) },
        ExpressionAttributeValues: { ':v': fromVersion, ':n': version, ':s': fn ? 'running' : 'paused', ':fn': fn, ':t': nowIso(), ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`:${k}`, v])) },
      }));
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
    if (!fn) {
      await setFields(row, { reason: `No function runs ${row.workflow} right now. Deploy one with "workflows" in its lyrcloud.json, then resume.` });
      return true;
    }
    const next = { ...row, version };
    await deps.lambda.send(new InvokeCommand({
      FunctionName: deps.functionName(fn), InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ lyrcloud: 'workflow', workflow: row.workflow, instance: row.sk, version })),
    }));
    await schedule(next, Date.now() + WATCHDOG_MS, 'watchdog');
    return true;
  }
  const setFields = (row, fields) => deps.ddb.send(new UpdateCommand({
    TableName: T(), Key: { pk: row.pk, sk: row.sk },
    UpdateExpression: `SET ${Object.keys(fields).map((k) => `#${k} = :${k}`).join(', ')}`,
    ExpressionAttributeNames: Object.fromEntries(Object.keys(fields).map((k) => [`#${k}`, k])),
    ExpressionAttributeValues: Object.fromEntries(Object.entries(fields).map(([k, v]) => [`:${k}`, v])),
  }));

  async function finish(row, version, fields) {
    try {
      await deps.ddb.send(new UpdateCommand({
        TableName: T(), Key: { pk: row.pk, sk: row.sk }, ConditionExpression: 'version = :v',
        UpdateExpression: `SET version = :n, finishedAt = :t, updatedAt = :t, expiresAt = :e, ${Object.keys(fields).map((k) => `#${k} = :${k}`).join(', ')} REMOVE wakeAt, waitingFor`,
        ExpressionAttributeNames: Object.fromEntries(Object.keys(fields).map((k) => [`#${k}`, k])),
        ExpressionAttributeValues: { ':v': version, ':n': version + 1, ':t': nowIso(), ':e': ttl(KEEP_DAYS), ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [`:${k}`, v])) },
      }));
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
    // Its steps and leftover events go when the instance does.
    for (const pk of [stepsPk(row.ownerId, row.workflow, row.sk), eventsPk(row.ownerId, row.workflow, row.sk)]) {
      for (const item of await rowsOf(pk)) await setFields(item, { expiresAt: ttl(KEEP_DAYS) });
    }
    return true;
  }

  // Parks an instance until `at` (a sleep, a retry or a wait's timeout), bumping the version so the
  // finished run's watchdog is ignored.
  async function park(row, version, status, at, extra = {}, { wakeUp = true } = {}) {
    try {
      await deps.ddb.send(new UpdateCommand({
        TableName: T(), Key: { pk: row.pk, sk: row.sk }, ConditionExpression: 'version = :v',
        UpdateExpression: `SET version = :n, #s = :s, wakeAt = :w, updatedAt = :t${extra.waitingFor ? ', waitingFor = :wf' : ' REMOVE waitingFor'}`,
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':v': version, ':n': version + 1, ':s': status, ':w': new Date(at).toISOString(), ':t': nowIso(), ...(extra.waitingFor ? { ':wf': extra.waitingFor } : {}) },
      }));
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
    if (wakeUp) await schedule({ ...row, version: version + 1 }, at, 'wake');
    return true;
  }

  // ---------------------------------------------------------------- instances

  async function create(owner, workflow, options = {}) {
    const wf = await workflowOf(owner, workflow);
    if (!wf.fn) throw fail(409, `No function runs ${workflow} right now. Deploy one with "workflows" in its lyrcloud.json.`);
    const id = options.id === undefined || options.id === null ? newInstanceId() : options.id;
    const problem = instanceIdError(id) || sizeError(options.params, 'params');
    if (problem) throw fail(400, problem);
    if (!(await canStart(owner))) throw fail(402, 'This month’s included workflow steps are used up, and your Lyrcloud credit is too low for more ($2 per 100,000 steps). Add credit or upgrade your plan.');
    const row = {
      ...instanceKey(owner, workflow, id), ownerId: owner, workflow, status: 'queued', version: 0, params: options.params ?? null, fn: wf.fn,
      crashes: 0, steps: 0, createdAt: nowIso(), updatedAt: nowIso(), expiresAt: ttl(RUNNING_STEP_DAYS),
    };
    try {
      await put(row, { ConditionExpression: 'attribute_not_exists(pk)' });
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') throw fail(409, `${workflow} already has an instance ${id}.`);
      throw err;
    }
    await addUsage(owner, 'instances', 1);
    await startRun(row, 0);
    return { id, workflow, status: 'running' };
  }

  // The runtime's first call in a run: the instance's input, saved steps and waiting events.
  async function load(who, workflow, id, version) {
    const row = await instanceOf(who.owner, workflow, id);
    if (row.fn !== who.fn) throw fail(403, `${workflow} runs in ${row.fn}, not ${who.fn}.`);
    if (row.version !== version || row.status !== 'running') return { stale: true };
    const steps = Object.fromEntries((await rowsOf(stepsPk(who.owner, workflow, id))).map((s) => [s.sk, {
      done: s.done === true, result: s.result, error: s.error, attempts: s.attempts || 0, retryAt: s.retryAt, until: s.until, timeoutAt: s.timeoutAt, at: s.at,
    }]));
    const events = (await rowsOf(eventsPk(who.owner, workflow, id))).map((e) => ({ key: e.sk, type: e.type, payload: e.payload, at: e.at }));
    return { stale: false, params: row.params ?? null, createdAt: row.createdAt, steps, events, now: Date.now() };
  }

  // The runtime's report at the end of a run: new step records, events it took, and what happens next.
  //   outcome: { kind: 'complete', output } | { kind: 'errored', error } | { kind: 'sleep', until }
  //          | { kind: 'wait', type, until } | { kind: 'continue' }
  async function commit(who, request) {
    const { workflow, instance: id, version, steps = {}, consumed = [], outcome = {} } = request;
    const row = await instanceOf(who.owner, workflow, id);
    if (row.fn !== who.fn) throw fail(403, `${workflow} runs in ${row.fn}, not ${who.fn}.`);
    if (row.version !== version || row.status !== 'running') return { stale: true };
    const keys = Object.keys(steps);
    if ((row.steps || 0) + keys.length > MAX_STEPS * 5) return failRun(row, version, `A workflow instance can run at most ${MAX_STEPS} steps (and ${MAX_STEPS * 5} step attempts).`);
    for (const key of keys) {
      const problem = sizeError(steps[key].result, `The result of step ${key}`);
      if (problem) return failRun(row, version, problem);
      await put({ pk: stepsPk(who.owner, workflow, id), sk: key, ...steps[key], expiresAt: ttl(RUNNING_STEP_DAYS) });
    }
    for (const key of consumed) await del({ pk: eventsPk(who.owner, workflow, id), sk: key });
    if (keys.length) await deps.ddb.send(new UpdateCommand({ TableName: T(), Key: { pk: row.pk, sk: row.sk }, UpdateExpression: 'ADD steps :n', ExpressionAttributeValues: { ':n': keys.length } }));
    if (!(await meterSteps(who.owner, keys.length))) {
      await park(row, version, 'paused', Date.now(), {}, { wakeUp: false });
      await setFields(row, { reason: 'This month’s included workflow steps are used up and Lyrcloud credit ran out. Add credit, then resume it.' });
      return { paused: true };
    }
    const kind = outcome.kind;
    if (kind === 'complete') {
      const problem = sizeError(outcome.output, 'The workflow’s output');
      if (problem) return failRun(row, version, problem);
      await finish(row, version, { status: 'complete', output: outcome.output ?? null });
    } else if (kind === 'errored') {
      await finish(row, version, { status: 'errored', error: String(outcome.error || 'Unknown error').slice(0, 2000) });
    } else if (kind === 'sleep' || kind === 'wait') {
      const at = Number(outcome.until);
      if (kind === 'wait') {
        // An event that arrived during the run is picked up straight away.
        const waiting = (await rowsOf(eventsPk(who.owner, workflow, id))).some((e) => e.type === outcome.type);
        if (waiting) return { next: (await startRun(row, version)) ? 'run' : 'stale' };
      }
      if (!(at > Date.now() + 1500)) return { next: (await startRun(row, version)) ? 'run' : 'stale' };
      await park(row, version, kind === 'wait' ? 'waiting' : 'sleeping', at, kind === 'wait' ? { waitingFor: String(outcome.type) } : {});
    } else {
      await startRun(row, version);
    }
    return { ok: true };
  }
  const failRun = async (row, version, message) => {
    await finish(row, version, { status: 'errored', error: message });
    return { ok: true };
  };

  // A signed wake-up from a schedule: a sleep or wait ended, or a run's watchdog went off.
  async function wake(event) {
    if (!wakeSignatureOk(await deps.secret(), event)) return { ok: false, error: 'bad signature' };
    const row = await get(instanceKey(event.owner, event.workflow, event.instance));
    if (!row || row.version !== event.version) return { ok: true, stale: true };
    if (event.kind === 'watchdog') {
      if (row.status !== 'running') return { ok: true, stale: true };
      const crashes = (row.crashes || 0) + 1;
      if (crashes > MAX_CRASHES) {
        await finish(row, row.version, { status: 'errored', error: `The run stopped without reporting back ${MAX_CRASHES + 1} times (did a step take longer than 20 seconds, or the function crash?). See lyrcloud logs ${row.fn}.` });
        return { ok: true, errored: true };
      }
      await startRun(row, row.version, { crashes });
      return { ok: true, restarted: true };
    }
    if (row.status !== 'sleeping' && row.status !== 'waiting') return { ok: true, stale: true };
    await startRun(row, row.version);
    return { ok: true, woke: true };
  }

  async function sendEvent(owner, workflow, id, raw = {}) {
    const row = await instanceOf(owner, workflow, id);
    const type = raw.type;
    if (typeof type !== 'string' || !/^[A-Za-z0-9_.:-]{1,100}$/.test(type)) throw fail(400, 'Give the event a type: 1–100 letters, digits and _ . : -, such as payment-received.');
    const problem = sizeError(raw.payload, 'The event payload');
    if (problem) throw fail(400, problem);
    if (!ACTIVE.has(row.status) && row.status !== 'paused') throw fail(409, `${id} is ${row.status}, so it can’t take events.`);
    await put({ pk: eventsPk(owner, workflow, id), sk: `${type}#${nowIso()}#${randomBytes(3).toString('hex')}`, type, payload: raw.payload ?? null, at: nowIso(), expiresAt: ttl(RUNNING_STEP_DAYS) });
    if (row.status === 'waiting' && row.waitingFor === type) await startRun(row, row.version);
    return { sent: true, type };
  }

  async function terminate(owner, workflow, id) {
    const row = await instanceOf(owner, workflow, id);
    if (FINISHED.has(row.status)) return { id, status: row.status };
    await finish(row, row.version, { status: 'terminated' });
    return { id, status: 'terminated' };
  }

  async function resume(owner, workflow, id) {
    const row = await instanceOf(owner, workflow, id);
    if (row.status !== 'paused') throw fail(409, `${id} is ${row.status}; only paused instances can be resumed.`);
    if (!(await canStart(owner))) throw fail(402, 'Your workflow steps are still used up. Add Lyrcloud credit first.');
    await startRun(row, row.version, { reason: null });
    return { id, status: 'running' };
  }

  const publicInstance = (row) => ({
    id: row.sk, workflow: row.workflow, status: row.status, params: row.params ?? null, output: row.output ?? null, error: row.error || null,
    reason: row.reason || null, steps: row.steps || 0, wakeAt: row.wakeAt || null, waitingFor: row.waitingFor || null,
    createdAt: row.createdAt, updatedAt: row.updatedAt, finishedAt: row.finishedAt || null,
  });

  async function status(owner, workflow, id, { withSteps = false } = {}) {
    const row = await instanceOf(owner, workflow, id);
    const out = publicInstance(row);
    if (withSteps) {
      out.stepLog = (await rowsOf(stepsPk(owner, workflow, id))).map((s) => ({
        step: s.sk, status: s.done ? (s.error ? 'failed' : 'done') : s.timeoutAt ? 'waiting' : s.until ? 'sleeping' : s.retryAt ? 'retrying' : 'running',
        attempts: s.attempts || 0, result: s.result, error: s.error || s.lastError || null, at: s.at || null,
      })).sort((a, b) => String(a.at).localeCompare(String(b.at)));
    }
    return out;
  }

  async function listInstances(owner, workflow, limit = 50) {
    await workflowOf(owner, workflow);
    const rows = await rowsOf(instancesPk(owner, workflow));
    return rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit).map(publicInstance);
  }

  async function overview(owner, plan) {
    const [rows, usage] = await Promise.all([listWorkflows(owner), get(usageKey(owner, monthOf()))]);
    return {
      workflows: rows.map((r) => ({ name: r.sk, fn: r.fn || null, createdAt: r.createdAt })),
      usage: { month: monthOf(), steps: usage?.steps || 0, instances: usage?.instances || 0, chargedCents: usage?.chargedCents || 0, limits: workflowLimitsFor(plan) },
      plan,
    };
  }

  async function deleteWorkflow(owner, name) {
    const wf = await workflowOf(owner, name);
    if (wf.fn) throw fail(409, `${name} still runs in ${wf.fn}. Remove it from that function's lyrcloud.json and deploy first.`);
    for (const row of await rowsOf(instancesPk(owner, name))) {
      if (!FINISHED.has(row.status)) await finish(row, row.version, { status: 'terminated' });
    }
    await del(workflowKey(owner, name));
  }

  // env.WORKFLOW ops from functions (who: { owner, fn } from the function's token).
  async function perform(who, request) {
    const { op, store: workflow } = request;
    if (op === 'workflow.load') return load(who, workflow, request.instance, request.version);
    if (op === 'workflow.commit') return commit(who, request);
    if (op === 'workflow.create') return create(who.owner, workflow, request.options || {});
    if (op === 'workflow.status') return status(who.owner, workflow, request.instance);
    if (op === 'workflow.event') return sendEvent(who.owner, workflow, request.instance, request.event || {});
    if (op === 'workflow.terminate') return terminate(who.owner, workflow, request.instance);
    if (op === 'workflow.resume') return resume(who.owner, workflow, request.instance);
    throw fail(400, `Unknown workflow operation ${op}.`);
  }

  // ---------------------------------------------------------------- API routes

  async function routes(event, method, path, who, { json, error, parseJson }) {
    if (!T()) return error(503, 'Workflows aren’t switched on yet.');
    const owner = who.userId;
    if (path === '/workflows' && method === 'GET') return json(200, await overview(owner, who.plan));
    const match = path.match(/^\/workflows\/([^/]+)(?:\/instances(?:\/([^/]+)(\/events|\/terminate|\/resume)?)?)?$/);
    if (!match) return error(404, 'not_found');
    const name = decodeURIComponent(match[1]);
    const hasInstances = path.includes('/instances');
    const id = match[2] ? decodeURIComponent(match[2]) : null;
    if (!hasInstances) {
      if (method === 'GET') {
        const wf = await workflowOf(owner, name);
        return json(200, { workflow: { name, fn: wf.fn || null, createdAt: wf.createdAt }, instances: await listInstances(owner, name) });
      }
      if (method === 'DELETE') {
        await deleteWorkflow(owner, name);
        return json(200, { deleted: name });
      }
      return error(404, 'not_found');
    }
    if (!id) {
      if (method === 'GET') return json(200, { instances: await listInstances(owner, name) });
      if (method === 'POST') {
        const body = parseJson(event);
        if (!body) return error(400, 'Invalid JSON body.');
        return json(200, await create(owner, name, { id: body.id, params: body.params }));
      }
      return error(404, 'not_found');
    }
    if (!match[3] && method === 'GET') return json(200, { instance: await status(owner, name, id, { withSteps: true }) });
    if (method !== 'POST') return error(404, 'not_found');
    if (match[3] === '/events') {
      const body = parseJson(event);
      if (!body) return error(400, 'Invalid JSON body.');
      return json(200, await sendEvent(owner, name, id, body));
    }
    if (match[3] === '/terminate') return json(200, await terminate(owner, name, id));
    if (match[3] === '/resume') return json(200, await resume(owner, name, id));
    return error(404, 'not_found');
  }

  return { syncFunction, detachFunction, create, load, commit, wake, sendEvent, terminate, resume, status, listInstances, overview, deleteWorkflow, perform, routes };
}
