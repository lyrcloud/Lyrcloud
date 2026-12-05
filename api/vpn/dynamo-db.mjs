// The VPN API's storage on DynamoDB: the lyrcloud-cloud table (pk/sk, shared with the cloud API, which
// also keeps credit#<userId>) and the users table for profiles. memory-db.mjs is the same interface for tests.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

export function dynamoDb(env, ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))) {
  const TableName = env.TABLE_NAME;
  const fields = (obj, prefix) => {
    const names = {};
    const values = {};
    const parts = Object.entries(obj).map(([k, v], i) => {
      names[`#${prefix}${i}`] = k;
      values[`:${prefix}${i}`] = v;
      return [`#${prefix}${i}`, `:${prefix}${i}`];
    });
    return { names, values, parts };
  };
  const pages = async (input, Command) => {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(new Command({ ...input, ExclusiveStartKey }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  };
  return {
    user: async (userId) => (await ddb.send(new GetCommand({ TableName: env.USERS_TABLE_NAME, Key: { userId } }))).Item || null,
    get: async (pk, sk) => (await ddb.send(new GetCommand({ TableName, Key: { pk, sk } }))).Item || null,
    // Returns false when ifAbsent is set and the item already exists.
    put: async (item, { ifAbsent = false } = {}) => {
      try {
        await ddb.send(new PutCommand({ TableName, Item: item, ...(ifAbsent ? { ConditionExpression: 'attribute_not_exists(pk)' } : {}) }));
        return true;
      } catch (err) {
        if (ifAbsent && err.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },
    del: (pk, sk) => ddb.send(new DeleteCommand({ TableName, Key: { pk, sk } })),
    // ADD numbers (creating the item); returns the whole item after.
    add: async (pk, sk, numbers) => {
      const f = fields(numbers, 'a');
      const { Attributes } = await ddb.send(new UpdateCommand({ TableName, Key: { pk, sk }, UpdateExpression: `ADD ${f.parts.map(([n, v]) => `${n} ${v}`).join(', ')}`, ExpressionAttributeNames: f.names, ExpressionAttributeValues: f.values, ReturnValues: 'ALL_NEW' }));
      return Attributes;
    },
    set: async (pk, sk, values) => {
      const f = fields(values, 's');
      await ddb.send(new UpdateCommand({ TableName, Key: { pk, sk }, UpdateExpression: `SET ${f.parts.map(([n, v]) => `${n} = ${v}`).join(', ')}`, ExpressionAttributeNames: f.names, ExpressionAttributeValues: f.values }));
    },
    query: (pk) => pages({ TableName, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk } }, QueryCommand),
    scanRows: (row) => pages({ TableName, FilterExpression: '#r = :r', ExpressionAttributeNames: { '#r': 'row' }, ExpressionAttributeValues: { ':r': row } }, ScanCommand),
    credit: async (userId) => Number((await ddb.send(new GetCommand({ TableName, Key: { pk: `credit#${userId}`, sk: 'credit' } }))).Item?.cents || 0),
    // Takes cents from prepaid credit only if there's enough; returns the new balance, or null.
    spendCredit: async (userId, cents) => {
      try {
        const { Attributes } = await ddb.send(new UpdateCommand({
          TableName, Key: { pk: `credit#${userId}`, sk: 'credit' }, UpdateExpression: 'ADD cents :neg SET updatedAt = :t', ConditionExpression: 'cents >= :c',
          ExpressionAttributeValues: { ':neg': -cents, ':c': cents, ':t': new Date().toISOString() }, ReturnValues: 'ALL_NEW',
        }));
        return Number(Attributes.cents);
      } catch (err) {
        if (err.name === 'ConditionalCheckFailedException') return null;
        throw err;
      }
    },
  };
}
