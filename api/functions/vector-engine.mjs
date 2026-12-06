// The AWS side of Lyrcloud Vector search: S3 Vectors calls on Lyrcloud's vector bucket. deploy-functions.sh
// bundles this file with the S3 Vectors client (esbuild), since the Lambda runtime may not carry it yet.
// Everything is on the `engine` object so tests can replace it.
import {
  CreateIndexCommand, DeleteIndexCommand, DeleteVectorsCommand, GetVectorsCommand, PutVectorsCommand, QueryVectorsCommand, S3VectorsClient,
} from '@aws-sdk/client-s3vectors';

let client;
const s3v = () => (client ??= new S3VectorsClient({}));
const bucket = () => process.env.VECTOR_BUCKET;

async function createIndex(indexName, { dimensions, metric }, nonFilterable = []) {
  try {
    await s3v().send(new CreateIndexCommand({
      vectorBucketName: bucket(), indexName, dataType: 'float32', dimension: dimensions, distanceMetric: metric,
      ...(nonFilterable.length ? { metadataConfiguration: { nonFilterableMetadataKeys: nonFilterable } } : {}),
    }));
  } catch (err) {
    if (err.name !== 'ConflictException') throw err;
  }
}

async function deleteIndex(indexName) {
  try {
    await s3v().send(new DeleteIndexCommand({ vectorBucketName: bucket(), indexName }));
  } catch (err) {
    if (err.name !== 'NotFoundException') throw err;
  }
}

async function put(indexName, vectors) {
  await s3v().send(new PutVectorsCommand({
    vectorBucketName: bucket(), indexName,
    vectors: vectors.map((v) => ({ key: v.id, data: { float32: v.values }, metadata: v.metadata })),
  }));
}

async function query(indexName, values, { topK, filter, returnMetadata }) {
  const out = await s3v().send(new QueryVectorsCommand({
    vectorBucketName: bucket(), indexName, topK, queryVector: { float32: values },
    ...(filter ? { filter } : {}), returnMetadata, returnDistance: true,
  }));
  return (out.vectors || []).map((v) => ({ id: v.key, distance: v.distance, metadata: v.metadata ?? null }));
}

async function get(indexName, ids, returnValues = false) {
  const out = await s3v().send(new GetVectorsCommand({ vectorBucketName: bucket(), indexName, keys: ids, returnData: returnValues, returnMetadata: true }));
  return (out.vectors || []).map((v) => ({ id: v.key, metadata: v.metadata ?? null, ...(returnValues ? { values: v.data?.float32 || [] } : {}) }));
}

async function remove(indexName, ids) {
  await s3v().send(new DeleteVectorsCommand({ vectorBucketName: bucket(), indexName, keys: ids }));
}

export const engine = { createIndex, deleteIndex, put, query, get, remove };
