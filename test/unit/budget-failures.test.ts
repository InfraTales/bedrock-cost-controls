import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BudgetStore, type HeldReservation } from '../../app/src/budget';

const mock = mockClient(DynamoDBDocumentClient);
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));
const store = new BudgetStore(doc, 'table', 1000, () => new Date('2026-10-16T09:00:00Z'));
const reservation: HeldReservation = { ok: true, day: '2026-10-16', id: 'op', amount: 700 };

beforeEach(() => mock.reset());
afterAll(() => { mock.restore(); doc.destroy(); });

test('lost reserve acknowledgment propagates instead of permitting a model call', async () => {
  mock.on(TransactWriteCommand).rejects(new Error('lost transaction acknowledgment'));
  await expect(store.reserve('u1', 700)).rejects.toThrow('budget transaction acknowledgement unavailable');
  expect(mock.commandCalls(TransactWriteCommand)).toHaveLength(1);
});

test('post-commit acknowledgment loss succeeds only if matching receipt exists', async () => {
  mock.on(TransactWriteCommand).rejects(new Error('lost acknowledgment'));
  mock.on(GetCommand, { Key: { pk: 'USER#u1', sk: 'OP#2026-10-16#op' }, ConsistentRead: true })
    .resolves({ Item: { state: 'SETTLED', amount: 700, actual: 120 } });
  mock.on(GetCommand, { Key: { pk: 'USER#u1', sk: 'DAY#2026-10-16' }, ConsistentRead: true })
    .resolves({ Item: { used: 120 } });
  await expect(store.settle('u1', reservation, 120)).resolves.toBe(120);
  expect(mock.commandCalls(TransactWriteCommand)).toHaveLength(1);
});

test.each([{ state: 'HELD', amount: 700 }, { state: 'SETTLED', amount: 700, actual: 1 }, undefined])(
  'ambiguous settlement with absent or incompatible receipt %j fails closed', async (Item) => {
    mock.on(TransactWriteCommand).rejects(new Error('timeout'));
    mock.on(GetCommand).resolves({ Item });
    await expect(store.settle('u1', reservation, 120)).rejects.toThrow('timeout');
  },
);

test('reserve and settle each use two-item transactions with conditional receipts', async () => {
  mock.on(TransactWriteCommand).resolves({});
  mock.on(GetCommand).resolves({ Item: { used: 120 } });
  const r = await store.reserve('u1', 700);
  if (!r.ok) throw new Error('expected reservation');
  await store.settle('u1', r, 120);
  const writes = mock.commandCalls(TransactWriteCommand).map((c) => c.args[0].input.TransactItems);
  expect(writes[0]).toHaveLength(2);
  expect(writes[0]?.[1]?.Put?.ConditionExpression).toBe('attribute_not_exists(pk)');
  expect(writes[1]).toHaveLength(2);
  expect(writes[1]?.[1]?.Update?.ConditionExpression).toBe('#state = :held AND amount = :amount');
});
