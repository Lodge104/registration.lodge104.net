import { defineBackend } from '@aws-amplify/backend';
import { RemovalPolicy, Stack } from 'aws-cdk-lib';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import {
  CfnEventSourceMapping,
  Function,
  FunctionUrlAuthType,
  LayerVersion,
  StartingPosition,
} from 'aws-cdk-lib/aws-lambda';
import { ManagedPolicy, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { CfnWebACL, CfnWebACLAssociation } from 'aws-cdk-lib/aws-wafv2';
import { data } from './data/resource';
import { registrationApi } from './functions/registration-api/resource';
import { walletService, walletUpdater } from './functions/wallet/resource';

/**
 * Amplify Gen2 backend definition.
 * @see https://docs.amplify.aws/angular/build-a-backend/
 *
 * No authentication (Cognito) is configured — the API is accessed with an
 * AppSync API key (see ./data/resource.ts), so abuse protection lives here:
 * a WAF rate limit on the API and a cap on Lambda concurrency.
 */
const backend = defineBackend({
  data,
  registrationApi,
  walletService,
  walletUpdater,
});

const lambda = backend.registrationApi.resources.lambda;
const lambdaStack = Stack.of(lambda);
const { region, account } = lambdaStack;

// ---------------------------------------------------------------------------
// Sandbox vs. branch deployments
//
// The function reads the live member/session-cookie tables and can trigger real
// LodgeMaster emails and payment links. Personal sandboxes (`ampx sandbox`) get
// the same read access as the developer who runs them, but must never send
// invitations or fetch registration links with the live LodgeMaster session, so those
// side effects are enabled for Amplify Hosting *branch* deployments only.
// ---------------------------------------------------------------------------
const deploymentType = backend.stack.node.tryGetContext('amplify-backend-type') as
  'branch' | 'sandbox' | 'standalone' | undefined;
const sideEffectsEnabled = deploymentType === 'branch';
backend.registrationApi.addEnvironment('SIDE_EFFECTS_ENABLED', String(sideEffectsEnabled));

// ---------------------------------------------------------------------------
// Existing, externally owned tables (read-only, referenced by ARN so Amplify
// never modifies them).
// ---------------------------------------------------------------------------
const tableArn = (name: string) => `arn:aws:dynamodb:${region}:${account}:table/${name}`;

lambda.addToRolePolicy(
  new PolicyStatement({
    sid: 'ReadMemberData',
    actions: ['dynamodb:Query', 'dynamodb:Scan'],
    resources: [tableArn('lodge104-member_data')],
  }),
);
lambda.addToRolePolicy(
  new PolicyStatement({
    sid: 'ReadLodgeMasterSessionCookies',
    actions: ['dynamodb:Scan'],
    resources: [tableArn('lodge104-keys')],
  }),
);
lambda.addToRolePolicy(
  new PolicyStatement({
    sid: 'ReadEventData',
    actions: ['dynamodb:Scan'],
    resources: [tableArn('lodge104-event_data')],
  }),
);
lambda.addToRolePolicy(
  new PolicyStatement({
    sid: 'ReadEventAttendeesByMember',
    actions: ['dynamodb:Query'],
    resources: [`${tableArn('lodge104-event_attendees')}/index/BsaPersonId-index`],
  }),
);

// ---------------------------------------------------------------------------
// Lookup-token signing key: a random 64-character secret generated per
// deployment, readable only by this function.
// ---------------------------------------------------------------------------
const lookupTokenKey = new Secret(lambdaStack, 'LookupTokenKey', {
  description: 'HMAC key that signs registration lookup tokens',
  generateSecretString: { passwordLength: 64, excludePunctuation: true },
});
lookupTokenKey.grantRead(lambda);
backend.registrationApi.addEnvironment('LOOKUP_TOKEN_SECRET_ARN', lookupTokenKey.secretArn);

// ---------------------------------------------------------------------------
// Abuse controls
// ---------------------------------------------------------------------------

// Cap concurrent executions so a flood can't run away with DynamoDB or
// LodgeMaster traffic. Lookups only read DynamoDB (on demand), so the cap is
// sized for a registration rush (load-tested: 10 throttled ~90% of 300
// simultaneous lookups); the per-IP WAF rule below limits single sources.
// Excess requests are throttled, and the app retries them.
backend.registrationApi.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 100;

// Per-IP rate limit in front of the (public, API-key) AppSync API.
const wafStack = backend.createStack('RegistrationWaf');
const rateLimitMetric = 'RegistrationApiRateLimit';
const webAcl = new CfnWebACL(wafStack, 'ApiWebAcl', {
  scope: 'REGIONAL',
  defaultAction: { allow: {} },
  visibilityConfig: {
    cloudWatchMetricsEnabled: true,
    metricName: 'RegistrationApi',
    sampledRequestsEnabled: true,
  },
  rules: [
    {
      name: 'RateLimitPerIp',
      priority: 0,
      // Answer 429 (not the default 403) so the app treats it as "busy"
      // (retry + friendly message) instead of an authorization failure.
      action: { block: { customResponse: { responseCode: 429 } } },
      statement: {
        rateBasedStatement: {
          // At most 100 requests per client IP in any 5-minute window. A real
          // visit makes only a handful of API calls.
          limit: 100,
          evaluationWindowSec: 300,
          aggregateKeyType: 'IP',
        },
      },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: rateLimitMetric,
        sampledRequestsEnabled: true,
      },
    },
  ],
});
new CfnWebACLAssociation(wafStack, 'ApiWebAclAssociation', {
  resourceArn: backend.data.resources.graphqlApi.arn,
  webAclArn: webAcl.attrArn,
});

// ---------------------------------------------------------------------------
// Wallet membership cards (Apple Wallet / Google Wallet)
//
//   walletService  public Function URL: serves passes, Apple's update protocol
//   walletUpdater  member_data stream + daily sweep -> push pass updates
//
// Credentials live in Secrets Manager (created by terraform/wallet, filled in
// by hand). The tables it reads are the same externally owned ones as above.
// ---------------------------------------------------------------------------
const walletFn = backend.walletService.resources.lambda;
const updaterFn = backend.walletUpdater.resources.lambda;
const walletStack = Stack.of(walletFn);

// Devices registered for updates, and the "last card sent" state per member.
//   pk DEVICE#<id> / sk PASS#<serial>   Apple device registrations
//   pk PASS#<serial> / sk STATE         card hash + last change time
const walletTable = new Table(walletStack, 'WalletTable', {
  partitionKey: { name: 'pk', type: AttributeType.STRING },
  sortKey: { name: 'sk', type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
  pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
  removalPolicy: RemovalPolicy.RETAIN,
});
walletTable.addGlobalSecondaryIndex({
  indexName: 'by-serial',
  partitionKey: { name: 'serialNumber', type: AttributeType.STRING },
  sortKey: { name: 'pk', type: AttributeType.STRING },
});

const walletSecretArn = (name: string) =>
  `arn:aws:secretsmanager:${region}:${account}:secret:lodge104/registration/wallet/${name}-*`;
const walletSecrets = [
  'apple/pass-config',
  'apple/pass-certificate',
  'apple/pass-private-key',
  'apple/wwdr-certificate',
  'apple/auth-token-key',
  'google/wallet-config',
  'google/service-account',
].map(walletSecretArn);

// Dashboard download links are signed with their own key, so a leaked link
// can't be turned into anything else.
const walletLinkKey = new Secret(walletStack, 'WalletLinkKey', {
  description: 'HMAC key that signs short-lived wallet download links',
  generateSecretString: { passwordLength: 64, excludePunctuation: true },
});

// ---------------------------------------------------------------------------
// CloudWatch Omni tracing (plain ADOT, not Application Signals)
//
// The ADOT Lambda layer exports spans to the execution environment's X-Ray
// receiver, which lands them in the aws/spans log group; the account's dataset
// integration forwards those into the CloudWatch Omni Space.
//
// OTEL_AWS_APPLICATION_SIGNALS_ENABLED=false is required: the layer's wrapper
// defaults it to true when unset, which would silently enable Application
// Signals (a different, mutually exclusive product path). This is the one
// OTEL_AWS_* variable the Omni path sets.
// ---------------------------------------------------------------------------
const adotNodeLayer = LayerVersion.fromLayerVersionArn(
  lambdaStack,
  'AdotNodeLayer',
  `arn:aws:lambda:${region}:615299751070:layer:AWSOpenTelemetryDistroJs:18`,
);

const instrumentWithAdot = (fn: Function) => {
  fn.addLayers(adotNodeLayer);
  (fn.node.defaultChild as any).addPropertyOverride('TracingConfig', {
    Mode: 'Active',
  });
  fn.addEnvironment('AWS_LAMBDA_EXEC_WRAPPER', '/opt/otel-instrument');
  // Don't set OTEL_SERVICE_NAME to fn.functionName: a function referencing itself is a
  // circular dependency that fails the deploy. The layer defaults it to the function name.
  fn.addEnvironment('OTEL_AWS_APPLICATION_SIGNALS_ENABLED', 'false');
  // The L2's inline X-Ray grant is bypassed by the escape hatch above, so attach
  // the equivalent managed policy (matches the Lambda guide's non-CDK path).
  fn.role?.addManagedPolicy(
    ManagedPolicy.fromAwsManagedPolicyName('AWSXRayDaemonWriteAccess'),
  );
};

instrumentWithAdot(lambda as unknown as Function);
instrumentWithAdot(walletFn as unknown as Function);
instrumentWithAdot(updaterFn as unknown as Function);

for (const fn of [walletFn, updaterFn]) {
  fn.addToRolePolicy(
    new PolicyStatement({
      sid: 'ReadWalletSecrets',
      actions: ['secretsmanager:GetSecretValue'],
      resources: walletSecrets,
    }),
  );
  fn.addToRolePolicy(
    new PolicyStatement({
      sid: 'ReadMemberDataForCards',
      actions: ['dynamodb:Query'],
      resources: [tableArn('lodge104-member_data')],
    }),
  );
  walletTable.grantReadWriteData(fn);
}
walletLinkKey.grantRead(walletFn);

const walletEnv = { WALLET_TABLE_NAME: walletTable.tableName };
backend.walletService.addEnvironment('WALLET_TABLE_NAME', walletEnv.WALLET_TABLE_NAME);
backend.walletUpdater.addEnvironment('WALLET_TABLE_NAME', walletEnv.WALLET_TABLE_NAME);
backend.walletService.addEnvironment('WALLET_LINK_SECRET_ARN', walletLinkKey.secretArn);

// Public HTTPS endpoint. Apple devices call it directly, so it can't sit behind
// the site's API key; every route authenticates itself (signed link or pass token).
const walletUrl = walletFn.addFunctionUrl({ authType: FunctionUrlAuthType.NONE });
walletFn.node.addDependency(walletTable);
backend.walletService.addEnvironment('SITE_ORIGINS', 'https://registration.lodge104.net');

// Public emblem for Google Wallet passes (public/wallet/emblem.png; the dark variant
// sits beside it and is picked for the light gold and silver cards).
const walletLogoUri = 'https://registration.lodge104.net/wallet/emblem.png';
backend.walletService.addEnvironment('WALLET_LOGO_URI', walletLogoUri);
backend.walletUpdater.addEnvironment('WALLET_LOGO_URI', walletLogoUri);

// Abuse cap, like the main API: excess requests are throttled, not queued.
backend.walletService.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 10;

// A change to a member's record (e.g. dues paid) flows straight to their passes.
// Streams are read-only here; the table belongs to the member-data stack.
const memberStreamArn = `arn:aws:dynamodb:${region}:${account}:table/lodge104-member_data/stream/2024-08-05T13:38:10.030`;
updaterFn.addToRolePolicy(
  new PolicyStatement({
    sid: 'ReadMemberDataStream',
    actions: [
      'dynamodb:DescribeStream',
      'dynamodb:GetRecords',
      'dynamodb:GetShardIterator',
      'dynamodb:ListStreams',
    ],
    resources: [memberStreamArn],
  }),
);
// The member-data stack owns the table and its stream, so the mapping is created
// by hand with the stream ARN (not a Table construct) and filtered to what matters.
// Branch deployments only, like the other side effects: a personal sandbox must not
// listen to the live member stream.
if (sideEffectsEnabled) {
  new CfnEventSourceMapping(walletStack, 'MemberDataStreamToWalletUpdater', {
    functionName: updaterFn.functionName,
    eventSourceArn: memberStreamArn,
    startingPosition: StartingPosition.LATEST,
    batchSize: 25,
    maximumBatchingWindowInSeconds: 30,
    maximumRetryAttempts: 2,
    bisectBatchOnFunctionError: true,
    // Inserts, updates and deletes: removing a dues-year row changes (or voids) the card.
    filterCriteria: {
      filters: [{ pattern: JSON.stringify({ eventName: ['INSERT', 'MODIFY', 'REMOVE'] }) }],
    },
  });
}

// Wallet issuance and updates use the shared production Apple/Google credentials,
// so, like the other side effects, they only run in branch deployments. The daily
// schedule can't be conditional, so the updater/service check this flag instead.
backend.walletService.addEnvironment('WALLET_ENABLED', String(sideEffectsEnabled));
backend.walletUpdater.addEnvironment('WALLET_ENABLED', String(sideEffectsEnabled));

// The URL is passed to the API function so it can build download links (branch only;
// without it the API reports that wallet cards are unavailable).
if (sideEffectsEnabled) {
  backend.registrationApi.addEnvironment('WALLET_SERVICE_URL', walletUrl.url);
}
backend.registrationApi.addEnvironment('WALLET_LINK_SECRET_ARN', walletLinkKey.secretArn);
walletLinkKey.grantRead(lambda);
