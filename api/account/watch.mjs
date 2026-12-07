// Lambda entry for Lyr Watch (alerts.mjs): reads each source with the AWS SDK, runs the checks, emails the admin.
// Scheduled every 15 minutes by infra/aws/account-api.yml (lyrcloud-security-alerts); bundled by
// scripts/deploy-account-api.sh. The CloudTrail and REST API Gateway clients come from the Lambda runtime's SDK.
import { ApiGatewayV2Client, GetApisCommand } from '@aws-sdk/client-apigatewayv2';
import { CloudWatchClient, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch';
import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { CognitoIdentityProviderClient, ListUserPoolsCommand, ListUsersCommand } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import { createAlertStore, createWatch, productOfApi, TRAIL_EVENTS } from './alerts.mjs';

const split = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);
// Every CloudFront Function with Lyr Shield in it (scripts/deploy-live.sh, deploy-sites.sh, deploy-shield-sites.sh).
const SHIELD_FUNCTIONS = ['lyrcloud-url-rewrite', 'lyrcloud-sites-edge', 'lyrcloud-sites-viewer', 'lyrsoft-site-www-redirect', 'lyrpay-spa-rewrite', 'lyrtrip-url-rewrite', 'lyr-shield'];
const SHIELD_LOG_GROUPS = split(process.env.SHIELD_LOG_GROUPS || SHIELD_FUNCTIONS.map((name) => `/aws/cloudfront/function/${name}`).join(','));
const SIGNUP_LOG_GROUPS = split(process.env.SIGNUP_LOG_GROUPS || '/aws/lambda/lyrcloud-pre-sign-up,/aws/lambda/lyrcloud-account-api-me');
const ALERT_EMAILS = split(process.env.ALERT_EMAILS);
const MAIL_FROM = process.env.MAIL_FROM;
const MAX_PAGES = 10;
const MAX_USERS = 5000;

const logs = new CloudWatchLogsClient({});
const cognito = new CognitoIdentityProviderClient({});
const cw = new CloudWatchClient({});
const apigw2 = new ApiGatewayV2Client({});
const ses = new SESv2Client({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function filterLogs(groups, pattern, since, until) {
  const messages = [];
  for (const logGroupName of groups) {
    let nextToken;
    let pages = 0;
    try {
      do {
        const page = await logs.send(new FilterLogEventsCommand({ logGroupName, filterPattern: pattern, startTime: since, endTime: until, nextToken }));
        messages.push(...(page.events || []).map((e) => e.message));
        nextToken = page.nextToken;
      } while (nextToken && ++pages < MAX_PAGES);
    } catch (err) {
      if (err.name !== 'ResourceNotFoundException') throw err; // a log group appears with its first line
    }
  }
  return messages;
}

const sources = {
  shield: (since, until) => filterLogs(SHIELD_LOG_GROUPS, '"shield"', since, until),

  async signUps(since, until) {
    const out = [];
    for (const message of await filterLogs(SIGNUP_LOG_GROUPS, '"sign-up refused"', since, until)) {
      try {
        out.push(JSON.parse(message.slice(message.indexOf('{'))));
      } catch {
        // not one of ours
      }
    }
    return out;
  },

  async pools() {
    const { UserPools = [] } = await cognito.send(new ListUserPoolsCommand({ MaxResults: 60 }));
    const out = [];
    for (const pool of UserPools) {
      const users = [];
      let PaginationToken;
      do {
        const page = await cognito.send(new ListUsersCommand({ UserPoolId: pool.Id, PaginationToken, Limit: 60 }));
        users.push(...(page.Users || []));
        PaginationToken = page.PaginationToken;
      } while (PaginationToken && users.length < MAX_USERS);
      out.push({ name: pool.Name, users });
    }
    return out;
  },

  // Root calls are mostly CloudFormation and Lambda acting for deploys, so those pages go deeper.
  async trail(since, until, rootPages = 8) {
    const { CloudTrailClient, LookupEventsCommand } = await import('@aws-sdk/client-cloudtrail');
    const trail = new CloudTrailClient({});
    const lookups = [...TRAIL_EVENTS.map((name) => [{ AttributeKey: 'EventName', AttributeValue: name }, 1]), [{ AttributeKey: 'Username', AttributeValue: 'root' }, rootPages]];
    const events = new Map();
    for (const [attribute, pages] of lookups) {
      let NextToken;
      let page = 0;
      do {
        const res = await trail.send(new LookupEventsCommand({ LookupAttributes: [attribute], StartTime: new Date(since), EndTime: new Date(until), MaxResults: 50, NextToken }));
        for (const e of res.Events || []) events.set(e.EventId, e);
        NextToken = res.NextToken;
        await pause(550); // LookupEvents allows 2 calls a second
      } while (NextToken && ++page < pages);
    }
    return [...events.values()];
  },

  async apis(since, until) {
    const period = Math.max(60, Math.ceil((until - since) / 60000) * 60);
    const sum = async (Namespace, MetricName, Dimensions) => {
      const { Datapoints = [] } = await cw.send(new GetMetricStatisticsCommand({
        Namespace, MetricName, Dimensions, StartTime: new Date(since), EndTime: new Date(until), Period: period, Statistics: ['Sum'],
      }));
      return Datapoints.reduce((n, d) => n + (d.Sum || 0), 0);
    };
    const stats = [];
    let NextToken;
    do {
      const page = await apigw2.send(new GetApisCommand({ NextToken }));
      for (const api of page.Items || []) {
        const dims = [{ Name: 'ApiId', Value: api.ApiId }];
        stats.push({ name: api.Name, product: productOfApi(api.Name), c4xx: await sum('AWS/ApiGateway', '4xx', dims), c5xx: await sum('AWS/ApiGateway', '5xx', dims) });
      }
      NextToken = page.NextToken;
    } while (NextToken);
    const { APIGatewayClient, GetRestApisCommand } = await import('@aws-sdk/client-api-gateway');
    const { items = [] } = await new APIGatewayClient({}).send(new GetRestApisCommand({ limit: 100 }));
    for (const api of items) {
      const dims = [{ Name: 'ApiName', Value: api.name }];
      stats.push({ name: api.name, product: productOfApi(api.name), c4xx: await sum('AWS/ApiGateway', '4XXError', dims), c5xx: await sum('AWS/ApiGateway', '5XXError', dims) });
    }
    return { stats, throttles: await sum('AWS/Lambda', 'Throttles', []) };
  },
};

async function send({ subject, text, html }) {
  if (!MAIL_FROM || !ALERT_EMAILS.length) return false;
  await ses.send(new SendEmailCommand({
    FromEmailAddress: MAIL_FROM,
    Destination: { ToAddresses: ALERT_EMAILS },
    Content: { Simple: { Subject: { Data: subject }, Body: { Text: { Data: text }, Html: { Data: html } } } },
  }));
  return true;
}

// { "learnRootIps": 7 } marks the IPs root keys were used from in the last 7 days as known (no alerts).
// Site owners (Lyrcloud Sites, table lyrcloud-domains) get their own attack emails.
const SITES_TABLE = process.env.SITES_TABLE_NAME;
const owners = SITES_TABLE ? {
  async owner(domain) {
    const site = (await ddb.send(new GetCommand({ TableName: SITES_TABLE, Key: { pk: `site#${domain}`, sk: 'site' } }))).Item;
    return site ? { email: site.ownerEmail, alerts: site.securityAlerts !== false } : null;
  },
  async send(to, { subject, text, html }) {
    if (!MAIL_FROM) return;
    await ses.send(new SendEmailCommand({
      FromEmailAddress: MAIL_FROM,
      Destination: { ToAddresses: [to] },
      Content: { Simple: { Subject: { Data: subject }, Body: { Text: { Data: text }, Html: { Data: html } } } },
    }));
  },
} : null;

export const handler = async (event = {}) => {
  const watch = createWatch({ store: createAlertStore(ddb, process.env.ALERTS_TABLE_NAME, { GetCommand, PutCommand, QueryCommand }), sources, send, owners });
  if (event.learnRootIps) {
    const until = Date.now();
    return { known: await watch.learnRootIps(await sources.trail(until - Math.min(Number(event.learnRootIps), 30) * 86400000, until, 40)) };
  }
  return watch.run();
};
