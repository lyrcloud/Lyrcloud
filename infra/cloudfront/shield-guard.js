// Runs Lyr Shield (shield.js, inserted just before this) on a viewer request. Returns the 403 to send back, or
// null to carry on. Inserted by scripts/lib/build-edge.mjs at its placeholder, in the product sites' functions
// (infra/cloudfront/products/). Blocks are logged as "shield <why> <host> <ip>", which Lyr Watch reads.
function shieldQuery(qs) {
  var parts = [];
  for (var key in qs) {
    var param = qs[key];
    var values = param.multiValue ? param.multiValue : [param];
    for (var i = 0; i < values.length; i++) parts.push(values[i].value === '' ? key : key + '=' + values[i].value);
  }
  return parts.length ? '?' + parts.join('&') : '';
}

async function shieldGuard(event) {
  var request = event.request;
  var why = await shield(request, event.viewer.ip, shieldQuery(request.querystring));
  if (!why) return null;
  console.log('shield ' + why + ' ' + (request.headers.host ? request.headers.host.value : '') + ' ' + event.viewer.ip);
  return {
    statusCode: 403,
    statusDescription: 'Forbidden',
    headers: { 'content-type': { value: 'text/plain; charset=utf-8' }, 'cache-control': { value: 'no-store' } },
    body: { encoding: 'text', data: 'Blocked by Lyr Shield (' + why + ').\n' },
  };
}
