// The Lyrcloud platform function. Deployed functions' env bindings (env.MY_KV, env.MY_BUCKET, see
// runtime.mjs) invoke it with { token, op, store, ... }. The token is signed by the API at deploy time
// and names the function's owner, so a function only ever reaches its own owner's storage.
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { openSecret, secretsPk } from './apps.mjs';
import { listModels, planOf, runChat, runEmbed } from './ai.mjs';
import { perform, readToken, StorageError } from './storage.mjs';

// Storage and AI operations for one owner; shared with the API's /storage and /ai routes.
export async function performAny(owner, request) {
  if (request.op === 'ai.run') return runChat(owner, request.model || undefined, request.input, request.options || {});
  if (request.op === 'ai.embed') return runEmbed(owner, request.model || undefined, request.input, request.options || {});
  if (request.op === 'ai.models') return listModels(await planOf(owner));
  return perform(owner, request);
}

export const secrets = new SecretsManagerClient({});
let secret;
export async function platformSecret() {
  if (process.env.PLATFORM_SECRET) return process.env.PLATFORM_SECRET;
  secret ??= (await secrets.send(new GetSecretValueCommand({ SecretId: process.env.PLATFORM_SECRET_NAME }))).SecretString;
  return secret;
}

export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// The function's own secrets, opened: { NAME: value }. Only the function named in the token gets them.
export async function secretsFor(who) {
  const { Items = [] } = await ddb.send(new QueryCommand({
    TableName: process.env.DATA_TABLE_NAME, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': secretsPk(who.owner, who.fn) },
  }));
  const secret = await platformSecret();
  const out = {};
  for (const row of Items) {
    const value = openSecret(secret, { owner: who.owner, fn: who.fn, name: row.sk }, row.value);
    if (value !== null) out[row.sk] = value;
  }
  return out;
}

export const handler = async (event) => {
  const who = readToken(await platformSecret(), event?.token);
  if (!who) return { ok: false, status: 401, error: 'This function’s storage token isn’t valid. Deploy it again.' };
  try {
    if (event.op === 'secrets.get') return { ok: true, result: await secretsFor(who) };
    return { ok: true, result: await performAny(who.owner, event) };
  } catch (err) {
    if (err instanceof StorageError) return { ok: false, status: err.status, error: err.message };
    console.error('Storage call failed', who.fn, event?.op, err);
    return { ok: false, status: 500, error: 'Lyrcloud had a problem with that call. Try again.' };
  }
};
