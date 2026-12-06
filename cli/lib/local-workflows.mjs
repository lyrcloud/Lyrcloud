// Workflows under `lyrcloud dev`: instances live in memory and run in-process through the same runtime
// (runWorkflow) as on Lyrcloud. Sleeps, retries and waits use real timers, so a "1 day" sleep really waits
// a day: use short durations while developing, or send events with the instance's sendEvent().
import { randomBytes } from 'node:crypto';

const MAX_TIMER_MS = 2_147_000_000;

// run(workflow, instance, version) runs one pass: runtime.runWorkflow with `call` routed back here.
export function localWorkflows(run) {
  const instances = new Map(); // `${workflow}/${id}` -> instance
  const keyOf = (workflow, id) => `${workflow}/${id}`;
  const log = (inst, text) => console.log(`WORKFLOW ${inst.workflow} ${inst.id} ${text}`);
  const find = (workflow, id) => {
    const inst = instances.get(keyOf(workflow, id));
    if (!inst) throw new Error(`${workflow} has no instance ${id} (in this lyrcloud dev session).`);
    return inst;
  };

  function start(inst) {
    clearTimeout(inst.timer);
    inst.version += 1;
    inst.status = 'running';
    inst.waitingFor = null;
    inst.wakeAt = null;
    const version = inst.version;
    setImmediate(() => run(inst.workflow, inst.id, version).catch((err) => {
      inst.status = 'errored';
      inst.error = String(err?.message || err);
      log(inst, `\x1b[31merrored\x1b[0m: ${inst.error}`);
    }));
  }
  function later(inst, at) {
    clearTimeout(inst.timer);
    const version = inst.version;
    inst.timer = setTimeout(() => {
      if (inst.version === version && (inst.status === 'sleeping' || inst.status === 'waiting')) start(inst);
    }, Math.min(MAX_TIMER_MS, Math.max(0, at - Date.now())));
  }

  const publicOf = (inst) => ({
    id: inst.id, workflow: inst.workflow, status: inst.status, params: inst.params, output: inst.output ?? null, error: inst.error || null,
    steps: Object.keys(inst.steps).length, waitingFor: inst.waitingFor || null, wakeAt: inst.wakeAt || null, createdAt: inst.createdAt,
  });

  async function perform(request) {
    const { op, store: workflow } = request;
    if (op === 'workflow.create') {
      const id = request.options?.id ?? `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
      if (instances.has(keyOf(workflow, id))) throw new Error(`${workflow} already has an instance ${id}.`);
      const inst = { id, workflow, params: request.options?.params ?? null, status: 'queued', version: 0, steps: {}, events: [], createdAt: new Date().toISOString() };
      instances.set(keyOf(workflow, id), inst);
      log(inst, 'started');
      start(inst);
      return { id, workflow, status: 'running' };
    }
    if (op === 'workflow.load') {
      const inst = find(workflow, request.instance);
      if (inst.version !== request.version || inst.status !== 'running') return { stale: true };
      return { stale: false, params: inst.params, createdAt: inst.createdAt, steps: structuredClone(inst.steps), events: structuredClone(inst.events), now: Date.now() };
    }
    if (op === 'workflow.commit') {
      const inst = find(workflow, request.instance);
      if (inst.version !== request.version || inst.status !== 'running') return { stale: true };
      Object.assign(inst.steps, structuredClone(request.steps || {}));
      inst.events = inst.events.filter((e) => !(request.consumed || []).includes(e.key));
      for (const [name, rec] of Object.entries(request.steps || {})) {
        if (rec.done) log(inst, `step "${name}" ${rec.error ? `\x1b[31mfailed\x1b[0m: ${rec.error}` : 'done'}`);
        else if (rec.retryAt) log(inst, `step "${name}" failed (attempt ${rec.attempts}), retrying in ${Math.round((rec.retryAt - Date.now()) / 1000)} s: ${rec.lastError}`);
      }
      const { kind } = request.outcome || {};
      if (kind === 'complete' || kind === 'errored') {
        inst.status = kind;
        inst.output = request.outcome.output ?? null;
        inst.error = request.outcome.error || null;
        log(inst, kind === 'complete' ? `complete: ${JSON.stringify(inst.output)}` : `\x1b[31merrored\x1b[0m: ${inst.error}`);
      } else if (kind === 'sleep' || kind === 'wait') {
        if (kind === 'wait' && inst.events.some((e) => e.type === request.outcome.type)) {
          start(inst);
          return { ok: true };
        }
        inst.version += 1;
        inst.status = kind === 'wait' ? 'waiting' : 'sleeping';
        inst.waitingFor = kind === 'wait' ? request.outcome.type : null;
        inst.wakeAt = new Date(request.outcome.until).toISOString();
        log(inst, kind === 'wait' ? `waiting for a ${inst.waitingFor} event (until ${inst.wakeAt})` : `sleeping until ${inst.wakeAt}`);
        later(inst, request.outcome.until);
      } else {
        start(inst);
      }
      return { ok: true };
    }
    const inst = find(workflow, request.instance);
    if (op === 'workflow.status') return publicOf(inst);
    if (op === 'workflow.event') {
      const type = request.event?.type;
      if (!type) throw new Error('Give the event a type.');
      inst.events.push({ key: `${type}#${new Date().toISOString()}#${randomBytes(3).toString('hex')}`, type, payload: request.event.payload ?? null, at: new Date().toISOString() });
      log(inst, `got a ${type} event`);
      if (inst.status === 'waiting' && inst.waitingFor === type) start(inst);
      return { sent: true, type };
    }
    if (op === 'workflow.terminate') {
      clearTimeout(inst.timer);
      inst.version += 1;
      inst.status = 'terminated';
      log(inst, 'terminated');
      return { id: inst.id, status: 'terminated' };
    }
    if (op === 'workflow.resume') return publicOf(inst);
    throw new Error(`Unknown workflow operation ${op}.`);
  }

  return { perform, list: () => [...instances.values()].map(publicOf) };
}
