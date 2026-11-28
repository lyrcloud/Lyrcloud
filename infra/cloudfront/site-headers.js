// CloudFront Function (cloudfront-js-2.0, viewer response) on the Lyrcloud CDN for customer sites: adds
// secure headers for sites that switched them on ("h":1 in their KeyValueStore entry, see site-edge.js).
// Headers the site already sends are left alone.
import cf from 'cloudfront';

const kvs = cf.kvs();

async function handler(event) {
  var response = event.response;
  var host = (event.request.headers.host ? event.request.headers.host.value : '').toLowerCase();
  var conf;
  try {
    var raw = await kvs.get(host);
    conf = JSON.parse(raw);
  } catch (err) {
    return response;
  }
  if (!conf.h) return response;
  var add = {
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  };
  for (var name in add) if (!response.headers[name]) response.headers[name] = { value: add[name] };
  return response;
}
