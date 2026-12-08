// The nightly Lyr Backup run (backup.mjs), started by EventBridge with { task: 'backup' }.
// Run it by hand with: aws lambda invoke --function-name lyrcloud-backups --payload '{"task":"backup"}' out.json
// { task: 'account-backup', owner } makes one account's restore point now (accounts.mjs).
import { CognitoIdentityProviderClient, ListUserPoolsCommand, ListUsersCommand } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient, ListTablesCommand, ScanCommand } from '@aws-sdk/client-dynamodb';
import { ListHostedZonesCommand, ListResourceRecordSetsCommand, Route53Client } from '@aws-sdk/client-route-53';
import { CopyObjectCommand, DeleteObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { createBackup } from './backup.mjs';

const env = process.env;
const ses = new SESv2Client({});

const backup = createBackup({
  clients: { ddb: new DynamoDBClient({}), cognito: new CognitoIdentityProviderClient({}), route53: new Route53Client({ region: 'us-east-1' }), s3: new S3Client({}) },
  commands: {
    ListTables: ListTablesCommand, Scan: ScanCommand, ListUserPools: ListUserPoolsCommand, ListUsers: ListUsersCommand,
    ListHostedZones: ListHostedZonesCommand, ListResourceRecordSets: ListResourceRecordSetsCommand,
    PutObject: PutObjectCommand, CopyObject: CopyObjectCommand, DeleteObject: DeleteObjectCommand, ListObjectsV2: ListObjectsV2Command,
  },
  snapshotBucket: env.SNAPSHOT_BUCKET,
  mirrorBucket: env.MIRROR_BUCKET,
  mirrorBuckets: String(env.MIRROR_SOURCES || '').split(',').map((b) => b.trim()).filter(Boolean),
  sitesTable: env.SITES_TABLE || 'lyrcloud-domains',
  accountTables: { functions: env.FUNCTIONS_TABLE || 'lyrcloud-functions', data: env.FUNCTIONS_DATA_TABLE || 'lyrcloud-functions-data' },
  objectsBucket: env.OBJECTS_BUCKET || '',
  unmarshall,
  notify: async (subject, text) => {
    if (!env.ALERT_EMAIL || !env.MAIL_FROM) return;
    await ses.send(new SendEmailCommand({ FromEmailAddress: env.MAIL_FROM, Destination: { ToAddresses: [env.ALERT_EMAIL] }, Content: { Simple: { Subject: { Data: subject }, Body: { Text: { Data: text } } } } }));
  },
});

export const handler = async (event = {}, context) => {
  // "Back up now" from the Backups page (api/functions/account-backups.mjs invokes this directly).
  if (event.task === 'account-backup') return backup.runAccount(event.owner);
  if (event.task !== 'backup') return { ignored: true };
  // Leave a minute to write the manifest before Lambda's own limit.
  const left = context?.getRemainingTimeInMillis?.() ?? 15 * 60_000;
  return backup.run({ deadlineMs: Math.max(60_000, left - 90_000) });
};
