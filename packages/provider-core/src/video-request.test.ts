import { describe, expect, it } from 'vitest';
import { firstVideoField, videoDurationSeconds } from './video-request.js';

describe('firstVideoField', () => {
  it('returns the first non-empty string among the fields, in their order', () => {
    expect(firstVideoField({ image_url: 'https://a/2.png', start_image_url: 'https://a/1.png' }, ['start_image_url', 'image_url'])).toBe('https://a/1.png');
    expect(firstVideoField({ start_image_url: '', image_url: 'https://a/2.png' }, ['start_image_url', 'image_url'])).toBe('https://a/2.png');
    expect(firstVideoField({ start_image_url: 7 }, ['start_image_url'])).toBeUndefined();
  });
});

describe('videoDurationSeconds', () => {
  it('reads a number, "5" or "5s"', () => {
    expect(videoDurationSeconds(5)).toBe(5);
    expect(videoDurationSeconds('5')).toBe(5);
    expect(videoDurationSeconds(' 10s ')).toBe(10);
  });

  it.each([undefined, null, 0, -1, 2.5, '2.5', 'auto', ''])('is undefined for %j', (value) => {
    expect(videoDurationSeconds(value)).toBeUndefined();
  });
});
