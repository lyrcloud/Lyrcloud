// CloudFront Function (viewer-request): lyrtrip.com and www.lyrtrip.com (lyrtrip-url-rewrite).
// Published by scripts/deploy-shield-sites.sh with Lyr Shield in front; Lyr Shield's source lives here in Lyrcloud.
// Routing copied from the live function (Lyrtrip infra/live.yml, UrlRewriteFunction): static export paths to .html.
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
  var uri = request.uri;
  if (uri.indexOf('/api/') === 0) return request; // the API's cache behavior routes these to Lambda
  var lastChar = uri.charAt(uri.length - 1);
  if (lastChar === '/') request.uri = uri + 'index.html';
  else if (uri.indexOf('.') === -1) request.uri = uri + '.html';
  return request;
}
