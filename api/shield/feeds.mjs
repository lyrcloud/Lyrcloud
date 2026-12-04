// Lyr Shield's bad-IP lists: fetched from public feeds and written to the Lyrcloud CDN's KeyValueStore, which
// the edge functions read (infra/cloudfront/shield.js). Runs on a schedule (infra/aws/shield.yml).
//
// Feeds (FEEDS, comma-separated):
//   drop  Spamhaus DROP: networks run by spammers and criminals (the default, like AWS's IP reputation list)
//   tor   Tor exit relays (off by default: it blocks every Tor visitor)
//
// Keys, so one lookup answers most requests and values stay under CloudFront's 1 KB:
//   "s#a.b"    -> "*" when the whole a.b.0.0/16 is listed, else base-36 ranges "lo-hi,n" of offsets in the /16
//                 (x*256+y for a.b.x.y), or "+" when that list wouldn't fit, and then:
//   "s#a.b.c"  -> "*" or base-36 ranges of the last octet
export const PREFIX = 's#';
const MAX_VALUE = 1000;
const BATCH = 50;
const FEEDS = {
  drop: { url: 'https://www.spamhaus.org/drop/drop_v4.json', parse: parseDrop, min: 500 },
  tor: { url: 'https://check.torproject.org/torbulkexitlist', parse: parseTor, min: 300 },
};

export function ip4(text) {
  const parts = String(text).split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return null;
  return parts.reduce((n, p) => n * 256 + Number(p), 0);
}

export function cidrRange(cidr) {
  const [base, bitsText = '32'] = String(cidr).trim().split('/');
  const start = ip4(base);
  const bits = Number(bitsText);
  if (start === null || !Number.isInteger(bits) || bits < 8 || bits > 32) return null; // nothing wider than a /8
  const size = 2 ** (32 - bits);
  const first = Math.floor(start / size) * size;
  return [first, first + size - 1];
}

// Spamhaus DROP v4: one JSON object per line, {"cidr": "1.10.16.0/20", ...}; the last line is metadata.
export function parseDrop(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    try {
      const item = JSON.parse(line);
      if (item?.cidr) out.push(item.cidr);
    } catch {
      // blank or partial line
    }
  }
  return out;
}

export function parseTor(text) {
  return String(text).split(/\s+/).filter((ip) => ip4(ip) !== null);
}

// Sorted, merged [start, end] ranges.
export function toRanges(entries) {
  const ranges = entries.map(cidrRange).filter(Boolean).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [lo, hi] of ranges) {
    const last = out[out.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else out.push([lo, hi]);
  }
  return out;
}

const serialize = (list) => list.map(([lo, hi]) => (lo === hi ? lo.toString(36) : `${lo.toString(36)}-${hi.toString(36)}`)).join(',');

// Map of key -> value for the KeyValueStore.
export function buildKeys(ranges) {
  const blocks = new Map(); // /16 number -> [[lo, hi]] offsets
  for (const [start, end] of ranges) {
    for (let block = Math.floor(start / 65536); block <= Math.floor(end / 65536); block++) {
      const base = block * 65536;
      const list = blocks.get(block) || blocks.set(block, []).get(block);
      list.push([Math.max(start, base) - base, Math.min(end, base + 65535) - base]);
    }
  }
  const keys = new Map();
  for (const [block, list] of blocks) {
    const name = `${PREFIX}${Math.floor(block / 256)}.${block % 256}`;
    if (list.length === 1 && list[0][0] === 0 && list[0][1] === 65535) {
      keys.set(name, '*');
      continue;
    }
    const value = serialize(list);
    if (value.length <= MAX_VALUE) {
      keys.set(name, value);
      continue;
    }
    keys.set(name, '+');
    const subnets = new Map();
    for (const [lo, hi] of list) {
      for (let c = Math.floor(lo / 256); c <= Math.floor(hi / 256); c++) {
        const sub = subnets.get(c) || subnets.set(c, []).get(c);
        sub.push([Math.max(lo, c * 256) - c * 256, Math.min(hi, c * 256 + 255) - c * 256]);
      }
    }
    for (const [c, sub] of subnets) {
      keys.set(`${name}.${c}`, sub.length === 1 && sub[0][0] === 0 && sub[0][1] === 255 ? '*' : serialize(sub));
    }
  }
  return keys;
}

// What has to change in the store to hold `wanted`: puts and deletes, touching only Shield keys.
export function diff(current, wanted) {
  const puts = [];
  const deletes = [];
  for (const [key, value] of wanted) if (current.get(key) !== value) puts.push({ Key: key, Value: value });
  for (const key of current.keys()) if (key.startsWith(PREFIX) && !wanted.has(key)) deletes.push({ Key: key });
  return { puts, deletes };
}

export async function readStore(client, kvsArn, ListKeysCommand) {
  const current = new Map();
  let NextToken;
  do {
    const page = await client.send(new ListKeysCommand({ KvsARN: kvsArn, NextToken, MaxResults: 50 }));
    for (const item of page.Items || []) if (item.Key.startsWith(PREFIX)) current.set(item.Key, item.Value);
    NextToken = page.NextToken;
  } while (NextToken);
  return current;
}

// Applies the changes 50 at a time; each call needs the store's current ETag and returns the next one.
export async function writeStore(client, kvsArn, { puts, deletes }, { DescribeKeyValueStoreCommand, UpdateKeysCommand }) {
  let { ETag } = await client.send(new DescribeKeyValueStoreCommand({ KvsARN: kvsArn }));
  const changes = [...puts.map((p) => ['put', p]), ...deletes.map((d) => ['delete', d])];
  for (let i = 0; i < changes.length; i += BATCH) {
    const batch = changes.slice(i, i + BATCH);
    const Puts = batch.filter(([kind]) => kind === 'put').map(([, item]) => item);
    const Deletes = batch.filter(([kind]) => kind === 'delete').map(([, item]) => item);
    ({ ETag } = await client.send(new UpdateKeysCommand({ KvsARN: kvsArn, IfMatch: ETag, ...(Puts.length && { Puts }), ...(Deletes.length && { Deletes }) })));
  }
}

export async function fetchFeeds(names, fetchImpl = fetch) {
  const entries = [];
  const counts = {};
  for (const name of names) {
    const feed = FEEDS[name];
    if (!feed) throw new Error(`Unknown feed ${name}`);
    const res = await fetchImpl(feed.url, { headers: { 'user-agent': 'lyr-shield-feeds/1.0' } });
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    const list = feed.parse(await res.text());
    // A broken download must not empty the list: keep what the store has instead.
    if (list.length < feed.min) throw new Error(`${name}: only ${list.length} entries (expected ${feed.min}+); store left as it is`);
    counts[name] = list.length;
    entries.push(...list);
  }
  return { entries, counts };
}

export async function handler() {
  const kvsArn = process.env.KVS_ARN;
  const names = (process.env.FEEDS || 'drop').split(',').map((s) => s.trim()).filter(Boolean);
  await import('../domains/sigv4a.mjs');
  const sdk = await import('@aws-sdk/client-cloudfront-keyvaluestore');
  const client = new sdk.CloudFrontKeyValueStoreClient({ region: 'us-east-1' });
  const { entries, counts } = await fetchFeeds(names);
  const wanted = buildKeys(toRanges(entries));
  const changes = diff(await readStore(client, kvsArn, sdk.ListKeysCommand), wanted);
  await writeStore(client, kvsArn, changes, sdk);
  const result = { feeds: counts, keys: wanted.size, put: changes.puts.length, deleted: changes.deletes.length };
  console.log(JSON.stringify(result));
  return result;
}
