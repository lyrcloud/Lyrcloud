// Loads the bundled KeyValueStore writer (challenge-kvs.mjs) on first use.
let mod;
const load = () => (mod ??= import('./challenge-kvs.mjs'));
export const kvs = {
  put: async (arn, key, value) => (await load()).putKey(arn, key, value),
  delete: async (arn, key) => (await load()).deleteKey(arn, key),
  get: async (arn, key) => (await load()).getKey(arn, key),
};
