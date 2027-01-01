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

Use independent usage/billing evidence and a reviewed reconciliation workflow before adjusting a HELD receipt. If no conclusive per-call evidence is available, leave the hold unchanged. Counters and receipts have no automatic expiry in this revision, including unresolved receipts and their original-day counters. Each HELD receipt records creation time and the approved model/pricing basis. The gateway does not implement a periodic inventory or age scan; the accounting event alarm is an immediate signal for emitted warning/error events, not proof that every crash was observed. An authorized accounting operator must review outstanding receipts, reconcile provider evidence and review oldest HELD age against the organization's SLO. Establish a reviewed periodic inventory/age-alarm workflow before production. Do not grant Scan or DeleteItem to the gateway to perform it. Export necessary correlated logs before their independent 30-day log retention expiry. The UTC day reset is not an invoice refund. Unknown outcomes and estimate overruns emit accounting-event metrics in addition to the existing success-only cost metric. Do not lower a counter or delete a receipt without documented evidence and an approved reconciliation process.


## Upgrade from the previous counter-only implementation

The new deployment is intentionally narrow: us-east-1, exact named global profiles and pinned October 2026 rate snapshot only. Existing tagged/geo deployments must stop rather than silently use a different rate. Before any rollout:

1. Obtain owner approval for retained table, deletion protection, PITR, log retention, alarm/storage costs and an evidence disposition policy. Do not deploy this draft automatically.
2. Stop admissions and drain/verify all old Lambda writers and aliases. Export and independently verify existing daily counters, HELD and SETTLED receipts and associated logs. Earlier TTL may already have removed records; report gaps rather than inventing recovered evidence. Record the deployment/table identity and dates.
3. Inspect a CloudFormation change set for in-place updates, explicit TTL disablement, retention/deletion protection/PITR and no destructive replacement. Existing deployments can continue to delete expired TTL items during transition. AWS documents up to one hour for a TTL settings change and approximately 30 minutes of continued deletion after disabling. Verify `DescribeTimeToLive` reports DISABLED, observe the drain interval and re-inventory. Before disabling and again after the transition, an authorized operator should remove `expiresAt` from existing HELD receipts **and their original counters** using conditioned, audited updates on the exported exact keys (require item exists; for receipts verify HELD and the original amount/state; never recreate a missing item). Export before changing anything; preserve any missing/orphaned/previously expired evidence as unresolved and block resumption until reconciled or explicitly accepted. Current-code writes remove legacy expiry on records they touch, but are not a backfill. No historical migration/retention status has been verified. Never enable TTL without a separately approved protected lifecycle. References: [UpdateTimeToLive](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_UpdateTimeToLive.html), [TTL transition](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/time-to-live-ttl-how-to.html), [CloudFormation TTL property](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-dynamodb-globaltable-timetolivespecification.html).
4. Verify exact inferred ID and price mapping, role and backend identity boundary; update/revalidate rates, and run an independently authorized staging smoke and recovery test. Confirm old writer cannot return. Then open admissions only after all release approvals.

Do not route traffic to old/new writers concurrently. Do not automatically roll back to the unsafe counter-only writer, enable prior TTL, or use an opaque profile mode. Stop admissions, retain table/logs and restore only a verified protocol-compatible release; a retained table's backup restoration requires a separately reviewed recovery plan. No rollout or AWS tests have been performed by this PR.

## Demo teardown and retention costs

Use the protected default even for this example. CDK destroy leaves the retained budget table (with PITR and deletion protection) and log group, which can incur costs independently of the deleted stack. Stop/drain traffic and preserve evidence first. Record resources and charges, then obtain explicit owner approval for any future deletion of retained data, backup or logs. This sample provides no automatic purge or disabling of deletion protection. In production select a retention/privacy/backup policy aligned to the reconciliation window and test the recovery procedure.


## The monthly budget email arrived

AWS Budgets updates up to three times a day, so this email lags real spend by hours. Use the hourly alarm and the logs above for anything urgent. Remember that Claude charges appear under the model provider in Cost Explorer, not under Amazon Bedrock.

## Changing prices or models

Update `app/src/pricing.ts` from the AWS Price List API and the model's card in the Bedrock docs (model ID, minimum cache tokens). Then update `TIERS` in `infra/lib/gateway-stack.ts`, run `npm run check` and redeploy.
