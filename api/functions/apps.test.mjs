// App platform rules: secrets, cron triggers, the runtime's scheduled() handler.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanCrons, firesPerHour, openSecret, sealSecret, secretNameError, secretValueError, toScheduleExpression } from './apps.mjs';
import { makeEnv, runScheduled } from './runtime.mjs';

test('secrets are sealed to their owner, function and name', () => {
  const who = { owner: 'u1', fn: 'api', name: 'TOKEN' };
  const box = sealSecret('s3cret', who, 'abc123');
  assert.notEqual(box, 'abc123');
  assert.equal(openSecret('s3cret', who, box), 'abc123');
  assert.equal(openSecret('s3cret', { ...who, fn: 'other' }, box), null);
  assert.equal(openSecret('s3cret', { ...who, owner: 'u2' }, box), null);
  assert.equal(openSecret('s3cret', { ...who, name: 'OTHER' }, box), null);
  assert.equal(openSecret('different', who, box), null);
  assert.equal(openSecret('s3cret', who, 'garbage'), null);
  assert.notEqual(sealSecret('s3cret', who, 'abc123'), box, 'a fresh IV each time');
});

test('secret names and values', () => {
  assert.equal(secretNameError('STRIPE_KEY'), null);
  assert.match(secretNameError('1BAD'), /letters/);
  assert.match(secretNameError('LYR_TOKEN'), /kept for Lyrcloud/);
  assert.match(secretValueError(''), /empty/);
  assert.match(secretValueError('x'.repeat(9000)), /8 KB/);
  assert.equal(secretValueError('ok'), null);
});

test('crons become EventBridge expressions', () => {
  assert.deepEqual(toScheduleExpression('*/15 * * * *'), ['cron(0/15 * * * ? *)', null]);
  assert.deepEqual(toScheduleExpression('0 9 * * 1-5'), ['cron(0 9 ? * 2-6 *)', null]);
  assert.deepEqual(toScheduleExpression('30 2 1 * *'), ['cron(30 2 1 * ? *)', null]);
  assert.deepEqual(toScheduleExpression('0 0 * * SUN'), ['cron(0 0 ? * SUN *)', null]);
  assert.deepEqual(toScheduleExpression('0 0 * * 0,7'), ['cron(0 0 ? * 1,1 *)', null]);
  assert.match(toScheduleExpression('0 0 1 * 1')[1], /both/);
  assert.match(toScheduleExpression('* * *')[1], /five fields/);
  assert.match(toScheduleExpression('0 0 * * */2')[1], /Steps/);
  assert.match(toScheduleExpression('0 0 * * FUNDAY')[1], /weekday/);
});

test('plans limit how many crons and how often', () => {
  assert.equal(firesPerHour('*'), 60);
  assert.equal(firesPerHour('*/5'), 12);
  assert.equal(firesPerHour('0,30'), 2);
  assert.equal(firesPerHour('0-29/10'), 3);
  assert.match(cleanCrons(['* * * * *'], 'launch')[1], /every 5 minutes/);
  assert.equal(cleanCrons(['* * * * *'], 'scale')[1], null);
  assert.match(cleanCrons(['0 * * * *', '5 * * * *', '10 * * * *'], 'launch')[1], /2 cron triggers/);
  assert.deepEqual(cleanCrons(['0  *  * * *', '0 * * * *'], 'launch')[0], [{ cron: '0 * * * *', expression: 'cron(0 * * * ? *)' }]);
  assert.match(cleanCrons('0 * * * *', 'launch')[1], /list/);
  assert.deepEqual(cleanCrons(undefined, 'launch'), [[], null]);
});

test('secrets override variables in env', () => {
  const env = makeEnv({ A: 'var', B: 'var' }, [], null, { B: 'secret' });
  assert.deepEqual({ ...env }, { A: 'var', B: 'secret' });
});

test('scheduled() gets the cron and env', async () => {
  let seen;
  const mod = { default: { async scheduled(controller, env, ctx) { seen = { cron: controller.cron, type: controller.type, x: env.X }; ctx.waitUntil(Promise.resolve()); } } };
  assert.deepEqual(await runScheduled(mod, { lyrcloud: 'scheduled', cron: '0 * * * *' }, { X: 1 }), { ok: true });
  assert.deepEqual(seen, { cron: '0 * * * *', type: 'scheduled', x: 1 });
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    assert.deepEqual(await runScheduled({ default: { fetch() {} } }, { cron: '0 * * * *' }, {}), { ok: false });
    assert.deepEqual(await runScheduled({ default: { scheduled() { throw new Error('boom'); } } }, { cron: '0 * * * *' }, {}), { ok: false });
  } finally {
    console.error = original;
  }
  assert.match(errors[0], /no scheduled handler/);
  assert.match(errors[1], /boom/);
});
