import { defineFunction } from '@aws-amplify/backend';

/**
 * Daily refresh of the mDL issuer trust list (the `trust/iaca-roots` secret)
 * from AAMVA's VICAL. See ./handler.ts; IAM and the write switch are wired in
 * ../../backend.ts.
 */
export const walletTrustRefresher = defineFunction({
  name: 'wallet-trust-refresher',
  entry: './handler.ts',
  // AAMVA reissues the list daily; checking once a day keeps us within a day of it.
  schedule: '0 12 * * ? *',
  runtime: 22,
  timeoutSeconds: 60,
  memoryMB: 256,
});
