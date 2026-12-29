# Local test report — 2026-12-29 (local only, not live)

> **Scope label: local / not-live.** Everything below ran on a developer
> machine with no AWS credentials and no deployed stack. Nothing here proves
> the gateway works against real Amazon Bedrock or a real DynamoDB table;
> that needs a deploy plus `npm run smoke` in an AWS account. This report
> exists so the local evidence is checkable, with its limits stated.

Environment: Node.js v24.22.1, npm 10.9.4, dependencies installed with
`npm ci` (441 packages). AWS credential environment variables were unset and
`AWS_EC2_METADATA_DISABLED=true` was set for the test and synth runs.

## Commands and results

| Command | Result |
|---|---|
| `npm ci` | Pass — 441 packages installed from the lockfile. |
| `npm run build` (`tsc --noEmit`) | Pass. |
| `npm run lint` (`eslint .`) | Pass. |
| `npm run bundle` | Pass — `build/gateway/index.js` (3,011 KiB with source map). |
| `npx jest --runInBand` (unit + infra suites; same suites `npm test` runs after bundling) | Pass — **9 suites, 60 tests, 0 failures** (`test/unit/*`, `test/infra/bundle.test.ts`, `test/infra/stack.test.ts`). |
| `npm run synth` (`cdk synth --quiet -c alertEmail=alerts@example.com`, includes cdk-nag AWS Solutions checks wired in `infra/bin/app.ts`) | Pass — template synthesized (13 resources) with no unacknowledged findings. Two CDK feature-flag notices, unrelated. |
| `npm run cost` | Pass — output matches the table in [cost.md](cost.md) exactly ($7,260.00 / $6,600.00 / $1,464.00 / $1,133.76 / $1,247.45 per month under the stated illustrative assumptions). This verifies the arithmetic, not real-world spend. |
| `npm run test:int` (DynamoDB Local integration suites, incl. concurrency races) | **Not run locally** — no Docker (and no Java) on this machine. CI (`.github/workflows/ci.yml`, `dynamodb` job) runs these plus `npm run mutate` against `amazon/dynamodb-local:3.3.2`. |
| `npm audit --omit=dev --audit-level=high` (as in CI) | **Not completed locally** — the package registry in this environment rejected the audit endpoint. CI runs it on GitHub-hosted runners. |
| Deploy / smoke test against Bedrock | **Not run** — no AWS account or credentials used, by design for this report. |

## Notes

- A first attempt at the full `npm run check` in parallel with other jobs on
  a small VM was OOM-killed inside Jest workers (8 suites failed to start,
  1 passed); re-running the same suites serially (`--runInBand`) passed
  60/60. Recorded here so the failure is not mistaken for a code defect —
  or hidden.
- The 60 local tests cover pricing/rounding, reservation estimates, routing,
  config validation, EMF metrics shape, the bundled handler, and the
  synthesized stack (IAM scope, function URL auth, alarms, budget, TTL).
  Budget-store races, settle/release against a real DynamoDB engine, and
  handler-level concurrency are covered only by the integration suites,
  which this report did not execute.
