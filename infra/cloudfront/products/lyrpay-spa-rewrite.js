// CloudFront Function (viewer-request): lyrpay.com (lyrpay-spa-rewrite).
// Published by scripts/deploy-shield-sites.sh with Lyr Shield in front; Lyr Shield's source lives here in Lyrcloud.
// Routing copied from Lyrpay template.yaml (SpaRewrite): www to the bare domain, index.html for app routes.
import cf from 'cloudfront';

var kvs = null;
try {
  kvs = cf.kvs();
} catch (err) {
  kvs = null; // no KeyValueStore associated: signatures only
}

/*__SHIELD__*/

/*__SHIELD_GUARD__*/

async function handler(event) {
  var blocked = await shieldGuard(event);
  if (blocked) return blocked;
  var request = event.request;
  var host = request.headers.host && request.headers.host.value;
  // One address for search engines: www.lyrpay.com/x -> lyrpay.com/x
  if (host && host.indexOf('www.') === 0) {
    var qs = shieldQuery(request.querystring);
    return {
      statusCode: 301,
      statusDescription: 'Moved Permanently',
      headers: { location: { value: 'https://' + host.slice(4) + request.uri + qs } },
    };
  }
  if (!/\.[a-zA-Z0-9]+$/.test(request.uri)) request.uri = '/index.html';
  return request;
}
