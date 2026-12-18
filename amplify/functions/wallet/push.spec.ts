import { describe, expect, it } from 'vitest';
import { classifyApnsResponse } from './push';

describe('classifyApnsResponse', () => {
  it('treats 200 as sent and 410 as gone', () => {
    expect(classifyApnsResponse(200, '')).toBe('sent');
    expect(classifyApnsResponse(410, '{"reason":"Unregistered"}')).toBe('gone');
  });

  it('treats a 400 BadDeviceToken as gone so the registration is dropped', () => {
    expect(classifyApnsResponse(400, '{"reason":"BadDeviceToken"}')).toBe('gone');
  });

  it('keeps other failures retryable', () => {
    expect(classifyApnsResponse(400, '{"reason":"PayloadEmpty"}')).toBe('failed');
    expect(classifyApnsResponse(400, 'not json')).toBe('failed');
    expect(classifyApnsResponse(429, '{"reason":"TooManyRequests"}')).toBe('failed');
    expect(classifyApnsResponse(500, '')).toBe('failed');
    expect(classifyApnsResponse(0, '')).toBe('failed');
  });
});
