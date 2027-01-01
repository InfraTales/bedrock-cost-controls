import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

/** Durable accounting provenance retained without automatic expiry. No prompts. */
export interface PriceBasis {
  sourceRegion: string;
  pricingVersion: string;
  priceKey: string;
  modelId: string;
  serviceTier: 'default';
  latency: 'standard';
  cacheWriteTtl: '5m';
}

export interface HeldReservation {
  ok: true;
  day: string;
  amount: number;
  id: string;
}
export type Reservation = HeldReservation | { ok: false; reason: 'over_budget' };

export class AdmissionUnknown extends Error {
  constructor(readonly reservation: HeldReservation, cause: unknown) {
    super('budget transaction acknowledgement unavailable', { cause });
  }
}

export function dayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}


function cancellations(err: unknown) {
  return err instanceof TransactionCanceledException ? err.CancellationReasons : undefined;
}

/**
 * A daily counter contains settled modeled costs plus outstanding reservations.
 * Each increment and operation receipt are written atomically. The receipt's
 * state fences the subsequent settlement, including after an ambiguous response.
 */
export class BudgetStore {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly limitMicroUsd: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private key(userId: string, day: string) {
    return { pk: `USER#${userId}`, sk: `DAY#${day}` };
  }

  private operationKey(userId: string, reservation: HeldReservation) {
    return { pk: `USER#${userId}`, sk: `OP#${reservation.day}#${reservation.id}` };
  }

  /** Retry only an explicit transaction conflict, never an unclassified error. */
  private async transact(command: TransactWriteCommand): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.doc.send(command);
        return;
      } catch (err) {
        if (attempt >= 8 || !cancellations(err)?.some((reason) => reason.Code === 'TransactionConflict')) throw err;
        await sleep(Math.random() * Math.min(200, 2 ** attempt * 5));
      }
    }
  }

  async reserve(userId: string, amount: number, basis?: PriceBasis): Promise<Reservation> {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new Error(`reservation must be a positive integer, got ${amount}`);
    }
    const ceiling = this.limitMicroUsd - amount;
    if (ceiling < 0) return { ok: false, reason: 'over_budget' };
    const now = this.now();
    const day = dayKey(now);
    const r: HeldReservation = { ok: true, day, amount, id: randomUUID() };

    try {
      await this.transact(new TransactWriteCommand({
        ClientRequestToken: r.id,
        TransactItems: [
          { Update: {
            TableName: this.tableName,
            Key: this.key(userId, day),
            UpdateExpression: 'ADD used :amount REMOVE expiresAt',
            ConditionExpression: 'attribute_not_exists(used) OR used <= :ceiling',
            ExpressionAttributeValues: { ':amount': amount, ':ceiling': ceiling },
          } },
          { Put: {
            TableName: this.tableName,
            Item: { ...this.operationKey(userId, r), amount, day, state: 'HELD', createdAt: now.toISOString(), ...(basis ? { basis } : {}) },
            ConditionExpression: 'attribute_not_exists(pk)',
          } },
        ],
      }));
      return r;
    } catch (err) {
      // Only a definitive budget condition failure permits trying a cheaper tier.
      // On ambiguous acknowledgement, the transaction may have committed; do not call Bedrock.
      const reasons = cancellations(err);
      if (reasons?.[0]?.Code === 'ConditionalCheckFailed'
          && reasons[1]?.Code === 'None') {
        return { ok: false, reason: 'over_budget' };
      }
      throw new AdmissionUnknown(r, err);
    }
  }

  /**
   * Replace exactly one reservation with its validated modeled cost. The operation
   * receipt and counter transition together; a replay with the same cost is harmless.
   * A different amount, missing receipt or missing/undersized counter is not refunded.
   */
  async settle(userId: string, reservation: HeldReservation, actual: number): Promise<number> {
    if (!Number.isSafeInteger(actual) || actual < 0) throw new Error('actual cost must be a non-negative safe integer');
    const delta = actual - reservation.amount;
    try {
      await this.transact(new TransactWriteCommand({
        ClientRequestToken: randomUUID(),
        TransactItems: [
          { Update: {
            TableName: this.tableName,
            Key: this.key(userId, reservation.day),
            UpdateExpression: 'ADD used :delta REMOVE expiresAt',
            ConditionExpression: 'attribute_exists(used) AND used >= :amount',
            ExpressionAttributeValues: { ':delta': delta, ':amount': reservation.amount },
          } },
          { Update: {
            TableName: this.tableName,
            Key: this.operationKey(userId, reservation),
            UpdateExpression: 'SET #state = :settled, actual = :actual REMOVE expiresAt',
            ConditionExpression: '#state = :held AND amount = :amount',
            ExpressionAttributeNames: { '#state': 'state' },
            ExpressionAttributeValues: { ':settled': 'SETTLED', ':held': 'HELD', ':actual': actual, ':amount': reservation.amount },
          } },
        ],
      }));
    } catch (err) {
      // A successful commit can lose its acknowledgement. Only accept an identical
      // durable receipt read consistently; other failures must remain fail-closed.
      const { Item } = await this.doc.send(new GetCommand({
        TableName: this.tableName, Key: this.operationKey(userId, reservation), ConsistentRead: true,
      }));
      if (Item?.state !== 'SETTLED' || Item.amount !== reservation.amount || Item.actual !== actual) throw err;
    }
    const { Item } = await this.doc.send(new GetCommand({
      TableName: this.tableName, Key: this.key(userId, reservation.day), ConsistentRead: true,
    }));
    if (!Number.isSafeInteger(Item?.used) || Item!.used < 0) throw new Error('budget counter missing or invalid');
    return Number(Item!.used);
  }

  /** Micro-dollars used today, including unresolved reservations. */
  async usedToday(userId: string): Promise<number> {
    const out = await this.doc.send(new GetCommand({
      TableName: this.tableName, Key: this.key(userId, dayKey(this.now())), ConsistentRead: true,
    }));
    return Number(out.Item?.used ?? 0);
  }

  get limit(): number {
    return this.limitMicroUsd;
  }
}
