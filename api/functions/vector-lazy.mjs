// The vector engine (vector-engine.mjs, bundled with the S3 Vectors client) is loaded the first time an
// index is used, so other calls don't pay for it at cold start. Tests replace these methods.
let loaded;
const load = async () => (loaded ??= (await import('./vector-engine.mjs')).engine);
const call = (method) => async (...args) => (await load())[method](...args);

export const vectorEngine = {
  createIndex: call('createIndex'),
  deleteIndex: call('deleteIndex'),
  put: call('put'),
  query: call('query'),
  get: call('get'),
  remove: call('remove'),
};
