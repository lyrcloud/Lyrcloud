import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { durationMs, instanceIdError, newInstanceId, overageCents, retryDelay, signWake, wakeSignatureOk, workflowNameError, cleanStepConfig } from './workflows.mjs';
import { createWorkflowService } from './workflow-service.mjs';
import { makeEnv, runWorkflow, workflowDuration } from './runtime.mjs';
import { cleanBindings } from './storage.mjs';

test('names, ids, durations and retries', () => {
  assert.equal(workflowNameError('signup'), null);
  assert.ok(workflowNameError('Sign Up'));
  assert.equal(instanceIdError('order-42'), null);
  assert.ok(instanceIdError('has space'));
  assert.ok(newInstanceId(2000) < newInstanceId(1000), 'newer ids sort first');
  for (const parse of [durationMs, workflowDuration]) {
    assert.equal(parse('10 seconds'), 10_000);
    assert.equal(parse('1 day'), 86_400_000);
    assert.equal(parse('3 ms'), 3);
    assert.equal(parse(500), 500);
    assert.equal(parse('soon'), null);
  }
  assert.deepEqual(cleanStepConfig({}), { limit: 3, delay: 10_000, backoff: 'exponential', timeout: null });
  assert.throws(() => cleanStepConfig({ retries: { backoff: 'random' } }));
  assert.equal(retryDelay({ delay: 1000, backoff: 'exponential' }, 3), 4000);
  assert.equal(retryDelay({ delay: 1000, backoff: 'linear' }, 3), 3000);
  assert.equal(overageCents(20_000, 20_000), 0);
  assert.equal(overageCents(120_000, 20_000), 200);
  const wake = { owner: 'u1', workflow: 'w', instance: 'i', version: 3 };
  assert.ok(wakeSignatureOk('k', { ...wake, sig: signWake('k', wake) }));
  assert.ok(!wakeSignatureOk('k', { ...wake, version: 4, sig: signWake('k', wake) }));
});

test('workflow bindings', async () => {
  assert.deepEqual(cleanBindings({ workflows: { SIGNUP: 'signup' } })[0], [{ binding: 'SIGNUP', type: 'workflow', name: 'signup' }]);
  assert.ok(cleanBindings({ workflows: { A: 'signup', B: 'signup' } })[1], 'listed twice');
  assert.ok(cleanBindings({ workflows: { A: 'Bad Name' } })[1]);
  const calls = [];
  const env = makeEnv({}, [{ binding: 'SIGNUP', type: 'workflow', name: 'signup' }], async (r) => { calls.push(r); return { id: 'x1' }; });
  const instance = await env.SIGNUP.create({ params: { email: 'a@b.c' } });
  assert.equal(instance.id, 'x1');
  await instance.status();
  await env.SIGNUP.get('x1').sendEvent({ type: 'paid' });
  await env.SIGNUP.get('x1').terminate();
  assert.deepEqual(calls.map((c) => c.op), ['workflow.create', 'workflow.status', 'workflow.event', 'workflow.terminate']);
});

// ---------------------------------------------------------------- the whole loop, with AWS faked

let rows;
let invokes;
let schedules;
let credit;
let plan;
let clock;
const realNow = Date.now;
const key = (k) => `${k.pk}|${k.sk}`;

function applyUpdate(item, input) {
  const names = input.ExpressionAttributeNames || {};
  const values = input.ExpressionAttributeValues || {};
  const attr = (n) => names[n] || n;
  const clauses = input.UpdateExpression.split(/\s(?=SET |ADD |REMOVE )/);
  for (const clause of clauses) {
    const [word, ...rest] = clause.trim().split(' ');
    const body = rest.join(' ');
    for (const part of body.split(/,\s*/)) {
      if (word === 'SET') {
        const [left, right] = part.split(/\s*=\s*/);
        item[attr(left.trim())] = structuredClone(values[right.trim()]);
      } else if (word === 'ADD') {
        const [field, v] = part.trim().split(/\s+/);
        item[attr(field)] = (item[attr(field)] || 0) + values[v];
      } else if (word === 'REMOVE') {
        delete item[attr(part.trim())];
      }
    }
  }
}
const ddb = {
  async send(command) {
    const name = command.constructor.name;
    const input = command.input;
    const conditionFails = () => Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
    if (input.TableName === 'credit') {
      if (credit < input.ExpressionAttributeValues[':c']) throw conditionFails();
      credit -= input.ExpressionAttributeValues[':c'];
      return {};
    }
    if (name === 'GetCommand') return { Item: structuredClone(rows.get(key(input.Key))) };
    if (name === 'PutCommand') {
      if (input.ConditionExpression === 'attribute_not_exists(pk)' && rows.has(key(input.Item))) throw conditionFails();
      rows.set(key(input.Item), structuredClone(input.Item));
      return {};
    }
    if (name === 'DeleteCommand') { rows.delete(key(input.Key)); return {}; }
    if (name === 'QueryCommand') {
      const items = [...rows.values()].filter((r) => r.pk === input.ExpressionAttributeValues[':pk']).sort((a, b) => a.sk.localeCompare(b.sk));
      return { Items: structuredClone(items) };
    }
    if (name === 'UpdateCommand') {
      const item = structuredClone(rows.get(key(input.Key))) || { ...input.Key };
      if (input.ConditionExpression === 'version = :v' && item.version !== input.ExpressionAttributeValues[':v']) throw conditionFails();
      applyUpdate(item, input);
      rows.set(key(input.Key), item);
      return { Attributes: structuredClone(item) };
    }
    throw new Error(`unexpected ${name}`);
  },
};
const lambda = { async send(command) { invokes.push({ fn: command.input.FunctionName, event: JSON.parse(Buffer.from(command.input.Payload).toString()) }); return {}; } };
const scheduler = { async send(command) { schedules.push({ at: command.input.ScheduleExpression, input: JSON.parse(command.input.Target.Input) }); return {}; } };
const service = createWorkflowService({
  ddb, lambda, scheduler, dataTable: 'data', creditTable: 'credit', scheduleGroup: 'g', schedulerRoleArn: 'role', platformArn: 'platform',
  secret: async () => 'k', planOf: async () => plan, functionName: (fn) => `lyrfn-${fn}`,
});
const month = () => new Date(Date.now()).toISOString().slice(0, 7);

beforeEach(() => {
  rows = new Map();
  invokes = [];
  schedules = [];
  credit = 0;
  plan = 'launch';
  clock = realNow();
  Date.now = () => clock;
});
afterEach(() => {
  Date.now = realNow;
});

// Runs every pending function invocation through the real runtime until nothing is left to do now.
async function drain(app, env = {}) {
  let runs = 0;
  while (invokes.length) {
    const { fn, event } = invokes.shift();
    const who = { owner: 'u1', fn: fn.replace('lyrfn-', '') };
    await runWorkflow({ default: app }, event, env, (request) => service.perform(who, request));
    if ((runs += 1) > 50) throw new Error('runaway');
  }
  return runs;
}
// Moves the clock and fires every schedule that is due (watchdogs too).
async function advance(ms) {
  clock += ms;
  const due = schedules.filter((s) => Date.parse(`${s.at.slice(3, -1)}Z`) <= clock);
  schedules = schedules.filter((s) => !due.includes(s));
  for (const s of due) await service.wake(s.input);
}
const statusOf = async (id) => service.status('u1', 'signup', id, { withSteps: true });

test('steps run once, sleep, wait for an event, and finish', async () => {
  await service.syncFunction('u1', 'app', ['signup'], 'launch');
  const ran = [];
  const app = {
    workflows: {
      async signup(event, step) {
        const user = await step.do('create user', async () => { ran.push('create'); return { id: 7, email: event.payload.email }; });
        await step.sleep('wait a day', '1 day');
        const paid = await step.waitForEvent('payment', { type: 'paid', timeout: '7 days' });
        await step.do('welcome', async () => { ran.push(`welcome ${user.id} ${paid.payload.amount}`); });
        return { done: user.id };
      },
    },
  };
  const { id } = await service.create('u1', 'signup', { id: 'ord-1', params: { email: 'a@b.c' } });
  await drain(app);
  let s = await statusOf(id);
  assert.equal(s.status, 'sleeping');
  assert.deepEqual(ran, ['create']);

  await advance(86_400_000 + 2000);
  await drain(app);
  s = await statusOf(id);
  assert.equal(s.status, 'waiting');
  assert.equal(s.waitingFor, 'paid');
  assert.deepEqual(ran, ['create'], 'the finished step isn’t run again');

  await service.sendEvent('u1', 'signup', id, { type: 'paid', payload: { amount: 10 } });
  await drain(app);
  s = await statusOf(id);
  assert.equal(s.status, 'complete');
  assert.deepEqual(s.output, { done: 7 });
  assert.deepEqual(ran, ['create', 'welcome 7 10']);
  assert.deepEqual(s.stepLog.map((x) => [x.step, x.status]), [['create user', 'done'], ['wait a day', 'done'], ['payment', 'done'], ['welcome', 'done']]);

  // The leftover watchdogs and the 7-day timeout are stale now and change nothing.
  await advance(8 * 86_400_000);
  assert.equal(invokes.length, 0);
  assert.equal((await statusOf(id)).status, 'complete');
  assert.ok(rows.get(`wfusage#u1|${month()}`).steps >= 4);
});

test('retries with backoff, then the error reaches the code', async () => {
  await service.syncFunction('u1', 'app', ['signup'], 'launch');
  let tries = 0;
  const app = {
    workflows: {
      async signup(event, step) {
        try {
          await step.do('flaky', { retries: { limit: 2, delay: '1 minute', backoff: 'exponential' } }, async () => {
            tries += 1;
            throw new Error(`boom ${tries}`);
          });
        } catch (err) {
          return { gaveUp: err.message };
        }
        return 'never';
      },
    },
  };
  const { id } = await service.create('u1', 'signup', {});
  await drain(app);
  assert.equal(tries, 1);
  assert.equal((await statusOf(id)).status, 'sleeping');
  await advance(61_000);
  await drain(app);
  assert.equal(tries, 2);
  await advance(121_000);
  await drain(app);
  assert.equal(tries, 3);
  const s = await statusOf(id);
  assert.equal(s.status, 'complete');
  assert.deepEqual(s.output, { gaveUp: 'boom 3' });
});

test('an early event is kept, timeouts throw, and terminate stops it', async () => {
  await service.syncFunction('u1', 'app', ['signup'], 'launch');
  const app = {
    workflows: {
      async signup(event, step) {
        await step.sleep('pause', '1 hour');
        const a = await step.waitForEvent('first', { type: 'go' });
        try {
          await step.waitForEvent('second', { type: 'never', timeout: '1 hour' });
        } catch (err) {
          return { got: a.payload, timedOut: err.message };
        }
        return 'no';
      },
    },
  };
  const { id } = await service.create('u1', 'signup', {});
  await drain(app);
  await service.sendEvent('u1', 'signup', id, { type: 'go', payload: 1 }); // before the workflow waits for it
  await advance(3_600_000 + 2000);
  await drain(app);
  assert.equal((await statusOf(id)).status, 'waiting');
  await advance(3_600_000 + 2000);
  await drain(app);
  const s = await statusOf(id);
  assert.equal(s.status, 'complete');
  assert.deepEqual(s.output, { got: 1, timedOut: 'Timed out waiting for a never event.' });

  const other = await service.create('u1', 'signup', {});
  await drain(app);
  assert.deepEqual(await service.terminate('u1', 'signup', other.id), { id: other.id, status: 'terminated' });
  await advance(3_600_000 + 2000);
  assert.equal(invokes.length, 0);
  await assert.rejects(service.sendEvent('u1', 'signup', other.id, { type: 'go' }), /terminated/);
});

test('crashes are retried by the watchdog, then give up', async () => {
  await service.syncFunction('u1', 'app', ['signup'], 'launch');
  const { id } = await service.create('u1', 'signup', {});
  for (let i = 0; i < 4; i += 1) {
    invokes.length = 0; // the run "crashed" without reporting back
    await advance(10 * 60_000 + 1000);
  }
  const s = await statusOf(id);
  assert.equal(s.status, 'errored');
  assert.match(s.error, /without reporting back/);
});

test('code errors, missing handlers, owners and plan limits', async () => {
  await service.syncFunction('u1', 'app', ['signup'], 'launch');
  const { id } = await service.create('u1', 'signup', {});
  await drain({ workflows: { async signup() { throw new Error('bad code'); } } });
  assert.equal((await statusOf(id)).error, 'bad code');
  const second = await service.create('u1', 'signup', {});
  await drain({});
  assert.match((await statusOf(second.id)).error, /has no workflows.signup/);

  await assert.rejects(service.syncFunction('u1', 'other', ['signup'], 'launch'), /already runs in app/);
  await assert.rejects(service.create('u1', 'nope', {}), /no workflow called nope/);
  await assert.rejects(service.create('u1', 'signup', { id: second.id }), /already has an instance/);
  await assert.rejects(service.perform({ owner: 'u1', fn: 'other' }, { op: 'workflow.load', store: 'signup', instance: id, version: 1 }), /runs in app/);
  await assert.rejects(service.status('u2', 'signup', id), /no instance/);

  rows.set(`wfusage#u1|${month()}`, { pk: 'wfusage#u1', sk: month(), steps: 20_000 });
  await assert.rejects(service.create('u1', 'signup', {}), /credit is too low/);
  credit = 10;
  assert.ok((await service.create('u1', 'signup', {})).id);

  await service.syncFunction('u1', 'app', [], 'launch');
  await assert.rejects(service.create('u1', 'signup', {}), /No function runs signup/);
  await service.deleteWorkflow('u1', 'signup');
  assert.equal((await service.overview('u1', 'launch')).workflows.length, 0);
  for (let i = 0; i < 10; i += 1) await service.syncFunction('u1', `f${i}`, [`w${i}x`], 'launch');
  await assert.rejects(service.syncFunction('u1', 'f10', ['w10x'], 'launch'), /includes 10 workflows/);
});

test('long runs hand over to a fresh run', async () => {
  await service.syncFunction('u1', 'app', ['signup'], 'launch');
  const app = {
    workflows: {
      async signup(event, step) {
        let total = 0;
        for (let i = 0; i < 5; i += 1) total += await step.do(`part ${i}`, async () => { clock += 5000; return i; });
        return total;
      },
    },
  };
  const { id } = await service.create('u1', 'signup', {});
  const runs = await drain(app);
  assert.ok(runs >= 2, 'it continued in another run');
  assert.deepEqual((await statusOf(id)).output, 10);
});
