import {
  ConverseCommand,
  type BedrockRuntimeClient,
  type ConverseCommandInput,
  type SystemContentBlock,
  type TokenUsage,
} from '@aws-sdk/client-bedrock-runtime';
import { AdmissionUnknown, type BudgetStore, type Reservation } from './budget';
import { MAX_PROMPT_CHARS, type GatewayConfig, type ModelConfig, type Tier } from './config';
import { reservationMicroUsd, shouldCache } from './estimate';
import { accountingRecord, callRecord, rejectedRecord } from './metrics';
import { costMicroUsd, type Usage } from './pricing';
import { chooseTier, TASKS, type Task } from './router';

export interface ChatRequest {
  userId: string;
  prompt: string;
  task: Task;
  tier?: Tier;
}

export interface Deps {
  config: GatewayConfig;
  bedrock: Pick<BedrockRuntimeClient, 'send'>;
  budget: BudgetStore;
  systemPrompt: string;
  log: (record: Record<string, unknown>) => void;
  now: () => Date;
}

export type ChatResult =
  | {
      status: 200;
      body: {
        text: string;
        tier: Tier;
        downgraded: boolean;
        truncated: boolean;
        usage: Usage;
        costMicroUsd: number;
        remainingMicroUsd: number;
      };
    }
  | { status: 400 | 429 | 502 | 503; body: { error: string; message: string } };

const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;

export class BadRequest extends Error {}

/** Checks the request shape. Throws BadRequest with a message safe to return. */
export function parseRequest(body: unknown): ChatRequest {
  if (typeof body !== 'object' || body === null) throw new BadRequest('body must be a JSON object');
  const b = body as Record<string, unknown>;
  if (typeof b.userId !== 'string' || !USER_ID.test(b.userId)) {
    throw new BadRequest('userId must be 1-64 letters, digits, "-" or "_"');
  }
  if (typeof b.prompt !== 'string' || b.prompt.trim() === '') throw new BadRequest('prompt is required');
  if (b.prompt.length > MAX_PROMPT_CHARS) throw new BadRequest(`prompt must be ${MAX_PROMPT_CHARS} characters or fewer`);
  const task = b.task ?? 'chat';
  if (typeof task !== 'string' || !(TASKS as readonly string[]).includes(task)) {
    throw new BadRequest(`task must be one of ${TASKS.join(', ')}`);
  }
  if (b.tier !== undefined && b.tier !== 'fast' && b.tier !== 'smart') {
    throw new BadRequest('tier must be "fast" or "smart"');
  }
  return { userId: b.userId, prompt: b.prompt, task: task as Task, tier: b.tier };
}

/** Builds the Converse request: capped output, and a cache point after the system prompt. */
export function buildConverseInput(model: ModelConfig, systemPrompt: string, prompt: string): ConverseCommandInput {
  const system: SystemContentBlock[] = [{ text: systemPrompt }];
  if (shouldCache(model, systemPrompt)) system.push({ cachePoint: { type: 'default', ttl: '5m' } });
  return {
    modelId: model.modelId,
    system,
    messages: [{ role: 'user', content: [{ text: prompt }] }],
    inferenceConfig: { maxTokens: model.maxTokens },
    serviceTier: { type: 'default' },
    performanceConfig: { latency: 'standard' },
    // Model-specific fields go here. Without them, both models think by default.
    additionalModelRequestFields:
      model.thinking === 'off'
        ? { thinking: { type: 'disabled' } }
        : { thinking: { type: 'adaptive' }, output_config: { effort: 'low' } },
  };
}

function toUsage(raw: TokenUsage | undefined): Usage | undefined {
  // Missing mandatory counters or invalid supplied counts are not zero-cost evidence.
  if (!raw || raw.inputTokens === undefined || raw.outputTokens === undefined || raw.totalTokens === undefined) return undefined;
  const read = raw.cacheReadInputTokens ?? 0;
  const write = raw.cacheWriteInputTokens ?? 0;
  const values = [raw.inputTokens, raw.outputTokens, raw.totalTokens, read, write];
  if (values.some((n) => !Number.isSafeInteger(n) || n < 0)) return undefined;
  // Reject impossible totals. Do not use totalTokens as a billing counter: the
  // separate cache fields establish the modeled prices. The two permitted sums
  // accommodate whether totalTokens includes the cache counts in the model response.
  const nonCacheTotal = raw.inputTokens + raw.outputTokens;
  const fullTotal = nonCacheTotal + read + write;
  if (!Number.isSafeInteger(fullTotal) || (raw.totalTokens !== nonCacheTotal && raw.totalTokens !== fullTotal)) return undefined;
  if (write > 0 && !raw.cacheDetails?.length) return undefined;
  if (raw.cacheDetails !== undefined) {
    // The snapshot only covers five-minute writes. Refuse unknown TTLs or
    // inconsistent counts rather than calculating with an unsupported rate.
    if (raw.cacheDetails.some((d) => d.ttl !== '5m' || d.inputTokens === undefined
      || !Number.isSafeInteger(d.inputTokens) || d.inputTokens < 0)) return undefined;
    if (raw.cacheDetails.reduce((sum, d) => sum + (d.inputTokens ?? 0), 0) !== write) return undefined;
  }
  return {
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    cacheReadInputTokens: read,
    cacheWriteInputTokens: write,
  };
}

function isThrottle(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return name === 'ThrottlingException' || name === 'ServiceUnavailableException' || name === 'ModelNotReadyException';
}

export async function handleChat(req: ChatRequest, deps: Deps): Promise<ChatResult> {
  const { config, budget, systemPrompt } = deps;
  const wanted = chooseTier(req.task, req.tier);

  // Try the tier we want. If the user can't afford it, a smart request falls back to
  // the fast model before we say no: a cheaper answer beats no answer.
  const order: Tier[] = wanted === 'smart' ? ['smart', 'fast'] : ['fast'];
  let tier: Tier | undefined;
  let reservation: Extract<Reservation, { ok: true }> | undefined;
  for (const candidate of order) {
    const model = config.models[candidate];
    const amount = reservationMicroUsd(model, systemPrompt, req.prompt, shouldCache(model, systemPrompt));
    let r: Reservation;
    try {
      r = await budget.reserve(req.userId, amount, {
        sourceRegion: config.sourceRegion, pricingVersion: config.pricingVersion, modelId: model.modelId,
        priceKey: model.priceKey, serviceTier: 'default', latency: 'standard', cacheWriteTtl: '5m',
      });
    } catch (err) {
      deps.log({ ...accountingRecord('AccountingUnresolved', deps.now()), level: 'warn', msg: 'budget admission unresolved; no model call', userId: req.userId, tier: candidate,
        reservationId: err instanceof AdmissionUnknown ? err.reservation.id : undefined,
        day: err instanceof AdmissionUnknown ? err.reservation.day : undefined });
      return { status: 503, body: { error: 'budget_unavailable', message: 'Budget admission could not be confirmed.' } };
    }
    if (r.ok) {
      tier = candidate;
      reservation = r;
      break;
    }
  }
  if (!tier || !reservation) {
    deps.log(rejectedRecord({ userId: req.userId, tier: wanted, now: deps.now() }));
    return { status: 429, body: { error: 'budget_exceeded', message: 'Daily budget used up. It resets at 00:00 UTC.' } };
  }

  const model = config.models[tier];
  let out;
  try {
    out = await deps.bedrock.send(new ConverseCommand(buildConverseInput(model, systemPrompt, req.prompt)));
  } catch (err) {
    // No response is not proof of no inference charge. Retain the receipt and hold.
    // Even service rejection errors are conservatively held in this demo: no billing
    // evidence is returned here. Do not retry Converse automatically.
    deps.log({ ...accountingRecord('AccountingUnresolved', deps.now()), level: 'warn', msg: 'converse outcome unresolved; reservation held',
      name: (err as { name?: string } | null)?.name ?? 'unknown', userId: req.userId, tier,
      reservationId: reservation.id, day: reservation.day,
      requestId: (err as { $metadata?: { requestId?: string } } | null)?.$metadata?.requestId });
    return {
      status: isThrottle(err) ? 503 : 502,
      body: { error: 'model_outcome_unknown', message: 'Model outcome unresolved. Budget remains reserved; do not automatically retry.' },
    };
  }

  const usage = toUsage(out.usage);
  // The dated model does not price long-context input or unexpected output
  // beyond the configured estimate. Retain the hold instead of undercounting.
  if (!usage || usage.inputTokens + usage.cacheReadInputTokens + usage.cacheWriteInputTokens > 100_000
      || usage.outputTokens > model.maxTokens || (out.serviceTier && out.serviceTier.type !== 'default')
      || (out.performanceConfig && out.performanceConfig.latency !== 'standard')) {
    deps.log({ ...accountingRecord('AccountingUnresolved', deps.now()), level: 'warn', msg: 'model usage or rate metadata unsupported; reservation held',
      userId: req.userId, tier, reservationId: reservation.id, day: reservation.day, requestId: out.$metadata?.requestId });
    return { status: 502, body: { error: 'usage_unknown', message: 'Cost cannot be established. Budget remains reserved; do not automatically retry.' } };
  }
  const cost = costMicroUsd(model.price, usage);
  if (cost > reservation.amount) {
    deps.log({ ...accountingRecord('ReservationEstimateExceeded', deps.now()), reservationId: reservation.id, day: reservation.day, tier, costMicroUsd: cost, reservedMicroUsd: reservation.amount });
  }
  let used: number;
  try {
    used = await budget.settle(req.userId, reservation, cost);
  } catch {
    deps.log({ ...accountingRecord('AccountingUnresolved', deps.now()), level: 'error', msg: 'settlement unresolved; reconcile receipt',
      userId: req.userId, tier, reservationId: reservation.id, day: reservation.day, costMicroUsd: cost,
      requestId: out.$metadata?.requestId });
    return { status: 503, body: { error: 'settlement_unknown', message: 'Model ran, but accounting could not be confirmed. Do not automatically retry.' } };
  }
  const stopReason = out.stopReason ?? 'unknown';
  deps.log(callRecord({ tier, modelId: model.modelId, userId: req.userId, usage, costMicroUsd: cost, stopReason, now: deps.now() }));

  const text = (out.output?.message?.content ?? [])
    .map((block) => ('text' in block && typeof block.text === 'string' ? block.text : ''))
    .join('');

  return {
    status: 200,
    body: {
      text,
      tier,
      downgraded: tier !== wanted,
      truncated: stopReason === 'max_tokens',
      usage,
      costMicroUsd: cost,
      remainingMicroUsd: Math.max(0, budget.limit - used),
    },
  };
}
