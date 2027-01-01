import { isPriceKey, PRICES, PRICING_SOURCE_REGION, PRICING_VERSION, type ModelPrice, type PriceKey } from './pricing';

export type Tier = 'fast' | 'smart';

export interface ModelConfig {
  /** Model ID, inference profile ID or application inference profile ARN. */
  modelId: string;
  price: ModelPrice;
  priceKey: PriceKey;
  /** Requested ceiling on output tokens per call; not a provider invoice ceiling. */
  maxTokens: number;
  /** Smallest prompt prefix the model will cache. Below it, a cache point does nothing. */
  minCacheTokens: number;
  /**
   * Claude Haiku 5.5 and Sonnet 5.5 think by default, and thinking bills as output
   * tokens. "off" turns it off; "low" keeps adaptive thinking at low effort.
   * Either way, maxTokens caps thinking plus answer together.
   */
  thinking: Thinking;
}

export type Thinking = 'off' | 'low';

/** Single reviewed mapping consumed by both CDK and runtime. Only named global
 * inference profiles from the source Region have a supported executable snapshot.
 * Geo/application-profile rates remain a historical cost-model comparison only.
 */
export const APPROVED_TIERS = {
  fast: { model: 'anthropic.claude-haiku-5-5', priceKey: 'claude-haiku-5-5-global', maxTokens: 1024, minCacheTokens: 512, thinking: 'off' },
  smart: { model: 'anthropic.claude-sonnet-5-5', priceKey: 'claude-sonnet-5-5-global', maxTokens: 2048, minCacheTokens: 512, thinking: 'low' },
} as const satisfies Record<Tier, { model: string; priceKey: PriceKey; maxTokens: number; minCacheTokens: number; thinking: Thinking }>;


export interface GatewayConfig {
  tableName: string;
  sourceRegion: typeof PRICING_SOURCE_REGION;
  pricingVersion: typeof PRICING_VERSION;
  dailyBudgetMicroUsd: number;
  models: Record<Tier, ModelConfig>;
}

/** Longest prompt we accept. It bounds the input side of every reservation. */
export const MAX_PROMPT_CHARS = 8_000;

export function requireEnv(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function positiveInt(name: string, env: NodeJS.ProcessEnv): number {
  const raw = requireEnv(name, env);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

function thinking(name: string, env: NodeJS.ProcessEnv): Thinking {
  const raw = requireEnv(name, env);
  if (raw !== 'off' && raw !== 'low') throw new Error(`${name} must be "off" or "low", got "${raw}"`);
  return raw;
}

function model(tier: Tier, env: NodeJS.ProcessEnv): ModelConfig {
  const prefix = tier.toUpperCase();
  const approved = APPROVED_TIERS[tier];
  const priceKey = requireEnv(`${prefix}_PRICE_KEY`, env);
  if (!isPriceKey(priceKey)) throw new Error(`${prefix}_PRICE_KEY "${priceKey}" has no entry in PRICES`);
  const modelId = requireEnv(`${prefix}_MODEL_ID`, env);
  const maxTokens = positiveInt(`${prefix}_MAX_TOKENS`, env);
  const minCacheTokens = positiveInt(`${prefix}_MIN_CACHE_TOKENS`, env);
  const thinkingMode = thinking(`${prefix}_THINKING`, env);
  if (modelId !== `global.${approved.model}` || priceKey !== approved.priceKey
    || maxTokens !== approved.maxTokens || minCacheTokens !== approved.minCacheTokens
    || thinkingMode !== approved.thinking) {
    throw new Error(`${prefix} model ID/price key/token limits/thinking do not match the approved snapshot mapping`);
  }
  return { modelId, price: PRICES[approved.priceKey], priceKey: approved.priceKey, maxTokens, minCacheTokens, thinking: thinkingMode };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  if (requireEnv('AWS_REGION', env) !== PRICING_SOURCE_REGION
    || (env.AWS_DEFAULT_REGION !== undefined && env.AWS_DEFAULT_REGION !== PRICING_SOURCE_REGION)) {
    throw new Error(`Source Region must be ${PRICING_SOURCE_REGION} for this pricing snapshot`);
  }
  if (requireEnv('PRICING_VERSION', env) !== PRICING_VERSION) {
    throw new Error('Pricing version does not match the approved offer-file snapshot');
  }
  return {
    tableName: requireEnv('TABLE_NAME', env),
    sourceRegion: PRICING_SOURCE_REGION,
    pricingVersion: PRICING_VERSION,
    dailyBudgetMicroUsd: positiveInt('DAILY_BUDGET_MICRO_USD', env),
    models: { fast: model('fast', env), smart: model('smart', env) },
  };
}
