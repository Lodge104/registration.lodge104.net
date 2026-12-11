import { connect } from 'node:http2';

/**
 * Tells an iPhone/Apple Watch that a pass changed, so it asks our web service
 * for the new version. Apple's push service authenticates with the same
 * Pass Type ID certificate that signs the passes; the payload is an empty
 * JSON object and the topic is the Pass Type ID.
 */

export type PushResult = 'sent' | 'gone' | 'failed';

const APNS_HOST = 'https://api.push.apple.com';

/**
 * Sends one push per device token over a single HTTP/2 connection.
 * 'gone' means Apple says the token is no longer valid (the pass was removed),
 * so its registration should be deleted.
 */
export async function sendApplePushes(
  creds: { signerCert: string; signerKey: string },
  topic: string,
  pushTokens: string[],
  timeoutMs = 8000,
): Promise<Map<string, PushResult>> {
  const results = new Map<string, PushResult>();
  if (pushTokens.length === 0) return results;

  const session = connect(APNS_HOST, { cert: creds.signerCert, key: creds.signerKey });
  // A dead connection should fail the pending requests, not crash the process.
  session.on('error', () => undefined);
  try {
    await Promise.all(
      pushTokens.map(
        (token) =>
          new Promise<void>((resolve) => {
            const done = (r: PushResult) => {
              results.set(token, r);
              resolve();
            };
            try {
              const req = session.request({
                ':method': 'POST',
                ':path': `/3/device/${token}`,
                'apns-topic': topic,
              });
              let status = 0;
              req.setTimeout(timeoutMs, () => {
                req.close();
                done('failed');
              });
              req.on('response', (headers) => {
                status = Number(headers[':status']);
              });
              req.on('error', () => done('failed'));
              req.on('close', () => {
                if (results.has(token)) return;
                // 410: unregistered. 400 with BadDeviceToken is treated the same.
                done(status === 200 ? 'sent' : status === 410 ? 'gone' : 'failed');
              });
              req.setEncoding('utf8');
              req.on('data', () => undefined); // drain the (small) JSON error body
              req.end('{}');
            } catch {
              done('failed');
            }
          }),
      ),
    );
  } finally {
    session.close();
  }
  return results;
}
