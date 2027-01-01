# Bedrock cost controls: a per-user daily budget gateway

An AWS Lambda function in front of the Amazon Bedrock Converse API that illustrates fail-closed modeled cost admission (not an AWS invoice cap). Each user gets a daily budget, and the gateway checks it in Amazon DynamoDB before it calls a model. It sends easy tasks to a cheap model and hard ones to a capable model, caches the shared system prompt, and publishes token and cost metrics to Amazon CloudWatch.

The budget is a **cost budget, not a token-count budget**: it is denominated in micro-dollars (see below), so a user who spends it on the expensive tier gets fewer tokens than a user who spends it on the cheap tier. The default limit is 500,000 micro-dollars — $0.50 per user per day — and the same limit applies to every user; there is no per-user limit table.

Everything is AWS Cloud Development Kit (CDK) v2 in TypeScript. Tests include mocked service failure scenarios and DynamoDB Local with a stubbed Bedrock client. The December 29 verification report predates this receipt protocol; confirm current CI and live staging independently.

## Architecture

The trusted SigV4 backend calls the Lambda gateway; DynamoDB holds a per-day cost counter and a per-operation receipt. Lambda calls the selected Bedrock profile only after transaction confirmation, then either settles the receipt once with a second transaction or leaves the hold for review. CloudWatch records successful modeled cost and separately logs ambiguous outcomes. The previous [illustration](docs/architecture.png) is retained only as a historical high-level schematic and does not depict the new receipt protocol.

## What it does

| Control | How |
|---|---|
| Per-user daily budget | One DynamoDB counter per user/day plus one server-generated operation receipt per call. Transactional admission reserves an estimated cost; transactional settlement adjusts that receipt once. |
| Cap on each call | `maxTokens` on every request: 1,024 for the fast tier, 2,048 for the smart tier. Thinking tokens count inside that cap. |
| Model routing | Claude Haiku 5.5 for chat, classify, extract and summarize. Claude Sonnet 5.5 for code, analysis and planning. A smart request the user can't afford falls back to Haiku before the gateway refuses it. |
| Prompt caching | A cache point after the system prompt when it is long enough for the model (512 tokens for both Haiku 5.5 and Sonnet 5.5). |
| Thinking | Off for the fast tier, low effort for the smart tier. Both models think by default, and thinking bills as output tokens. |
| Metrics | Embedded Metric Format log lines per tier: input tokens (including cache-write tokens), output tokens, cache-read tokens and cost, plus a count of refused requests. |
| Alarms | An hourly spend alarm on the gateway's own cost metric (default: more than $2 in one hour), and an AWS Budgets monthly budget for the whole account (default $20, alerting at 80% actual and 100% forecasted). |

The gateway counts money in micro-dollars (one millionth of a US dollar). Prices per million tokens are the same number as micro-dollars per token, which keeps the math in whole numbers.

## How a request flows

1. Your backend authenticates the user and calls the function URL with a SigV4-signed request: `{"userId": "u-123", "prompt": "...", "task": "summarize"}`.
2. The gateway picks a tier and estimates the cost of one API attempt.
3. It reserves that amount with one DynamoDB transaction: a conditional counter update and a new operation receipt. On a definitive budget rejection the gateway tries the configured fallback or returns 429. An unconfirmed write returns 503 without inference.
4. It calls Converse with SDK maximum attempts set to one, `maxTokens`, the thinking setting and a cache point.
5. It replaces the reservation with a modeled cost from validated response usage and the configured price snapshot, once per receipt. Errors, missing usage and ambiguous outcomes retain the hold unless a matching committed settlement is confirmed.

The budget resets at 00:00 UTC by selecting a new day key. Counters and operation receipts, including HELD records, have no automatic TTL in this revision. The retained, deletion-protected table has PITR enabled. Storage and backup costs grow until an owner's approved evidence-retention/cleanup workflow removes reconciled historical data.

## Budget semantics, precisely

- **Unit and scope.** The counter is micro-dollars of model cost (input, output, cache-read and cache-write tokens, each at its own rate, rounded up to a whole micro-dollar). One limit (`DAILY_BUDGET_MICRO_USD`, default 500,000 = $0.50) applies to every user. Counters are separate per user: one user exhausting their budget does not affect another.
- **Admission, not post-hoc billing.** Before the model call, the gateway atomically increments the daily counter (`used <= limit - reservation`) and creates a HELD receipt. Settlement conditionally moves that receipt to SETTLED and applies the delta to the same day's counter in one transaction. A repeated settlement succeeds only when the existing receipt matches the exact cost. A lost reserve acknowledgement can leave a hold, but does not permit a model call. If measured modeled cost exceeds the estimate the counter can exceed the limit and later admission is refused. The budget is admission control over an estimate and snapshot prices, not a guarantee of actual provider charges.
- **Exhaustion and downgrade.** If a smart-tier reservation does not fit, the gateway tries the fast tier before refusing — including when the caller explicitly asked for `"tier": "smart"`, so an explicit tier is a preference, not a guarantee. The response says so (`"downgraded": true`, with the tier actually used). If the fast tier does not fit either, the gateway returns `429 budget_exceeded` and does not call a model. A single call whose estimate exceeds the whole daily limit is refused the same way, even for a user who has spent nothing — so set the limit above the largest reservation you expect (see [docs/cost.md](docs/cost.md) for worked reservation sizes).
- **Concurrency.** In-flight reservations count against the limit until they settle. The conditional write is atomic, so concurrent requests cannot collectively reserve past the limit; the ones that do not fit get the downgrade-or-429 treatment above, even though settling calls will shortly give most of their reservation back. A burst of parallel calls from one user can therefore see 429s while the user's settled spend is still well under the limit. Callers should retry 429s with backoff rather than treating them as "done for the day" — the error body does not distinguish the two cases.
- **Fail-closed.** If the budget store cannot be reached, or the reservation write fails for any reason other than the budget condition, the request errors and no model call is made. The gateway never calls Bedrock without a confirmed reservation. A crash or uncertain outcome can leave an unresolved reservation standing.
- **Timezone and reset.** The day is the UTC calendar day for every user; there is no per-user timezone. A call reserved before 00:00 UTC and settled after settles against the day it was reserved on, so the new day starts clean and yesterday's refund cannot create a negative balance today. `remainingMicroUsd` in a response is computed from the reservation day's counter, so a call that crosses midnight reports against yesterday.
- **Modeled overrun and unresolved outcome alarms.** The gateway logs low-cardinality accounting-event and estimated-overrun metrics. Alarms notify on emitted events; they are not inventory/age scans and cannot detect every crash before logging. Production requires a separate age-monitoring and reconciliation workflow.
- **Failed model calls.** The sample deliberately does not assert that any unsuccessful response is nonbillable. It holds the reservation and reports `model_outcome_unknown` (503 throttling/unavailable, otherwise 502); invalid, missing or contradictory mandatory usage, positive cache-write counts without verifiable five-minute details, or unsupported rate metadata returns 502 `usage_unknown`. A failed accounting write returns 503 `settlement_unknown`. Do not automatically retry those responses. Operators must establish the outcome from independent evidence before any adjustment. Each new HTTP request is a distinct operation; this is not end-to-end client idempotency. Do not automatically retry ambiguous responses or a lost HTTP acknowledgement. Reconciliation and an explicit customer decision must precede any new request.

## Request and response contract

`POST` only (`405` otherwise), SigV4-signed (see [docs/security.md](docs/security.md)). Body: `userId` (1–64 letters, digits, `-` or `_`), `prompt` (non-empty, at most 8,000 characters), optional `task` (one of `chat`, `classify`, `extract`, `summarize`, `code`, `analysis`, `planning`; default `chat`) and optional `tier` (`fast` or `smart`, overriding the task routing). Malformed requests get `400 bad_request`. Only the authenticating backend may supply a trusted userId; direct untrusted clients must not invoke the function URL. A `200` response carries `text`, `tier`, `downgraded`, `truncated` (the answer hit `maxTokens`), `usage`, `costMicroUsd` and `remainingMicroUsd`. There is no streaming and no conversation history: each call is the shared system prompt plus one user prompt.

## Try it locally

You need Node.js 24 and Docker.

```bash
npm ci
npm run check                                     # types, lint, unit + infra tests, synth with cdk-nag
docker run -d --rm -p 8022:8000 amazon/dynamodb-local:3.3.2
AWS_ENDPOINT_URL_DYNAMODB=http://localhost:8022 npm run test:int
npm run cost                                      # monthly cost under the documented assumptions
```

## Deploy

Deployment is intentionally pinned to us-east-1 (source Region). The only executable mapping is the dated Price List API snapshot version 20261012084008, the exact named global Haiku 5.5 (fast) and Sonnet 5.5 (smart) profile IDs, and their approved token caps, cache thresholds and thinking settings. The runtime rejects mismatches before inference; this is not a certification that October 2026 rates remain current. Revalidate model availability, snapshot pricing and IAM in an authorized staging account before deployment. Global inference may process requests in other Regions. Anthropic models need the one-time first use form in the Bedrock console before the first call.

The first call to a third-party model in an account also starts its AWS Marketplace subscription. That needs `aws-marketplace:Subscribe`, `aws-marketplace:Unsubscribe` and `aws-marketplace:ViewSubscriptions` on the calling principal, and a valid payment method on the account. The gateway's role doesn't have those permissions, so invoke each model once (`global.anthropic.claude-haiku-5-5` and `global.anthropic.claude-sonnet-5-5`) from the Bedrock console playground or with an admin principal before the smoke test. Otherwise the first gateway calls can fail with `AccessDeniedException`. See [Request access to models](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html).

```bash
npm run deploy -- -c alertEmail=you@example.com
npm run smoke
```

Confirm the SNS email subscription, or the alarm can't reach you. The previous `-c costTags=true` option now **fails closed at synthesis**: an opaque application-profile ARN does not prove the model source and pricing mode. Geographic rates in [docs/cost.md](docs/cost.md) are historical comparison inputs only, not an executable mapping.

`npm run destroy -- -c alertEmail=you@example.com` removes nonretained stack resources; the accounting table and gateway log group are retained and continue to incur applicable charges. Do not disable protection or delete them to clean up a deployment unless the owner has approved evidence disposition and costs. See [migration, rollback and cleanup](docs/runbook.md).

## Docs

- [docs/cost.md](docs/cost.md): prices, the budget math and a monthly cost model
- [docs/security.md](docs/security.md): who can call what, and why
- [docs/runbook.md](docs/runbook.md): what to do when the alarm fires or users hit the limit
- [docs/local-test-report-2026-12-29.md](docs/local-test-report-2026-12-29.md): local (not live) verification run, with what was not run stated
- [docs/issue-triage-2026-12-29.md](docs/issue-triage-2026-12-29.md): open issue/PR triage snapshot

## Limits

- The reservation is an estimate on the input side. It counts one token per byte of text as a conservative heuristic; it is not a proven upper bound on all model-side input or formatting overhead. Claude Haiku 5.5 and Sonnet 5.5 don't support the CountTokens API on the `bedrock-runtime` endpoint, so the gateway can't ask for an exact count up front.
- If the function dies after Bedrock answers but before the settle write, the reservation stays on the user's counter for the day. That can conservatively over-reserve admission capacity. Neither this policy nor the input heuristic guarantees the provider's bill. The revised table uses no automatic TTL on counters or receipts. The operation retains model ID, price key, source Region, dated pricing version and creation time; old deployments require a reviewed migration before resuming writes because previously TTL-eligible evidence may already have been deleted. Unresolved outcomes spanning UTC midnight are not held against the next day's budget. Production still needs a protected evidence lifecycle and reviewed reconciliation/age-monitoring procedure.
- No automatic reconciliation or end-to-end client deduplication. Operator reconciliation requires independent evidence; a missing response or elapsed time is not proof of zero cost. Logs and counters are not provider invoices.
- No streaming. A streamed call would need the settle step to run after the stream ends.
- The prices in `app/src/pricing.ts` are a snapshot (AWS Price List API, us-east-1, read 2026-10-16; see [docs/cost.md](docs/cost.md)). If AWS changes prices and the snapshot is not updated, budgets and metrics drift from the real bill — the gateway enforces the snapshot, not the invoice.

## License

MIT-0. See [LICENSE](LICENSE).

---

Created by [Rahul Ladumor](https://rahulladumor.com) / [InfraTales](https://github.com/InfraTales) — more production AI on AWS at [rahulladumor.com](https://rahulladumor.com).
