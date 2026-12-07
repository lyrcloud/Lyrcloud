// DMARC reports without AWS: unpacking real-shaped report mail, parsing, adding up and the record helpers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync, gzipSync, crc32 } from 'node:zlib';
import { createDmarc, extractReports, parseReport, reportsHere, suggestRecord, unzip } from './dmarc.mjs';

const XML = (domain = 'shop.example', id = 'r-1', org = 'google.com') => `<?xml version="1.0" encoding="UTF-8" ?>
<feedback>
  <report_metadata><org_name>${org}</org_name><email>noreply-dmarc-support@google.com</email><report_id>${id}</report_id>
    <date_range><begin>1796601600</begin><end>1796687999</end></date_range></report_metadata>
  <policy_published><domain>${domain}</domain><adkim>r</adkim><aspf>r</aspf><p>none</p><sp>none</sp><pct>100</pct></policy_published>
  <record><row><source_ip>209.85.220.41</source_ip><count>12</count>
    <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row>
    <identifiers><header_from>${domain}</header_from></identifiers>
    <auth_results><dkim><domain>${domain}</domain><result>pass</result></dkim><spf><domain>${domain}</domain><result>pass</result></spf></auth_results></record>
  <record><row><source_ip>203.0.113.66</source_ip><count>5</count>
    <policy_evaluated><disposition>none</disposition><dkim>fail</dkim><spf>fail</spf></policy_evaluated></row>
    <identifiers><header_from>${domain}</header_from></identifiers>
    <auth_results><spf><domain>spammer.example</domain><result>fail</result></spf></auth_results></record>
</feedback>`;

// A one-file zip, the way Google and Microsoft send reports (with a data descriptor: local sizes are zero).
function zip(name, text) {
  const data = Buffer.from(text);
  const packed = deflateRawSync(data);
  const nameBuf = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 6); local.writeUInt16LE(8, 8);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 8); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc32(data), 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(0, 42);
  const head = Buffer.concat([local, nameBuf, packed]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + nameBuf.length, 12); end.writeUInt32LE(head.length, 16);
  return Buffer.concat([head, central, nameBuf, end]);
}

const mail = (attachment, type, name) => Buffer.from([
  'From: noreply-dmarc-support@google.com', 'To: dmarc@lyrcloud.com', 'Subject: Report domain: shop.example', 'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b1"', '', '--b1', 'Content-Type: text/plain', '', 'This is an aggregate report.', '',
  '--b1', `Content-Type: ${type}; name="${name}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${name}"`, '',
  attachment.toString('base64').replace(/(.{76})/g, '$1\r\n'), '--b1--', '',
].join('\r\n'));

test('reports come out of zipped, gzipped and plain attachments', () => {
  assert.deepEqual(unzip(zip('google.com!shop.example!1796601600!1796687999.xml', XML())), [XML()]);
  assert.equal(extractReports(mail(zip('r.xml', XML()), 'application/zip', 'r.zip'))[0], XML());
  assert.equal(extractReports(mail(gzipSync(XML()), 'application/gzip', 'r.xml.gz'))[0], XML());
  assert.equal(extractReports(mail(Buffer.from(XML()), 'text/xml', 'r.xml'))[0], XML());
  assert.deepEqual(extractReports(Buffer.from('Subject: hi\r\n\r\nJust text.')), []);
});

test('a report is read into rows with SPF and DKIM results', () => {
  const report = parseReport(XML());
  assert.deepEqual({ org: report.org, id: report.id, domain: report.domain, begin: report.begin, p: report.policy.p }, { org: 'google.com', id: 'r-1', domain: 'shop.example', begin: 1796601600, p: 'none' });
  assert.deepEqual(report.rows, [
    { ip: '209.85.220.41', count: 12, disposition: 'none', dkim: true, spf: true, headerFrom: 'shop.example' },
    { ip: '203.0.113.66', count: 5, disposition: 'none', dkim: false, spf: false, headerFrom: 'shop.example' },
  ]);
  assert.equal(parseReport('<feedback></feedback>'), null);
});

test('the record gets Lyrcloud as a report address, keeping what was there', () => {
  assert.equal(suggestRecord(null), 'v=DMARC1; p=none; rua=mailto:dmarc@lyrcloud.com');
  assert.equal(suggestRecord('v=DMARC1; p=quarantine; rua=mailto:a@x.com; adkim=s', 'reject'), 'v=DMARC1; p=reject; rua=mailto:a@x.com,mailto:dmarc@lyrcloud.com; adkim=s');
  assert.equal(suggestRecord('v=DMARC1; p=none; rua=mailto:dmarc@lyrcloud.com'), 'v=DMARC1; p=none; rua=mailto:dmarc@lyrcloud.com');
  assert.equal(reportsHere('v=DMARC1; p=none; rua=mailto:a@x.com, mailto:DMARC@lyrcloud.com!10m'), true);
  assert.equal(reportsHere('v=DMARC1; p=none'), false);
});

// A DynamoDB stand-in with just what dmarc.mjs uses.
function fakeDdb(sites) {
  const items = new Map();
  const key = (k) => `${k.pk}|${k.sk}`;
  for (const domain of sites) items.set(key({ pk: `site#${domain}`, sk: 'site' }), { pk: `site#${domain}`, sk: 'site' });
  const commands = {
    GetCommand: class { constructor(i) { this.op = 'get'; this.i = i; } },
    PutCommand: class { constructor(i) { this.op = 'put'; this.i = i; } },
    UpdateCommand: class { constructor(i) { this.op = 'update'; this.i = i; } },
    QueryCommand: class { constructor(i) { this.op = 'query'; this.i = i; } },
  };
  const ddb = {
    async send({ op, i }) {
      if (op === 'get') return { Item: items.get(key(i.Key)) };
      if (op === 'put') {
        if (i.ConditionExpression && items.has(key(i.Item))) throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
        items.set(key(i.Item), i.Item);
        return {};
      }
      if (op === 'update') {
        const item = items.get(key(i.Key)) || { ...i.Key };
        const v = i.ExpressionAttributeValues;
        const [add, set] = i.UpdateExpression.replace(/^ADD /, '').split(' SET ');
        for (const part of add.split(', ')) {
          const [rawName, ref] = part.split(' ');
          const name = i.ExpressionAttributeNames?.[rawName] || rawName;
          item[name] = v[ref] instanceof Set ? new Set([...(item[name] || []), ...v[ref]]) : (item[name] || 0) + v[ref];
        }
        for (const part of (set || '').split(', ').filter(Boolean)) {
          const [name, ref] = part.split(' = ');
          item[name] = v[ref];
        }
        items.set(key(i.Key), item);
        return {};
      }
      const v = i.ExpressionAttributeValues;
      return { Items: [...items.values()].filter((it) => it.pk === v[':pk'] && it.sk >= v[':from'] && it.sk <= v[':to']) };
    },
  };
  return { ddb, commands, items };
}

test('reports are stored once, per site, and add up into a summary', async () => {
  const { ddb, commands } = fakeDdb(['shop.example']);
  const objects = {
    'dmarc/m1': mail(zip('r.xml', XML()), 'application/zip', 'r.zip'),
    'dmarc/m2': mail(gzipSync(XML('mail.shop.example', 'r-2', 'Outlook.com')), 'application/gzip', 'r.gz'),
    'dmarc/m3': mail(Buffer.from(XML('stranger.example', 'r-3')), 'text/xml', 'r.xml'),
  };
  const now = () => Date.parse('2026-12-08T12:00:00Z');
  const dmarc = createDmarc({ ddb, TABLE: 't', commands, s3Get: async (k) => objects[k], now, reverse: async (ip) => (ip === '209.85.220.41' ? ['mail-sor-f41.google.com.'] : []) });
  const event = (ids) => ({ Records: ids.map((id) => ({ eventSource: 'aws:ses', ses: { mail: { messageId: id }, receipt: { recipients: ['dmarc@lyrcloud.com'] } } })) });
  const log = console.log;
  console.log = () => {};
  try {
    assert.deepEqual(await dmarc.inbound(event(['m1', 'm2', 'm3'])), { stored: 2, skipped: 1 }, 'a domain that isn’t a site is dropped');
    assert.deepEqual(await dmarc.inbound(event(['m1'])), { stored: 0, skipped: 1 }, 'the same report twice counts once');
  } finally {
    console.log = log;
  }
  const s = await dmarc.summary('shop.example', '30d');
  assert.deepEqual([s.messages, s.pass, s.dkim, s.spf, s.reports], [34, 24, 24, 24, 2]);
  assert.deepEqual(s.series, [{ date: '2026-12-07', messages: 34, pass: 24 }]);
  assert.deepEqual(s.sources.map((x) => [x.ip, x.messages, x.pass, x.host]), [['209.85.220.41', 24, 24, 'mail-sor-f41.google.com'], ['203.0.113.66', 10, 0, null]]);
  assert.deepEqual(s.reporters.map((r) => r.org).sort(), ['Outlook.com', 'google.com']);
});
