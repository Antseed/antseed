import { describe, expect, it } from 'vitest';
import { firstVideoField, isSecureVideoBaseUrl, videoProviderBaseUrl, videoProviderServices, videoUrlList } from './video-request.js';

describe('firstVideoField', () => {
  it('returns the first non-empty string among the fields, in their order', () => {
    expect(firstVideoField({ image_url: 'https://a/2.png', start_image_url: 'https://a/1.png' }, ['start_image_url', 'image_url'])).toBe('https://a/1.png');
    expect(firstVideoField({ start_image_url: '', image_url: 'https://a/2.png' }, ['start_image_url', 'image_url'])).toBe('https://a/2.png');
    expect(firstVideoField({ start_image_url: 7 }, ['start_image_url'])).toBeUndefined();
  });
});

describe('videoUrlList', () => {
  it('keeps the non-empty strings of a list', () => {
    expect(videoUrlList(['https://a/1.png', '', 7, null, 'https://a/2.png'])).toEqual(['https://a/1.png', 'https://a/2.png']);
    expect(videoUrlList('https://a/1.png')).toEqual([]);
  });
});

describe('videoProviderBaseUrl', () => {
  it('uses the configured URL or the default, without a trailing slash', () => {
    expect(videoProviderBaseUrl(' https://up.example/ ', 'https://default.example', 'X_BASE_URL')).toBe('https://up.example');
    expect(videoProviderBaseUrl(undefined, 'https://default.example', 'X_BASE_URL')).toBe('https://default.example');
  });

  it.each(['https://user:pass@up.example', 'https://up.example?x=1', 'https://up.example#a', 'https://up.example/?', 'https://up.example/#', 'ftp://up.example'])('refuses %s', (value) => {
    expect(() => videoProviderBaseUrl(value, 'https://default.example', 'X_BASE_URL')).toThrow('X_BASE_URL must be an HTTP(S) URL');
  });
});

describe('isSecureVideoBaseUrl', () => {
  it.each(['https://up.example', 'https://up.example/v1/', 'http://localhost:8080', 'http://127.0.0.1'])('takes %s', (value) => {
    expect(isSecureVideoBaseUrl(value)).toBe(true);
  });

  it.each(['http://up.example', 'https://up.example?x=1', 'https://up.example#a', 'https://user:pass@up.example', 'ftp://up.example', 'not a url', ''])('refuses %s', (value) => {
    expect(isSecureVideoBaseUrl(value)).toBe(false);
  });
});

describe('videoProviderServices', () => {
  it('needs at least one service of a valid length', () => {
    expect(videoProviderServices('a, b')).toEqual(['a', 'b']);
    expect(() => videoProviderServices('')).toThrow('ANTSEED_ALLOWED_SERVICES is required');
    expect(() => videoProviderServices('x'.repeat(200))).toThrow('longer than');
  });
});
