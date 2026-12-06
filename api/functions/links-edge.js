// Lyrcloud Links at the edge: one CloudFront Function (cloudfront-js-2.0) on both viewer events of the links CDN.
// Request: /<slug> on a host -> /s/<slug> (the shared domain) or /d/<host>/<slug> (a customer domain) in the bucket.
// Response: S3's website redirect is always a 301; make it a 302 that browsers don't cache (so edits and click
// counts work) and pass the visitor's query string on (utm_source and friends).
// deploy-functions.sh passes this file to the stack (comments and indentation stripped; keep it under 4 KB).
var SHARED = 'go.lyrcloud.com';

function prefixOf(host) {
  host = (host || '').toLowerCase();
  if (host === SHARED || host.slice(-15) === '.cloudfront.net') return '/s';
  return '/d/' + host;
}

function queryOf(qs) {
  var parts = [];
  for (var name in qs) {
    var v = qs[name];
    var list = v.multiValue ? v.multiValue : [v];
    for (var i = 0; i < list.length; i++) parts.push(encodeURIComponent(name) + (list[i].value === '' ? '' : '=' + encodeURIComponent(list[i].value)));
  }
  return parts.join('&');
}

function handler(event) {
  var req = event.request;
  if (event.context.eventType === 'viewer-request') {
    var host = req.headers.host ? req.headers.host.value : '';
    if (req.uri === '/') {
      req.uri = prefixOf(host) + '/';
      return req;
    }
    var slug = req.uri.slice(1);
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(slug)) req.uri = '/404.html';
    else req.uri = prefixOf(host) + '/' + slug;
    return req;
  }
  var res = event.response;
  res.headers['x-content-type-options'] = { value: 'nosniff' };
  res.headers['referrer-policy'] = { value: 'strict-origin-when-cross-origin' };
  if (res.statusCode === 301 && res.headers.location) {
    var location = res.headers.location.value;
    var q = queryOf(req.querystring);
    if (q) location += (location.indexOf('?') === -1 ? '?' : '&') + q;
    res.statusCode = 302;
    res.statusDescription = 'Found';
    res.headers.location = { value: location };
    res.headers['cache-control'] = { value: 'private, max-age=0' };
  }
  return res;
}
