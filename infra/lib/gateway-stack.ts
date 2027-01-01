import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import { NAMESPACE } from '../../app/src/metrics';
import { APPROVED_TIERS } from '../../app/src/config';
import { PRICING_SOURCE_REGION, PRICING_VERSION } from '../../app/src/pricing';

export const BUNDLE_DIR = path.join(__dirname, '..', '..', 'build', 'gateway');


export interface GatewayStackProps extends cdk.StackProps {
  /** Email for the cost alarm and the monthly budget. */
  alertEmail: string;
  /** Each user's daily allowance in micro-dollars. 500,000 = $0.50. */
  dailyBudgetMicroUsd?: number;
  /** Alarm when the gateway spends more than this in one hour, in micro-dollars. */
  hourlyAlarmMicroUsd?: number;
  /** Account-wide monthly AWS Budgets limit in USD. */
  monthlyBudgetUsd?: number;
  /** Legacy option; true is rejected because opaque app-profile pricing provenance is unsupported. */
  costTags?: boolean;
}

export class GatewayStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: GatewayStackProps) {
    super(scope, id, props);
    if (!fs.existsSync(path.join(BUNDLE_DIR, 'index.js'))) {
      throw new Error(`No bundle at ${BUNDLE_DIR}. Run "npm run bundle" first.`);
    }
    if (props.costTags) throw new Error('costTags application inference profiles are unsupported by the approved pricing mapping');
    if (this.region !== PRICING_SOURCE_REGION) throw new Error(`Deploy only in ${PRICING_SOURCE_REGION} for the approved snapshot`);

    // Retain both daily counters and operation receipts, including unresolved evidence.
    // No TTL is configured on new tables; old deployments require a migration gate.
    const table = new dynamodb.TableV2(this, 'Budgets', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      deletionProtection: true,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // Explicitly request TTL disabled for migration from the old expiresAt policy.
    // Existing stacks must drain/export and verify the service state before resuming.
    (table.node.defaultChild as dynamodb.CfnGlobalTable).timeToLiveSpecification = { attributeName: 'expiresAt', enabled: false };

    const logGroup = new logs.LogGroup(this, 'GatewayLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // Our own role, so the function can write only to its own log group.
    const role = new iam.Role(this, 'GatewayRole', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [`${logGroup.logGroupArn}:log-stream:*`],
      }),
    );
    table.grant(role, 'dynamodb:UpdateItem', 'dynamodb:PutItem', 'dynamodb:GetItem');

    const env: Record<string, string> = {
      TABLE_NAME: table.tableName,
      PRICING_VERSION,
      DAILY_BUDGET_MICRO_USD: String(props.dailyBudgetMicroUsd ?? 500_000),
    };
    for (const [tier, t] of Object.entries(APPROVED_TIERS)) {
      const prefix = tier.toUpperCase();
      const modelId = this.globalProfile(tier, t.model, role);
      Object.assign(env, {
        [`${prefix}_MODEL_ID`]: modelId,
        [`${prefix}_PRICE_KEY`]: t.priceKey,
        [`${prefix}_MAX_TOKENS`]: String(t.maxTokens),
        [`${prefix}_MIN_CACHE_TOKENS`]: String(t.minCacheTokens),
        [`${prefix}_THINKING`]: t.thinking,
      });
    }

    const fn = new lambda.Function(this, 'Gateway', {
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(BUNDLE_DIR),
      memorySize: 256,
      // Sonnet 5.5 writing 2,048 tokens can take a while. The cap on output keeps it bounded.
      timeout: cdk.Duration.seconds(90),
      role,
      logGroup,
      environment: env,
    });

    // Callers sign requests with SigV4. Your backend authenticates the end user and
    // passes their ID; the gateway never sees passwords or tokens.
    const url = fn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });

    // Alarm on spend we can see right now. AWS Budgets lags by hours.
    const topic = new sns.Topic(this, 'Alerts', { enforceSSL: true });
    topic.addSubscription(new subs.EmailSubscription(props.alertEmail));
    const hourly = (tier: string) =>
      new cloudwatch.Metric({
        namespace: NAMESPACE,
        metricName: 'CostMicroUsd',
        dimensionsMap: { Tier: tier },
        statistic: 'Sum',
        period: cdk.Duration.hours(1),
      });
    const alarm = new cloudwatch.Alarm(this, 'HourlySpendAlarm', {
      alarmDescription: 'Bedrock gateway spend in the last hour is above the limit (micro-dollars).',
      metric: new cloudwatch.MathExpression({
        expression: 'FILL(fast, 0) + FILL(smart, 0)',
        usingMetrics: { fast: hourly('fast'), smart: hourly('smart') },
        period: cdk.Duration.hours(1),
      }),
      threshold: props.hourlyAlarmMicroUsd ?? 2_000_000,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    alarm.addAlarmAction(new actions.SnsAction(topic));
    for (const name of ['AccountingUnresolved', 'ReservationEstimateExceeded'] as const) {
      const guardAlarm = new cloudwatch.Alarm(this, `${name}Alarm`, {
        alarmDescription: name === 'AccountingUnresolved'
          ? 'An accounting outcome is unresolved; reconcile its retained receipt.'
          : 'A modeled inference cost exceeded its original reservation.',
        metric: new cloudwatch.Metric({ namespace: NAMESPACE, metricName: name, statistic: 'Sum', period: cdk.Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      guardAlarm.addAlarmAction(new actions.SnsAction(topic));
    }

    // The backstop: the whole account's monthly bill. Claude models bill through AWS
    // Marketplace, not under the Amazon Bedrock service, so we don't filter by service.
    new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: props.monthlyBudgetUsd ?? 20, unit: 'USD' },
      },
      notificationsWithSubscribers: [
        { notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold: 80, thresholdType: 'PERCENTAGE' }, subscribers: [{ subscriptionType: 'EMAIL', address: props.alertEmail }] },
        { notification: { notificationType: 'FORECASTED', comparisonOperator: 'GREATER_THAN', threshold: 100, thresholdType: 'PERCENTAGE' }, subscribers: [{ subscriptionType: 'EMAIL', address: props.alertEmail }] },
      ],
    });

    new cdk.CfnOutput(this, 'GatewayUrl', { value: url.url });
    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
    this.acknowledgeFindings({ role, topic, logGroup });
  }

  /**
   * Global cross-Region profile: the cheapest way to call the model. IAM needs three
   * ARNs, as the Bedrock docs list them: the profile in this Region, the model in this
   * Region, and the Region-less model ARN that global routing checks.
   */
  private globalProfile(tier: string, model: string, role: iam.Role): string {
    const profileId = `global.${model}`;
    const profileArn = `arn:${this.partition}:bedrock:${this.region}:${this.account}:inference-profile/${profileId}`;
    role.addToPolicy(new iam.PolicyStatement({ sid: `${tier}Profile`, actions: ['bedrock:InvokeModel'], resources: [profileArn] }));
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: `${tier}RegionalModel`,
        actions: ['bedrock:InvokeModel'],
        resources: [`arn:${this.partition}:bedrock:${this.region}::foundation-model/${model}`],
        conditions: { StringEquals: { 'bedrock:InferenceProfileArn': profileArn } },
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: `${tier}GlobalModel`,
        actions: ['bedrock:InvokeModel'],
        resources: [`arn:${this.partition}:bedrock:::foundation-model/${model}`],
        conditions: { StringEquals: { 'aws:RequestedRegion': 'unspecified', 'bedrock:InferenceProfileArn': profileArn } },
      }),
    );
    return profileId;
  }

  /** Every cdk-nag finding we accept, scoped to its construct, each with its reason. */
  private acknowledgeFindings(f: { role: iam.Role; topic: sns.Topic; logGroup: logs.LogGroup }): void {
    const { role, topic, logGroup } = f;
    const ack = (scope: Construct, id: string, reason: string) => cdk.Validations.of(scope).acknowledge({ id, reason });
    const policy = role.node.findChild('DefaultPolicy');
    ack(
      policy,
      `AwsSolutions::AwsSolutions-IAM5[Resource::<${this.getLogicalId(logGroup.node.defaultChild as cdk.CfnElement)}.Arn>:log-stream:*]`,
      'Lambda names its log streams at runtime. The wildcard is limited to streams in this function\'s own log group.',
    );
    ack(
      topic,
      'AwsSolutions::AwsSolutions-SNS2',
      'The topic carries alarm state changes only, no user data. CloudWatch alarms cannot publish to a topic encrypted with the AWS managed SNS key.',
    );

  }
}
