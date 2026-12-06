// The database engine (db-engine.mjs, bundled with pg and the DSQL clients: about 4 MB) is loaded the first
// time a database is used, so other API calls and functions don't pay for it at cold start. Tests replace
// these methods.
let loaded;
const load = async () => (loaded ??= (await import('./db-engine.mjs')).engine);
const call = (method) => async (...args) => (await load())[method](...args);

export const engine = {
  createCluster: call('createCluster'),
  clusterStatus: call('clusterStatus'),
  deleteCluster: call('deleteCluster'),
  adminToken: call('adminToken'),
  query: call('query'),
  usage: call('usage'),
};

// db-engine.mjs throws errors named QueryError for SQL mistakes people should see.
export const isQueryError = (err) => err?.name === 'QueryError';
