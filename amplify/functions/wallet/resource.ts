import { defineFunction } from '@aws-amplify/backend';

/**
 * Wallet membership cards. Two functions share this code:
 *   - walletService: the public HTTPS endpoint (Lambda Function URL) that
 *     serves passes and answers Apple's device-update protocol.
 *   - walletUpdater: keeps issued passes current (member_data stream + daily sweep).
 * Infrastructure around them (table, URL, schedule, stream, IAM) is wired in
 * ../../backend.ts.
 */
export const walletService = defineFunction({
  name: 'wallet-service',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 15,
  memoryMB: 512,
  environment: {
    MEMBER_DATA_TABLE_NAME: 'lodge104-member_data',
  },
});

export const walletUpdater = defineFunction({
  name: 'wallet-updater',
  entry: './updater.ts',
  // The sweep of every issued pass is resumable (checkpointed; see sweep.ts), so it
  // runs hourly: the first run after midnight lodge time (05:10 UTC) starts the day's
  // sweep, later runs continue it if needed, and once it is done they do nothing.
  schedule: '10 * * * ? *',
  runtime: 22,
  timeoutSeconds: 120,
  memoryMB: 512,
  environment: {
    MEMBER_DATA_TABLE_NAME: 'lodge104-member_data',
  },
});
