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
 * 200 is delivered; 410 means the token is unregistered; a 400 whose reason is
 * BadDeviceToken means it was never valid (both mean the registration should go).
 * Anything else is treated as a transient failure to retry.
 */
export function classifyApnsResponse(status: number, body: string): PushResult {
  if (status === 200) return 'sent';
  if (status === 410) return 'gone';
  if (status === 400) {
    try {
      if ((JSON.parse(body) as { reason?: unknown }).reason === 'BadDeviceToken') return 'gone';
    } catch {
      // not JSON: fall through
    }
  }
  return 'failed';
}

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
              let body = '';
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
                done(classifyApnsResponse(status, body));
              });
              req.setEncoding('utf8');
              req.on('data', (chunk: string) => {
                if (body.length < 1024) body += chunk; // the JSON error body is tiny
              });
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
