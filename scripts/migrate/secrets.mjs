// Copies Secrets Manager secrets to the new account. Values are never printed.
//
//   node scripts/migrate/secrets.mjs --from old --to new [--only a,b] [--skip a,b] [--write]
//
// A secret the new account doesn't have is created; one it has (made by a stack, such as
// lyrcloud/functions-platform or lyrcloud-account-api/app-secret) gets the old value as a new version,
// so everything already signed with it keeps working. Secrets whose value is already the same are left alone.
// Webhook signing secrets (Stripe and the like) change when you add the new webhook URL at the provider:
// update those afterwards.
import {
  CreateSecretCommand,
  DescribeSecretCommand,
  GetSecretValueCommand,
  ListSecretsCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { accounts, all, parseArgs, retry } from './lib.mjs';

const USAGE = 'node scripts/migrate/secrets.mjs --from <profile> --to <profile> [--only a,b] [--skip a,b] [--write]';
const args = parseArgs();
const ctx = await accounts(args, USAGE);
const oldSm = ctx.client(SecretsManagerClient, 'from');
const newSm = ctx.client(SecretsManagerClient, 'to');

const list = (sm) => all((t) => sm.send(new ListSecretsCommand({ MaxResults: 100, ...t })), (p) => p.SecretList, 'NextToken');
const only = args.only ? new Set(String(args.only).split(',')) : null;
const skip = new Set(String(args.skip || '').split(',').filter(Boolean));
const oldSecrets = (await list(oldSm)).filter((s) => (!only || only.has(s.Name)) && !skip.has(s.Name) && !s.DeletedDate);
const newNames = new Set((await list(newSm)).map((s) => s.Name));

const value = (sm, id) => sm.send(new GetSecretValueCommand({ SecretId: id })).then(
  (v) => ({ SecretString: v.SecretString, SecretBinary: v.SecretBinary }),
  (error) => (error.name === 'ResourceNotFoundException' ? null : Promise.reject(error)),
);
const same = (a, b) => a && b && a.SecretString === b.SecretString && Buffer.compare(Buffer.from(a.SecretBinary || []), Buffer.from(b.SecretBinary || [])) === 0;

const counts = { create: 0, update: 0, same: 0, failed: 0 };
for (const secret of oldSecrets) {
  try {
    const old = await retry(() => value(oldSm, secret.ARN));
    if (!old) { console.log(`  ${secret.Name}: no value stored, skipped`); continue; }
    if (newNames.has(secret.Name)) {
      const current = await retry(() => value(newSm, secret.Name));
      if (same(old, current)) { counts.same++; console.log(`= ${secret.Name}`); continue; }
      const managedBy = (await newSm.send(new DescribeSecretCommand({ SecretId: secret.Name }))).Tags?.find((t) => t.Key === 'aws:cloudformation:stack-name')?.Value;
      console.log(`~ ${secret.Name}: new account's value replaced with the old one${managedBy ? ` (secret made by stack ${managedBy})` : ''}`);
      if (ctx.write) await retry(() => newSm.send(new PutSecretValueCommand({ SecretId: secret.Name, ...old })));
      counts.update++;
    } else {
      console.log(`+ ${secret.Name}`);
      if (ctx.write) {
        await retry(() => newSm.send(new CreateSecretCommand({
          Name: secret.Name,
          Description: secret.Description,
          Tags: (secret.Tags || []).filter((t) => !t.Key.startsWith('aws:')),
          ...old,
        })));
      }
      counts.create++;
    }
  } catch (error) {
    counts.failed++;
    console.log(`! ${secret.Name}: ${error.name}: ${error.message}`);
  }
}

console.log(`\n${counts.create} to create, ${counts.update} to overwrite, ${counts.same} already the same, ${counts.failed} failed.`);
console.log('KMS: secrets encrypted with a customer-managed key in the old account are created with the new account\'s default key.');
if (counts.failed) process.exitCode = 1;
