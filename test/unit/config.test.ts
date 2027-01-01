import { loadConfig, requireEnv } from '../../app/src/config';
import { PRICES } from '../../app/src/pricing';
import { lambdaEnv } from '../support/env';

test('loads the environment the stack sets', () => {
  const config = loadConfig(lambdaEnv);
  expect(config.dailyBudgetMicroUsd).toBe(500_000);
  expect(config.models.fast).toEqual({
    modelId: 'global.anthropic.claude-haiku-5-5',
    price: PRICES['claude-haiku-5-5-global'],
    priceKey: 'claude-haiku-5-5-global',
    maxTokens: 1024,
    minCacheTokens: 512,
    thinking: 'off',
  });
  expect(config.models.smart.thinking).toBe('low');
});

test('missing or blank variables fail at start-up, not mid-request', () => {
  expect(() => requireEnv('NOPE', {})).toThrow('Missing required environment variable NOPE');
  expect(() => loadConfig({ ...lambdaEnv, TABLE_NAME: ' ' })).toThrow('TABLE_NAME');
});

test('bad numbers, unknown prices and unknown thinking modes are rejected', () => {
  expect(() => loadConfig({ ...lambdaEnv, DAILY_BUDGET_MICRO_USD: '0.5' })).toThrow('positive integer');
  expect(() => loadConfig({ ...lambdaEnv, FAST_MAX_TOKENS: '-1' })).toThrow('positive integer');
  expect(() => loadConfig({ ...lambdaEnv, SMART_PRICE_KEY: 'claude-opus' })).toThrow('no entry in PRICES');
  expect(() => loadConfig({ ...lambdaEnv, FAST_THINKING: 'high' })).toThrow('"off" or "low"');
});

test.each([
  { FAST_MODEL_ID: 'global.anthropic.claude-sonnet-5-5' },
  { SMART_PRICE_KEY: 'claude-haiku-5-5-global' },
  { FAST_PRICE_KEY: 'claude-haiku-5-5-geo' },
  { FAST_MODEL_ID: 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/example' },
  { FAST_MODEL_ID: 'us.anthropic.claude-haiku-5-5' },
  { AWS_REGION: 'us-west-2' },
  { AWS_DEFAULT_REGION: 'eu-west-1' },
  { PRICING_VERSION: 'unknown' },
  { SMART_THINKING: 'off' },
  { FAST_MAX_TOKENS: '2048' },
  { SMART_MIN_CACHE_TOKENS: '1024' },
])('unapproved pricing/configuration fails before admission: %j', (override) => {
  expect(() => loadConfig({ ...lambdaEnv, ...override })).toThrow();
});
