// Lyr Shield: attack signatures and bad-IP lists at the edge, in place of AWS WAF managed rules.
// Not a function on its own: scripts/lib/build-edge.mjs puts it into site-edge.js and url-rewrite.js at their placeholder.
// The host file defines `kvs` (or null). Bad IPs are written to the KeyValueStore by api/shield/feeds.mjs:
//   "s#<a>.<b>"      -> "*" (the whole /16), "+" (look at the /24 keys), or base-36 ranges "lo-hi,n" of
//                       a.b.x.y offsets (x*256+y)
//   "s#<a>.<b>.<c>"  -> "*" or base-36 ranges of the last octet
// CloudFront Functions see no request body, so attacks in POST bodies are left to the origin.
var SHIELD_RULES = [
  // [reason, pattern, where]: 1 = path and query, 2 = path only, 3 = path, query and every header, 4 = user agent
  ['path traversal', /(\.\.|%2e%2e)(\/|\\|%2f|%5c)/i, 1],
  ['sensitive file', /\/(\.env|\.git\/|\.svn\/|\.hg\/|\.aws\/|\.ssh\/|\.htpasswd|\.ds_store|wp-config\.php|id_[rd]sa\b|phpinfo\.php|server-status)/i, 2],
  ['system file', /\/etc\/(passwd|shadow)|\/proc\/self\/|c:\\windows\\|\bcmd\.exe\b|\/bin\/(ba)?sh\b/i, 1],
  ['sql injection', /\bunion\b[\s\S]{0,30}\bselect\b|\bselect\b[\s\S]{1,80}\bfrom\b[\s\S]{0,40}\b(information_schema|pg_catalog|sysobjects|mysql\.user)\b|\b(sleep|benchmark|pg_sleep)\s*\(\s*\d|\bwaitfor\s+delay\b|['"`]\s*(or|and)\s+['"`]?\w+['"`]?\s*(=|like)\s*['"`]?\w|\bor\s+1\s*=\s*1\b|;\s*(drop|truncate|alter)\s+table\b|\b(extractvalue|updatexml)\s*\(/i, 1],
  ['cross-site scripting', /<\s*\/?\s*(script|iframe|object|embed|svg|math)\b|(java|vb)script\s*:|\bon(error|load|mouseover|focus|toggle|begin|animationstart)\s*=|document\.(cookie|domain)|\b(alert|prompt|confirm|eval)\s*\(/i, 1],
  ['log4shell', /\$\{\s*(jndi|lower|upper|env|sys|java|date|::-)/i, 3],
  ['scanner', /sqlmap|nikto|nuclei|masscan|zgrab|nmap|acunetix|netsparker|wpscan|dirbuster|gobuster|ffuf|feroxbuster|openvas|nessus|joomscan|whatweb/i, 4],
];

function shieldDecode(text) {
  var out = text.replace(/\+/g, ' ');
  for (var i = 0; i < 2; i++) {
    try {
      out = decodeURIComponent(out);
    } catch (err) {
      break;
    }
  }
  return out;
}

function shieldInRanges(list, n) {
  var parts = list.split(',');
  for (var i = 0; i < parts.length; i++) {
    var dash = parts[i].indexOf('-');
    var lo = parseInt(dash === -1 ? parts[i] : parts[i].slice(0, dash), 36);
    var hi = dash === -1 ? lo : parseInt(parts[i].slice(dash + 1), 36);
    if (n >= lo && n <= hi) return true;
  }
  return false;
}

async function shieldListed(ip) {
  if (!kvs || ip.indexOf(':') !== -1) return false;
  var p = ip.split('.');
  if (p.length !== 4) return false;
  var value;
  try {
    value = await kvs.get('s#' + p[0] + '.' + p[1]);
  } catch (err) {
    return false;
  }
  if (value === '*') return true;
  if (value !== '+') return shieldInRanges(value, Number(p[2]) * 256 + Number(p[3]));
  try {
    value = await kvs.get('s#' + p[0] + '.' + p[1] + '.' + p[2]);
  } catch (err) {
    return false;
  }
  return value === '*' || shieldInRanges(value, Number(p[3]));
}

// Why this request is refused, or null.
async function shield(request, ip, rawQuery) {
  var path = shieldDecode(request.uri);
  var query = shieldDecode(rawQuery);
  var ua = request.headers['user-agent'] ? request.headers['user-agent'].value : '';
  for (var i = 0; i < SHIELD_RULES.length; i++) {
    var rule = SHIELD_RULES[i];
    var where = rule[2];
    if (where === 4) {
      if (rule[1].test(ua)) return rule[0];
      continue;
    }
    if (rule[1].test(path) || (where !== 2 && rule[1].test(query))) return rule[0];
    if (where === 3) {
      for (var name in request.headers) {
        if (rule[1].test(shieldDecode(request.headers[name].value))) return rule[0];
      }
    }
  }
  var listed = await shieldListed(ip);
  return listed ? 'listed IP' : null;
}
