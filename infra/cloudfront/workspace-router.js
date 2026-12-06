// CloudFront Function (cloudfront-js-2.0, viewer request) on the workspaces distribution (infra/aws/workspaces.yml).
// https://<id>.<workspaces domain> goes to that workspace's Fargate task. The projects API writes the routes
// (api/projects/workspaces.mjs) while a task runs:
//   "<id>" -> {"o":"ec2-…compute-1.amazonaws.com","k":"<edge secret>"}
// k is sent as x-lyr-edge; the gate refuses requests without it. A missing key means the workspace is stopped.
import cf from 'cloudfront';

const kvs = cf.kvs();
const STOPPED = '<!doctype html><meta name="viewport" content="width=device-width"><title>Workspace stopped</title>' +
  '<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem"><h1>This workspace isn’t running</h1>' +
  '<p>Start it from your <a href="https://www.lyrcloud.com/dash/#/workspace">Lyrcloud dashboard</a>.</p>';

async function handler(event) {
  var request = event.request;
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : '';
  var id = host.split('.')[0];
  var route = null;
  if (/^[a-f0-9]{12}$/.test(id)) {
    try {
      var raw = await kvs.get(id); // CloudFront Functions reject await inside a call's arguments
      route = JSON.parse(raw);
    } catch (err) {
      route = null;
    }
  }
  if (!route || !route.o || !route.k) {
    return {
      statusCode: 404,
      statusDescription: 'Not Found',
      headers: { 'content-type': { value: 'text/html; charset=utf-8' }, 'cache-control': { value: 'no-store' } },
      body: { encoding: 'text', data: STOPPED },
    };
  }
  request.headers['x-lyr-edge'] = { value: route.k };
  cf.updateRequestOrigin({
    domainName: route.o,
    customOriginConfig: { port: 8080, protocol: 'http', sslProtocols: ['TLSv1.2'] },
    timeouts: { readTimeout: 60, connectionTimeout: 10 },
    connectionAttempts: 2,
  });
  return request;
}
