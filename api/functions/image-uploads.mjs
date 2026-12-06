// Presigned browser uploads for Lyrcloud Images: a one-time S3 POST form limited to one key, image types and
// 20 MB. deploy-functions.sh bundles this with @aws-sdk/s3-presigned-post (esbuild), which the Lambda runtime
// doesn't carry. image-lazy.mjs loads it only when an upload form is asked for.
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { S3Client } from '@aws-sdk/client-s3';

let client;
export async function presign({ key, maxBytes, expires }) {
  client ??= new S3Client({});
  const { url, fields } = await createPresignedPost(client, {
    Bucket: process.env.IMAGES_BUCKET, Key: key, Expires: expires,
    Conditions: [['content-length-range', 1, maxBytes], ['starts-with', '$Content-Type', 'image/']],
  });
  return { url, fields };
}
