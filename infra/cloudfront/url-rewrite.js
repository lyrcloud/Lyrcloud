// CloudFront Function (viewer-request) attached to both lyrcloud.com distributions.
// - Lyr Shield first (infra/cloudfront/shield.js, inserted at deploy time): attack signatures, and bad IPs when
//   the Lyrcloud CDN's KeyValueStore is associated. This replaced the AWS WAF web ACLs.
// - Redirects the bare domain to www. Cognito only allows www callback URLs, and
//   sessionStorage is per-origin, so sign-in must always happen on www.
// - Rewrites clean URLs to their S3 objects: /pricing -> /pricing/index.html.
import cf from 'cloudfront';

var kvs = null;
try {
  kvs = cf.kvs();
} catch (err) {
  kvs = null; // no KeyValueStore associated: signatures only
}

/*__SHIELD__*/

function queryString(qs) {
  var parts = [];
  for (var key in qs) {
    var param = qs[key];
    var values = param.multiValue ? param.multiValue : [param];
    for (var i = 0; i < values.length; i++) parts.push(values[i].value === '' ? key : key + '=' + values[i].value);
  }
  return parts.length ? '?' + parts.join('&') : '';
}

async function handler(event) {
  var request = event.request;
  var uri = request.uri;
  var host = request.headers.host ? request.headers.host.value : '';
  var qs = queryString(request.querystring);

  var why = await shield(request, event.viewer.ip, qs);
  if (why) {
    console.log('shield ' + why + ' ' + host + ' ' + event.viewer.ip);
    return {
      statusCode: 403,
      statusDescription: 'Forbidden',
      headers: { 'content-type': { value: 'text/plain; charset=utf-8' }, 'cache-control': { value: 'no-store' } },
      body: { encoding: 'text', data: 'Blocked by Lyr Shield (' + why + ').\n' },
    };
  }

  if (host === 'lyrcloud.com') {
    return {
      statusCode: 301,
      statusDescription: 'Moved Permanently',
      headers: {
        location: { value: 'https://www.lyrcloud.com' + uri + qs },
        'cache-control': { value: 'public,max-age=3600' },
      },
    };
  }

  if (uri.endsWith('/')) {
    request.uri = uri + 'index.html';
  } else if (uri.substring(uri.lastIndexOf('/') + 1).indexOf('.') === -1) {
    request.uri = uri + '/index.html';
  }
  return request;
}
