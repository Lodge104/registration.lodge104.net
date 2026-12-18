import { describe, expect, it, vi } from 'vitest';
import { ServerBusyError, isBusy, withRetry } from './api.service';

const noSleep = () => Promise.resolve();

describe('isBusy', () => {
  it('recognises a throttled Lambda resolver and rate limits', () => {
    expect(isBusy([{ errorType: 'Lambda:IllegalArgument', message: 'x' }])).toBe(true);
    expect(isBusy([{ message: 'Rate Exceeded.' }])).toBe(true);
    expect(isBusy(new Error('Request failed with status code 429'))).toBe(true);
    expect(isBusy(new ServerBusyError())).toBe(true);
  });

  it('does not treat other failures as busy', () => {
    expect(isBusy([{ errorType: 'Unauthorized', message: 'Not authorized' }])).toBe(false);
    expect(isBusy(new Error('Network error'))).toBe(false);
    expect(isBusy(null)).toBe(false);
  });
});

describe('withRetry', () => {
  it('retries while busy, then returns the result', async () => {
    const run = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new ServerBusyError())
      .mockRejectedValueOnce(new ServerBusyError())
      .mockResolvedValueOnce('ok');
    await expect(withRetry(run, [1, 1, 1], noSleep)).resolves.toBe('ok');
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('gives up with ServerBusyError after the last retry', async () => {
    const run = vi.fn<() => Promise<string>>().mockRejectedValue(new Error('Rate exceeded'));
    await expect(withRetry(run, [1, 1], noSleep)).rejects.toBeInstanceOf(ServerBusyError);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('does not retry other errors', async () => {
    const err = new Error('Not authorized');
    const run = vi.fn<() => Promise<string>>().mockRejectedValue(err);
    await expect(withRetry(run, [1, 1], noSleep)).rejects.toBe(err);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
