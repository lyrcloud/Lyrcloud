// Writes Lyrcloud Challenge site settings to the challenge CDN's CloudFront KeyValueStore, where the edge
// function (challenge-edge.js) reads them. deploy-functions.sh bundles this with the KeyValueStore client and
// the SigV4a signer it needs (the Lambda runtime has neither); challenge-lazy.mjs loads it on first use.
import { SignatureV4a } from '@aws-sdk/signature-v4a';
import { signatureV4aContainer } from '@smithy/signature-v4';
import { CloudFrontKeyValueStoreClient, DeleteKeyCommand, DescribeKeyValueStoreCommand, GetKeyCommand, PutKeyCommand } from '@aws-sdk/client-cloudfront-keyvaluestore';

// The KeyValueStore API is signed with SigV4a. Register the JS signer where the client looks for it (the bundle
// aliases every @smithy/signature-v4 to one copy, so this is the same container the client reads).
signatureV4aContainer.SignatureV4a = SignatureV4a;

let client;
const kvs = () => (client ??= new CloudFrontKeyValueStoreClient({ region: 'us-east-1' }));

// Each write needs the store's current ETag; another write in between means try again.
async function write(arn, command) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { ETag } = await kvs().send(new DescribeKeyValueStoreCommand({ KvsARN: arn }));
    try {
      return await kvs().send(command(ETag));
    } catch (err) {
      if (!['ConflictException', 'ValidationException', 'PreconditionFailed'].includes(err.name) || attempt === 4) throw err;
      if (err.name === 'ValidationException' && !/etag|match/i.test(err.message)) throw err;
    }
  }
}

export async function putKey(arn, key, value) {
  return write(arn, (IfMatch) => new PutKeyCommand({ KvsARN: arn, Key: key, Value: value, IfMatch }));
}
export async function deleteKey(arn, key) {
  try {
    return await write(arn, (IfMatch) => new DeleteKeyCommand({ KvsARN: arn, Key: key, IfMatch }));
  } catch (err) {
    if (err.name !== 'ResourceNotFoundException') throw err;
  }
}
export async function getKey(arn, key) {
  try {
    return (await kvs().send(new GetKeyCommand({ KvsARN: arn, Key: key }))).Value;
  } catch (err) {
    if (err.name === 'ResourceNotFoundException') return null;
    throw err;
  }
}
