// CloudFront Function (viewer-request): Lyr Shield alone, for paths with no other edge logic.
// Published by scripts/deploy-shield-sites.sh with Lyr Shield in front; Lyr Shield's source lives here in Lyrcloud.
// Attached to mrshihab.com and to the API paths of lyrsoft.com (/public/*), lyrpay.com (/api/*) and www.lyrtrip.com (/api/search).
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
  return event.request;
}
