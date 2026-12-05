// The VPN API's storage interface (dynamo-db.mjs) in memory, for tests.
export function memoryDb({ users = {}, credit = {} } = {}) {
  const rows = new Map();
  const key = (pk, sk) => `${pk}\u0000${sk}`;
  const clone = (v) => (v == null ? null : structuredClone(v));
  return {
    rows, users, creditOf: credit,
    user: async (userId) => clone(users[userId]),
    get: async (pk, sk) => clone(rows.get(key(pk, sk))),
    put: async (item, { ifAbsent = false } = {}) => {
      if (ifAbsent && rows.has(key(item.pk, item.sk))) return false;
      rows.set(key(item.pk, item.sk), clone(item));
      return true;
    },
    del: async (pk, sk) => { rows.delete(key(pk, sk)); },
    add: async (pk, sk, numbers) => {
      const item = rows.get(key(pk, sk)) || { pk, sk };
      for (const [k, n] of Object.entries(numbers)) item[k] = Number(item[k] || 0) + n;
      rows.set(key(pk, sk), item);
      return clone(item);
    },
    set: async (pk, sk, values) => { rows.set(key(pk, sk), { ...(rows.get(key(pk, sk)) || { pk, sk }), ...clone(values) }); },
    query: async (pk) => [...rows.values()].filter((r) => r.pk === pk).map(clone),
    scanRows: async (row) => [...rows.values()].filter((r) => r.row === row).map(clone),
    credit: async (userId) => Number(credit[userId] || 0),
    spendCredit: async (userId, cents) => {
      if (Number(credit[userId] || 0) < cents) return null;
      credit[userId] = Number(credit[userId] || 0) - cents;
      return credit[userId];
    },
  };
}
