# Runbook

## The hourly spend alarm fired

The alarm adds the `CostMicroUsd` metric for both tiers over one hour. The default threshold is 2,000,000 micro-dollars, which is $2.

1. Open CloudWatch Logs Insights on the gateway's log group and find who spent it:

   ```text
   filter ispresent(CostMicroUsd)
   | stats sum(CostMicroUsd) as cost, count(*) as calls by userId, Tier
   | sort cost desc
   | limit 20
   ```

2. If one user dominates, check the daily limit you set. The `DAILY_BUDGET_MICRO_USD` variable applies to every user.
3. If many users each spend a little, traffic grew. Raise the threshold, or lower the daily budget.
4. If the `smart` tier dominates, check which tasks send requests there. `app/src/router.ts` decides.

## Users report 429 "budget_exceeded"

The user spent their daily budget, or their calls in flight reserved it. Budgets reset at 00:00 UTC.

To see a user's counter for today:

```bash
aws dynamodb get-item --table-name <TableName output> \
  --key '{"pk":{"S":"USER#<id>"},"sk":{"S":"DAY#<yyyy-mm-dd>"}}'
```

`used` is in micro-dollars and includes reservations for calls still running. Do not edit the aggregate counter or delete receipts to grant capacity. Those actions break the accounting invariant. Inspect operation receipts for that user/day (sort key `OP#<day>#<reservationId>`), correlate provider usage and billed cost where possible, and use a reviewed transactional reconciliation tool that conditionally transitions only a HELD receipt and adjusts its original counter in the same write. No such operator tool is supplied in this sample. If evidence is missing, keep the hold and escalate. The sample favors a false refusal over an unproven refund.

## Users report model_outcome_unknown / usage_unknown / settlement_unknown

A timeout, lost response or missing usage does not establish a nonbillable model invocation. In these cases the gateway does not automatically release or retry. Look in CloudWatch logs for the operation receipt ID, user and original day, and provider request ID if available. A HELD receipt may mean a failed call, a completed call whose result was lost, or an in-flight call; it is not itself billing evidence. SETTLED means one local modeled cost was applied, not an invoice confirmation. Do not automatically retry the operation. A deliberate new HTTP request obtains a new reservation.

Use independent usage/billing evidence and a reviewed reconciliation workflow before adjusting a HELD receipt. If no conclusive per-call evidence is available, leave the hold unchanged. Counters and receipts become eligible for asynchronous TTL deletion seven days after their UTC day ends, including HELD receipts. Export unresolved receipt and correlated evidence into an appropriately secured, auditable reconciliation record before that deadline; this sample has no automatic export or reconciliation. TTL deletion does not prove zero charge or release a current-day reservation. The UTC day reset does not eliminate charges incurred earlier. In production, design protected retention around the billing/reconciliation window (including unresolved holds) rather than copying this demo's TTL. Unsupported rate-tier/cache TTL, contradictory usage or missing mandatory counters are also unresolved. Unknown outcomes are structured warning/error logs, not included in the existing success-only cost metric.

## Upgrade from the previous counter-only implementation

Do not route traffic to old and new writers concurrently. Stop/drain invocations using the previous version, preserve today's counters, inspect unresolved historical calls, deploy and smoke-test in staging, then cut over. An old writer can refund or settle without a receipt and defeat the new invariant; a newly deployed version cannot retroactively reconcile those calls. Do not roll back to the unsafe writer once the new protocol is taking traffic. Stop admissions instead until a compatible release is ready.

## The monthly budget email arrived

AWS Budgets updates up to three times a day, so this email lags real spend by hours. Use the hourly alarm and the logs above for anything urgent. Remember that Claude charges appear under the model provider in Cost Explorer, not under Amazon Bedrock.

## Changing prices or models

Update `app/src/pricing.ts` from the AWS Price List API and the model's card in the Bedrock docs (model ID, minimum cache tokens). Then update `TIERS` in `infra/lib/gateway-stack.ts`, run `npm run check` and redeploy.
