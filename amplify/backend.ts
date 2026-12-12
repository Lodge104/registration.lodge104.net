import { defineBackend } from '@aws-amplify/backend';
import { RemovalPolicy, Stack } from 'aws-cdk-lib';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import {
  CfnEventSourceMapping,
  FunctionUrlAuthType,
  StartingPosition,
} from 'aws-cdk-lib/aws-lambda';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { CfnWebACL, CfnWebACLAssociation } from 'aws-cdk-lib/aws-wafv2';
import { data } from './data/resource';
import { registrationApi } from './functions/registration-api/resource';
import { walletService, walletUpdater } from './functions/wallet/resource';
import { walletTrustRefresher } from './functions/wallet-trust/resource';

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
  walletTrustRefresher,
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

// Wallet mobile-ID feature flags, one per wallet. Defaults: Apple on, Google and
// Samsung off. Override any of them by setting WALLET_APPLE_ENABLED,
// WALLET_GOOGLE_ENABLED or WALLET_SAMSUNG_ENABLED to "true" or "false" in the
// Amplify console (Hosting > Environment variables) and redeploying.
const walletFlagDefaults: Record<string, boolean> = {
  WALLET_APPLE_ENABLED: true,
  WALLET_GOOGLE_ENABLED: false,
  WALLET_SAMSUNG_ENABLED: false,
};
for (const [flag, fallback] of Object.entries(walletFlagDefaults)) {
  const value = process.env[flag] ?? String(fallback);
  backend.registrationApi.addEnvironment(flag, value === 'true' ? 'true' : 'false');
}

// Wallet mobile-ID secrets (created empty by terraform/wallet-id, filled in by
// hand). Read-only, and only the ones this function uses: the reader
// certificate/key per wallet, the issuer trust roots and the request-state key.
lambda.addToRolePolicy(
  new PolicyStatement({
    sid: 'ReadWalletIdSecrets',
    actions: ['secretsmanager:GetSecretValue'],
    resources: [
      'apple/reader-certificate',
      'apple/reader-private-key',
      'trust/iaca-roots',
      'request-state-key',
    ].map(
      (name) =>
        `arn:aws:secretsmanager:${region}:${account}:secret:lodge104/registration/wallet-id/${name}-*`,
    ),
  }),
);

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
// Issuer trust-list refresher: daily, reads AAMVA's signed VICAL and rewrites the
// `trust/iaca-roots` secret. It can touch only that one secret, and only branch
// deployments may write (a personal sandbox must not change the live trust list).
// ---------------------------------------------------------------------------
const trustRefresherFn = backend.walletTrustRefresher.resources.lambda;
trustRefresherFn.addToRolePolicy(
  new PolicyStatement({
    sid: 'RefreshIssuerTrustList',
    actions: ['secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue'],
    resources: [
      `arn:aws:secretsmanager:${region}:${account}:secret:lodge104/registration/wallet-id/trust/iaca-roots-*`,
    ],
  }),
);
backend.walletTrustRefresher.addEnvironment('WRITE_ENABLED', String(sideEffectsEnabled));
backend.walletTrustRefresher.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 1;

// ---------------------------------------------------------------------------
// Abuse controls
// ---------------------------------------------------------------------------

// Cap concurrent executions so a flood can't exhaust DynamoDB read capacity or
// hammer LodgeMaster. Excess requests are throttled rather than queued.
backend.registrationApi.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 10;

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
      action: { block: {} },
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
    // Only inserts/updates (deletes can't change a card), keeping cost and noise low.
    filterCriteria: { filters: [{ pattern: JSON.stringify({ eventName: ['INSERT', 'MODIFY'] }) }] },
  });
}

// The URL is passed to the API function so it can build download links.
backend.registrationApi.addEnvironment('WALLET_SERVICE_URL', walletUrl.url);
backend.registrationApi.addEnvironment('WALLET_LINK_SECRET_ARN', walletLinkKey.secretArn);
walletLinkKey.grantRead(lambda);
