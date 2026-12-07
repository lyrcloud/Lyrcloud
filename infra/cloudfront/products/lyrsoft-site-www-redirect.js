// CloudFront Function (viewer-request): lyrsoft.com (lyrsoft-site-www-redirect).
// Published by scripts/deploy-shield-sites.sh with Lyr Shield in front; Lyr Shield's source lives here in Lyrcloud.
// Routing copied from Lyrsoft infra/aws/lyrsoft-site.yml (WwwRedirectFunction): www to the bare domain, folder index pages.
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
  var host = request.headers.host ? request.headers.host.value : '';
  if (host === 'www.lyrsoft.com') {
    return {
      statusCode: 301,
      statusDescription: 'Moved Permanently',
      headers: { location: { value: 'https://lyrsoft.com' + request.uri } },
    };
  }
  if (request.uri === '/app' || request.uri === '/chat') {
    return { statusCode: 301, statusDescription: 'Moved Permanently', headers: { location: { value: request.uri + '/' } } };
  }
  if (request.uri.endsWith('/')) request.uri += 'index.html';
  return request;
}
