# Bedrock cost controls: a per-user daily budget gateway

An AWS Lambda function in front of the Amazon Bedrock Converse API that keeps LLM spend predictable. Each user gets a daily budget, and the gateway checks it in Amazon DynamoDB before it calls a model. It sends easy tasks to a cheap model and hard ones to a capable model, caches the shared system prompt, and publishes token and cost metrics to Amazon CloudWatch.

The budget is a **cost budget, not a token-count budget**: it is denominated in micro-dollars (see below), so a user who spends it on the expensive tier gets fewer tokens than a user who spends it on the cheap tier. The default limit is 500,000 micro-dollars — $0.50 per user per day — and the same limit applies to every user; there is no per-user limit table.

Everything is AWS Cloud Development Kit (CDK) v2 in TypeScript, tested against DynamoDB Local with a stubbed Bedrock client.

## Architecture

![Backend calls a Lambda gateway that reserves budget in DynamoDB, then calls Haiku 5.5 or Sonnet 5.5](docs/architecture.png)

## What it does

| Control | How |
|---|---|
| Per-user daily budget | One DynamoDB item per user per day. A conditional write reserves the worst-case cost of a call before the call, and a second write replaces it with the real cost afterwards. |
| Cap on each call | `maxTokens` on every request: 1,024 for the fast tier, 2,048 for the smart tier. Thinking tokens count inside that cap. |
| Model routing | Claude Haiku 5.5 for chat, classify, extract and summarize. Claude Sonnet 5.5 for code, analysis and planning. A smart request the user can't afford falls back to Haiku before the gateway refuses it. |
| Prompt caching | A cache point after the system prompt when it is long enough for the model (512 tokens for both Haiku 5.5 and Sonnet 5.5). |
| Thinking | Off for the fast tier, low effort for the smart tier. Both models think by default, and thinking bills as output tokens. |
| Metrics | Embedded Metric Format log lines per tier: input tokens (including cache-write tokens), output tokens, cache-read tokens and cost, plus a count of refused requests. |
| Alarms | An hourly spend alarm on the gateway's own cost metric (default: more than $2 in one hour), and an AWS Budgets monthly budget for the whole account (default $20, alerting at 80% actual and 100% forecasted). |

The gateway counts money in micro-dollars (one millionth of a US dollar). Prices per million tokens are the same number as micro-dollars per token, which keeps the math in whole numbers.

## How a request flows

1. Your backend authenticates the user and calls the function URL with a SigV4-signed request: `{"userId": "u-123", "prompt": "...", "task": "summarize"}`.
2. The gateway picks a tier and works out the most the call could cost.
3. It reserves that amount with one conditional `UpdateItem`. If the reservation would push the user past today's limit, DynamoDB rejects the write and the gateway answers 429.
4. It calls Converse with `maxTokens`, the thinking setting and a cache point.
5. It replaces the reservation with the real cost from the response's `usage`. If the call fails, it gives the whole reservation back.

The budget resets at 00:00 UTC. Counters expire with DynamoDB TTL a week after their day ends.

## Budget semantics, precisely

- **Unit and scope.** The counter is micro-dollars of model cost (input, output, cache-read and cache-write tokens, each at its own rate, rounded up to a whole micro-dollar). One limit (`DAILY_BUDGET_MICRO_USD`, default 500,000 = $0.50) applies to every user. Counters are separate per user: one user exhausting their budget does not affect another.
- **Admission, not post-hoc billing.** Before the model call, the gateway reserves a worst-case estimate with one conditional DynamoDB `UpdateItem` (`used <= limit - reservation`). A reservation that lands exactly on the limit is allowed. After the call, an unconditional settle write replaces the reservation with the real cost from Bedrock's `usage`, so the counter can move down (the usual case, because the input estimate is deliberately high) or, if the real cost somehow exceeded the estimate, up past the limit — in which case later requests that day are refused. The hard guarantee is at admission time: no call starts unless its worst case fits.
- **Exhaustion and downgrade.** If a smart-tier reservation does not fit, the gateway tries the fast tier before refusing — including when the caller explicitly asked for `"tier": "smart"`, so an explicit tier is a preference, not a guarantee. The response says so (`"downgraded": true`, with the tier actually used). If the fast tier does not fit either, the gateway returns `429 budget_exceeded` and does not call a model. A single call whose worst case exceeds the whole daily limit is refused the same way, even for a user who has spent nothing — so set the limit above the largest reservation you expect (see [docs/cost.md](docs/cost.md) for worked reservation sizes).
- **Concurrency.** In-flight reservations count against the limit until they settle. The conditional write is atomic, so concurrent requests cannot collectively reserve past the limit; the ones that do not fit get the downgrade-or-429 treatment above, even though settling calls will shortly give most of their reservation back. A burst of parallel calls from one user can therefore see 429s while the user's settled spend is still well under the limit. Callers should retry 429s with backoff rather than treating them as "done for the day" — the error body does not distinguish the two cases.
- **Fail-closed.** If the budget store cannot be reached, or the reservation write fails for any reason other than the budget condition, the request errors and no model call is made. The gateway never calls Bedrock without a successful reservation. (The one deliberate exception to "never overcharge" is in Limits below: a crash after Bedrock answers leaves the reservation standing.)
- **Timezone and reset.** The day is the UTC calendar day for every user; there is no per-user timezone. A call reserved before 00:00 UTC and settled after settles against the day it was reserved on, so the new day starts clean and yesterday's refund cannot create a negative balance today. `remainingMicroUsd` in a response is computed from the reservation day's counter, so a call that crosses midnight reports against yesterday.
- **Failed model calls.** If Bedrock returns an error, the whole reservation is released and the user is charged nothing: `503 model_busy` for throttling/unavailable, `502 model_error` otherwise. This assumes a failed Converse call is not billed; if that assumption ever stops holding, the gateway would undercount by the billed part.

## Request and response contract

`POST` only (`405` otherwise), SigV4-signed (see [docs/security.md](docs/security.md)). Body: `userId` (1–64 letters, digits, `-` or `_`), `prompt` (non-empty, at most 8,000 characters), optional `task` (one of `chat`, `classify`, `extract`, `summarize`, `code`, `analysis`, `planning`; default `chat`) and optional `tier` (`fast` or `smart`, overriding the task routing). Malformed requests get `400 bad_request`. A `200` response carries `text`, `tier`, `downgraded`, `truncated` (the answer hit `maxTokens`), `usage`, `costMicroUsd` and `remainingMicroUsd`. There is no streaming and no conversation history: each call is the shared system prompt plus one user prompt.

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

You need an AWS account bootstrapped for CDK, in a Region where the Claude Haiku 5.5 and Claude Sonnet 5.5 global inference profiles are available (us-east-1 is the default). Anthropic models need the one-time first use form in the Bedrock console before the first call.

The first call to a third-party model in an account also starts its AWS Marketplace subscription. That needs `aws-marketplace:Subscribe`, `aws-marketplace:Unsubscribe` and `aws-marketplace:ViewSubscriptions` on the calling principal, and a valid payment method on the account. The gateway's role doesn't have those permissions, so invoke each model once (`global.anthropic.claude-haiku-5-5` and `global.anthropic.claude-sonnet-5-5`) from the Bedrock console playground or with an admin principal before the smoke test. Otherwise the first gateway calls can fail with `AccessDeniedException`. See [Request access to models](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html).

```bash
npm run deploy -- -c alertEmail=you@example.com
npm run smoke
```

Confirm the SNS email subscription, or the alarm can't reach you. To call application inference profiles that carry cost allocation tags instead of the global profiles, add `-c costTags=true`. That mode uses the US geographic profiles, which cost 10% more, and it only works in US Regions. [docs/cost.md](docs/cost.md) explains the trade-off.

`npm run destroy -- -c alertEmail=you@example.com` removes the stack. The app needs the alert email on every CDK command, and `cdk.json` has no default on purpose.

## Docs

- [docs/cost.md](docs/cost.md): prices, the budget math and a monthly cost model
- [docs/security.md](docs/security.md): who can call what, and why
- [docs/runbook.md](docs/runbook.md): what to do when the alarm fires or users hit the limit
- [docs/local-test-report-2026-12-29.md](docs/local-test-report-2026-12-29.md): local (not live) verification run, with what was not run stated
- [docs/issue-triage-2026-12-29.md](docs/issue-triage-2026-12-29.md): open issue/PR triage snapshot

## Limits

- The reservation is an estimate on the input side. It counts one token per byte of text, which is far more than any real tokenizer produces, so it errs high. Claude Haiku 5.5 and Sonnet 5.5 don't support the CountTokens API on the `bedrock-runtime` endpoint, so the gateway can't ask for an exact count up front.
- If the function dies after Bedrock answers but before the settle write, the reservation stays on the user's counter for the day. That can overcharge the user's budget, but it can't undercharge it.
- No streaming. A streamed call would need the settle step to run after the stream ends.
- The prices in `app/src/pricing.ts` are a snapshot (AWS Price List API, us-east-1, read 2026-10-16; see [docs/cost.md](docs/cost.md)). If AWS changes prices and the snapshot is not updated, budgets and metrics drift from the real bill — the gateway enforces the snapshot, not the invoice.

## License

MIT-0. See [LICENSE](LICENSE).

---

Created by [Rahul Ladumor](https://rahulladumor.com) / [InfraTales](https://github.com/InfraTales) — more production AI on AWS at [rahulladumor.com](https://rahulladumor.com).
