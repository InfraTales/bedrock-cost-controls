import type { ModelConfig } from './config';

/**
 * A conservative heuristic for tokens in a string: one token per UTF-8 byte.
 * It deliberately estimates high for typical text, but does not prove a maximum
 * provider-side token count (e.g. formatting overhead).
 */
export function tokensHigh(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/**
 * A rough count for English text: about 4 characters per token. Used only to
 * decide whether a prompt prefix is long enough to be worth a cache point.
 */
export function tokensRough(text: string): number {
  return Math.floor(text.length / 4);
}

/** Should the system prompt get a cache point for this model? */
export function shouldCache(model: ModelConfig, systemPrompt: string): boolean {
  return tokensRough(systemPrompt) >= model.minCacheTokens;
}

/**
 * Estimated one-attempt modeled cost in micro-dollars. Output is capped by
 * maxTokens. Input uses the overestimate, priced as a cache write when the
 * system prompt is cached, because a cache write costs more than plain input.
 */
export function reservationMicroUsd(
  model: ModelConfig,
  systemPrompt: string,
  prompt: string,
  cacheSystem: boolean,
): number {
  const { price } = model;
  const systemRate = cacheSystem ? Math.max(price.cacheWrite, price.input) : price.input;
  const raw =
    tokensHigh(systemPrompt) * systemRate + tokensHigh(prompt) * price.input + model.maxTokens * price.output;
  return Math.ceil(Number(raw.toFixed(6)));
}
