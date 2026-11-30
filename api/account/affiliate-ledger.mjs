// Records affiliate commissions when a referred customer pays, and takes them back on a refund. Used by
// the domains API (Lyrcloud domains and plans) and, as a copy, by Lyrsoft's work API (Lyrsoft plans).
// Both calls are idempotent per order and never throw: a ledger problem must not break a payment.
//
// Table lyr-affiliates (pk, sk), made by the account API stack:
//   REF#<customerId>   REF          { affiliateId, code, at }               who referred this customer
//   AFF#<affiliateId>  PROFILE      { userId, code, status, partner, payoutMethod, … }
//   AFF#<affiliateId>  C#<source>#<orderId>   a commission (status pending|paid|reversed, payoutId?)
//   AFF#<affiliateId>  P#<payoutId>           a payout request
//   #settings          SETTINGS     program settings (affiliate-rules.mjs effectiveSettings)
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { commissionFor, effectiveSettings, SOURCES } from './affiliate-rules.mjs';

const get = async (ddb, table, pk, sk) => (await ddb.send(new GetCommand({ TableName: table, Key: { pk, sk } }))).Item;
const isConditionFailure = (err) => err?.name === 'ConditionalCheckFailedException';

// A paid order. Returns the commission written, or null.
export async function recordSale(ddb, table, { source, orderId, customerId, saleCents, costCents, paidAt, description = '' }) {
  if (!table || !ddb || !SOURCES[source] || !orderId || !customerId) return null;
  try {
    const referral = await get(ddb, table, `REF#${customerId}`, 'REF');
    if (!referral) return null;
    const [stored, affiliate] = await Promise.all([get(ddb, table, '#settings', 'SETTINGS'), get(ddb, table, `AFF#${referral.affiliateId}`, 'PROFILE')]);
    const settings = effectiveSettings(stored);
    const at = paidAt || new Date().toISOString();
    const result = commissionFor({ sale: { source, saleCents, costCents, paidAt: at }, referral, affiliate, settings });
    if (!result) return null;
    const item = {
      pk: `AFF#${referral.affiliateId}`, sk: `C#${source}#${orderId}`, kind: 'commission',
      affiliateId: referral.affiliateId, source, orderId: String(orderId), customerId, description: String(description).slice(0, 140),
      ...result, status: 'pending', createdAt: at,
    };
    await ddb.send(new PutCommand({ TableName: table, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }));
    return item;
  } catch (err) {
    if (!isConditionFailure(err)) console.error('affiliate recordSale failed', source, orderId, err.message);
    return null;
  }
}

// A refunded order. A commission still pending is reversed; one already paid out leaves a negative
// adjustment that comes off the affiliate's next payout.
export async function reverseSale(ddb, table, { source, orderId, customerId, reason = 'Refunded' }) {
  if (!table || !ddb || !SOURCES[source] || !orderId || !customerId) return null;
  try {
    const referral = await get(ddb, table, `REF#${customerId}`, 'REF');
    if (!referral) return null;
    const pk = `AFF#${referral.affiliateId}`;
    const sk = `C#${source}#${orderId}`;
    const commission = await get(ddb, table, pk, sk);
    if (!commission || commission.status === 'reversed') return null;
    const at = new Date().toISOString();
    if (commission.status === 'paid') {
      await ddb.send(new PutCommand({
        TableName: table,
        Item: {
          pk, sk: `${sk}#reversal`, kind: 'commission', affiliateId: referral.affiliateId, source, orderId: String(orderId), customerId,
          description: `Refund of ${commission.description || 'an order'}`.slice(0, 140), saleCents: 0, baseCents: 0, rate: commission.rate,
          commissionCents: -commission.commissionCents, status: 'pending', availableAt: at, createdAt: at, reason,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }));
      return 'adjusted';
    }
    await ddb.send(new UpdateCommand({
      TableName: table, Key: { pk, sk },
      UpdateExpression: 'SET #s = :r, reversedAt = :at, reason = :why',
      ConditionExpression: '#s = :p',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':r': 'reversed', ':p': 'pending', ':at': at, ':why': reason },
    }));
    // Already in a payout request: that payout shrinks by the same amount.
    if (commission.payoutId) {
      await ddb.send(new UpdateCommand({
        TableName: table, Key: { pk, sk: `P#${commission.payoutId}` },
        UpdateExpression: 'ADD amountCents :less',
        ConditionExpression: '#s = :requested',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':less': -commission.commissionCents, ':requested': 'requested' },
      })).catch((err) => { if (!isConditionFailure(err)) throw err; });
    }
    return 'reversed';
  } catch (err) {
    if (!isConditionFailure(err)) console.error('affiliate reverseSale failed', source, orderId, err.message);
    return null;
  }
}
