import { BedrockRuntimeClient, ConverseCommand, type ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { BudgetStore } from '../../app/src/budget';
import { handleChat, type Deps } from '../../app/src/gateway';
import { defaultDeps } from '../../app/src/handler';
import { lambdaEnv, testConfig } from '../support/env';

const mockDdb = mockClient(DynamoDBDocumentClient);
const mockBedrock = mockClient(BedrockRuntimeClient);
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));
const bedrock = new BedrockRuntimeClient({ region: 'us-east-1', maxAttempts: 1 });
const request = { userId: 'u1', prompt: 'hello', task: 'chat' as const };

function deps(): Deps {
  const config = testConfig();
  return {
    config, bedrock, budget: new BudgetStore(doc, config.tableName, 500_000),
    systemPrompt: 'Be short.', log: jest.fn(), now: () => new Date(),
  };
}
beforeEach(() => { mockDdb.reset(); mockBedrock.reset(); });
afterAll(() => { mockDdb.restore(); mockBedrock.restore(); doc.destroy(); bedrock.destroy(); });

test('unconfirmed admission blocks inference, including smart-tier fallback', async () => {
  mockDdb.on(TransactWriteCommand).rejects(new Error('lost reservation receipt'));
  const r = await handleChat({ ...request, task: 'planning' }, deps());
  expect(r).toMatchObject({ status: 503, body: { error: 'budget_unavailable' } });
  expect(mockDdb.commandCalls(TransactWriteCommand)).toHaveLength(1);
  expect(mockBedrock.commandCalls(ConverseCommand)).toHaveLength(0);
});

test.each(['TimeoutError', 'ThrottlingException', 'ServiceUnavailableException', 'ValidationException'])(
  '%s retains reservation and never settles or retries', async (name) => {
    mockDdb.on(TransactWriteCommand).resolves({});
    mockBedrock.on(ConverseCommand).rejects(Object.assign(new Error('no answer'), { name }));
    const r = await handleChat(request, deps());
    expect(r.body).toMatchObject({ error: 'model_outcome_unknown' });
    expect(mockDdb.commandCalls(TransactWriteCommand)).toHaveLength(1);
    expect(mockBedrock.commandCalls(ConverseCommand)).toHaveLength(1);
  },
);

test('unknown usage is held rather than interpreted as zero charge', async () => {
  mockDdb.on(TransactWriteCommand).resolves({});
  mockBedrock.on(ConverseCommand).resolves({});
  const result = await handleChat(request, deps());
  expect(result).toMatchObject({ status: 502, body: { error: 'usage_unknown' } });
  expect(mockDdb.commandCalls(TransactWriteCommand)).toHaveLength(1);
});

test('failed settlement with no confirmed receipt is not advertised as admission failure', async () => {
  mockDdb.on(TransactWriteCommand).resolvesOnce({}).rejects(new Error('lost settlement ack'));
  mockDdb.on(GetCommand).resolves({ Item: { state: 'HELD' } });
  mockBedrock.on(ConverseCommand).resolves({ usage: { inputTokens: 4, outputTokens: 4, totalTokens: 8 } });
  const result = await handleChat(request, deps());
  expect(result).toMatchObject({ status: 503, body: { error: 'settlement_unknown' } });
  expect(mockBedrock.commandCalls(ConverseCommand)).toHaveLength(1);
});

test('production dependency factory selects one SDK attempt explicitly', async () => {
  const real = defaultDeps({ ...process.env, ...lambdaEnv });
  expect(await (real.bedrock as BedrockRuntimeClient).config.maxAttempts()).toBe(1);
  (real.bedrock as BedrockRuntimeClient).destroy();
});

test.each([
  { usage: { inputTokens: 4, outputTokens: 4, totalTokens: undefined } },
  { usage: { inputTokens: 4, outputTokens: 4, totalTokens: 2 } },
  { usage: { inputTokens: 4, outputTokens: 4, totalTokens: 12, cacheWriteInputTokens: 4 } },
  { usage: { inputTokens: 100001, outputTokens: 4, totalTokens: 100005 } },
  { usage: { inputTokens: 4, outputTokens: 1025, totalTokens: 1029 } },
  { usage: { inputTokens: 4, outputTokens: 4, totalTokens: 12, cacheWriteInputTokens: 4, cacheDetails: [{ ttl: '1h', inputTokens: 4 }] } },
  { usage: { inputTokens: 4, outputTokens: 4, totalTokens: 12, cacheWriteInputTokens: 4, cacheDetails: [{ ttl: '5m', inputTokens: 3 }] } },
  { usage: { inputTokens: 4, outputTokens: 4, totalTokens: 8 }, serviceTier: { type: 'priority' } },
  { usage: { inputTokens: 4, outputTokens: 4, totalTokens: 8 }, performanceConfig: { latency: 'optimized' } },
] satisfies Partial<ConverseCommandOutput>[])('ambiguous token or rate evidence is held: %j', async (response) => {
  mockDdb.on(TransactWriteCommand).resolves({});
  mockBedrock.on(ConverseCommand).resolves(response);
  expect(await handleChat(request, deps())).toMatchObject({ status: 502, body: { error: 'usage_unknown' } });
  expect(mockDdb.commandCalls(TransactWriteCommand)).toHaveLength(1);
});

test('receipt includes the fixed model/price identity and successful cache evidence settles', async () => {
  mockDdb.on(TransactWriteCommand).resolves({});
  mockDdb.on(GetCommand).resolves({ Item: { used: 3 } });
  mockBedrock.on(ConverseCommand).resolves({
    usage: { inputTokens: 4, outputTokens: 4, totalTokens: 12, cacheWriteInputTokens: 4,
      cacheDetails: [{ ttl: '5m', inputTokens: 4 }] },
  });
  expect(await handleChat(request, deps())).toMatchObject({ status: 200 });
  const receipt = mockDdb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems?.[1]?.Put?.Item;
  expect(receipt).toMatchObject({ state: 'HELD', basis: {
    sourceRegion: 'us-east-1', pricingVersion: '20261012084008',
    priceKey: 'claude-haiku-5-5-global', modelId: 'global.anthropic.claude-haiku-5-5',
    serviceTier: 'default', latency: 'standard', cacheWriteTtl: '5m',
  } });
  expect(receipt).not.toHaveProperty('expiresAt');
});

test('modeled cost over reservation raises an event and settles rather than hiding overage', async () => {
  mockDdb.on(TransactWriteCommand).resolves({});
  mockDdb.on(GetCommand).resolves({ Item: { used: 800 } });
  mockBedrock.on(ConverseCommand).resolves({ usage: { inputTokens: 5000, outputTokens: 600, totalTokens: 5600 } });
  const d = deps();
  expect(await handleChat(request, d)).toMatchObject({ status: 200, body: { costMicroUsd: 800 } });
  expect(d.log).toHaveBeenCalledWith(expect.objectContaining({ ReservationEstimateExceeded: 1, costMicroUsd: 800 }));
});

test('invalid config fails dependency construction with no calls', () => {
  expect(() => defaultDeps({ ...lambdaEnv, FAST_MODEL_ID: 'global.anthropic.claude-sonnet-5-5' })).toThrow('approved snapshot');
  expect(mockDdb.commandCalls(TransactWriteCommand)).toHaveLength(0);
  expect(mockBedrock.commandCalls(ConverseCommand)).toHaveLength(0);
});
