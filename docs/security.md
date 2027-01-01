# Security

This page explains who can call what, and why we chose each setting.

## Calling the gateway

The function URL uses `AWS_IAM` auth. Lambda rejects any request that isn't signed with SigV4 by a principal that has both `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction` on this function. The Lambda docs say function URLs created since October 2025 need both. The gateway is meant to sit behind your own backend. Your backend signs in the end user, then passes their ID in the request body.

The gateway trusts that `userId` from the authorized backend; it cannot independently authenticate the end user. Anyone who can call the URL can spend any user's budget, so grant the invoke permission only to the backend's role. If end users must call the gateway without a backend in between, put an authorizer in front of it (for example Amazon API Gateway with a JWT authorizer) and take the user ID from the verified token instead of the body.

User IDs must match `^[A-Za-z0-9_-]{1,64}$`. That keeps them from carrying `#` or other characters that could collide with the `USER#<id>` and `DAY#<date>` key format.

## What the function can do

The role has three groups of permissions, and nothing else:

| Permission | Resource | Why |
|---|---|---|
| `logs:CreateLogStream`, `logs:PutLogEvents` | Streams in the function's own log group | Lambda names streams at runtime, so the stream name is a wildcard inside one log group |
| `dynamodb:UpdateItem`, `dynamodb:PutItem`, `dynamodb:GetItem` | The budget table | Transactional reserve/settle (underlying UpdateItem/PutItem) and strongly consistent receipt/counter reads. No scans, no deletes |
| `bedrock:InvokeModel` | The two models, through named profiles | Converse needs `bedrock:InvokeModel` |

In the default mode the gateway calls global cross-Region inference profiles. For each model, the role gets the three ARNs the Bedrock docs list for global routing: the profile in the stack's Region, the model in the stack's Region, and the Region-less model ARN `arn:aws:bedrock:::foundation-model/<model>`. Both model statements carry a `bedrock:InferenceProfileArn` condition. The role can reach a model only through its profile. The Region-less statement also requires `aws:RequestedRegion` to be `unspecified`, which is the value Bedrock sets when it checks the global model ARN during global routing.

The old cost-tag app-profile deployment mode is disabled. Runtime and CDK accept only the exact global profile IDs of the pinned model catalog from us-east-1; caller-selected or opaque app/geo IDs fail closed.

## Data handling

The gateway doesn't store prompts or answers. It logs the user ID, model ID, token counts, cost and stop reason for every call, and operation ID, error name and provider request ID when available for unresolved outcomes. The logs don't contain prompts.

Global cross-Region inference can process requests beyond the source Region. If residency requires a narrower geography, this approved mapping is not suitable; verify a new model/profile/rate provenance and security design before enabling it.

## Things cdk-nag flags, and why we accept them

| Finding | Reason |
|---|---|
| IAM5 on the log stream wildcard | Lambda names log streams at runtime. The wildcard stays inside one log group |
| IAM5 on the model Region wildcard (cost-tag mode only) | The US profile routes to Regions that depend on the source Region. The ARN names one model |
| SNS2, no KMS key on the alert topic | The topic carries only alarm state changes. CloudWatch alarms can't publish to a topic encrypted with the AWS managed SNS key |
The table now uses retention, deletion protection and PITR, with no automatic TTL on accounting evidence. Application role cannot delete items. Deployment and recovery require separate policy/owner approval; no design alone protects against a privileged operator.
