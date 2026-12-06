// In-memory DynamoDB and S3 for service tests (just the calls the services make).
export function fakeDdb() {
  const rows = new Map();
  const id = (t, k) => `${t}|${k.pk}|${k.sk}`;
  const cond = (row, expr, values) => {
    if (!expr) return true;
    if (expr === 'attribute_not_exists(pk)') return !row;
    if (expr === 'attribute_exists(pk)') return !!row;
    if (expr.startsWith('attribute_not_exists(images) OR')) return !row || row.images === undefined || row.images < values[':limit'];
    if (expr === 'cents >= :c') return (row?.cents || 0) >= values[':c'];
    throw new Error(`fake: ${expr}`);
  };
  const failed = () => Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' });
  return {
    rows,
    async send(cmd) {
      const input = cmd.input;
      const kind = cmd.constructor.name;
      if (kind === 'GetCommand') return { Item: structuredClone(rows.get(id(input.TableName, input.Key))) };
      if (kind === 'PutCommand') {
        if (!cond(rows.get(id(input.TableName, input.Item)), input.ConditionExpression, input.ExpressionAttributeValues)) throw failed();
        rows.set(id(input.TableName, input.Item), structuredClone(input.Item));
        return {};
      }
      if (kind === 'DeleteCommand') return rows.delete(id(input.TableName, input.Key)), {};
      if (kind === 'QueryCommand') {
        const pk = input.ExpressionAttributeValues[':pk'];
        let items = [...rows.entries()].filter(([k]) => k.startsWith(`${input.TableName}|${pk}|`)).map(([, v]) => structuredClone(v)).sort((a, b) => a.sk.localeCompare(b.sk));
        const values = input.ExpressionAttributeValues;
        const names = input.ExpressionAttributeNames || {};
        const range = /AND sk (>=|<=|>|<) (:\w+)/.exec(input.KeyConditionExpression || '');
        if (range) items = items.filter((r) => ({ '>=': r.sk >= values[range[2]], '<=': r.sk <= values[range[2]], '>': r.sk > values[range[2]], '<': r.sk < values[range[2]] })[range[1]]);
        // Simple filters only: "<attr> = :value" joined by AND.
        for (const [, l, v] of (input.FilterExpression || '').matchAll(/([#\w]+) = (:\w+)/g)) items = items.filter((r) => r[names[l] || l] === values[v]);
        if (input.ScanIndexForward === false) items.reverse();
        if (input.Limit) items = items.slice(0, input.Limit);
        return { Items: items };
      }
      if (kind === 'UpdateCommand') {
        const key = id(input.TableName, input.Key);
        const row = rows.get(key);
        const values = input.ExpressionAttributeValues || {};
        if (!cond(row, input.ConditionExpression, values)) throw failed();
        const names = input.ExpressionAttributeNames || {};
        const next = { ...(row || input.Key) };
        const expr = input.UpdateExpression;
        const add = /ADD (.*?)(?: SET .*)?$/.exec(expr);
        if (add) for (const [, f, v] of add[1].matchAll(/([#\w]+) (:\w+)/g)) next[names[f] || f] = (next[names[f] || f] || 0) + values[v];
        const set = /SET (.*?)(?: REMOVE (.*))?$/.exec(expr);
        if (set) {
          for (const part of set[1].split(',')) {
            const [l, r] = part.split('=').map((x) => x.trim());
            if (r) next[names[l] || l] = values[r];
          }
          for (const f of (set[2] || '').split(',').map((x) => x.trim()).filter(Boolean)) delete next[f];
        }
        rows.set(key, next);
        return { Attributes: structuredClone(next) };
      }
      throw new Error(`fake ddb: ${kind}`);
    },
  };
}

export function fakeS3() {
  const objects = new Map();
  const body = (buf) => ({ transformToByteArray: async () => new Uint8Array(buf) });
  return {
    objects,
    async send(cmd) {
      const i = cmd.input;
      const kind = cmd.constructor.name;
      if (kind === 'PutObjectCommand') return objects.set(i.Key, { body: Buffer.from(i.Body), type: i.ContentType, redirect: i.WebsiteRedirectLocation }), {};
      if (kind === 'GetObjectCommand') {
        const o = objects.get(i.Key);
        if (!o) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
        return { Body: body(o.body), ContentType: o.type };
      }
      if (kind === 'DeleteObjectCommand') return objects.delete(i.Key), {};
      if (kind === 'ListObjectsV2Command') return { Contents: [...objects.keys()].filter((k) => k.startsWith(i.Prefix || '')).sort().slice(0, i.MaxKeys || 1000).map((Key) => ({ Key })) };
      if (kind === 'DeleteObjectsCommand') return i.Delete.Objects.forEach((o) => objects.delete(o.Key)), {};
      throw new Error(`fake s3: ${kind}`);
    },
  };
}

