import { describe, expect, it } from 'vitest';
import { formatRpcErrorForLog, replaceHttpUrls } from '../src/payments/rpc-error-log.js';

describe('formatRpcErrorForLog', () => {
  it('redacts a whole URL, past an apostrophe in its path', () => {
    const error = new Error(`server response 404 (info={ "requestUrl": "https://rpc.example.test/o'brien/example-key?token=example-token" })`);
    const formatted = formatRpcErrorForLog(error);
    expect(formatted).toBe('server response 404 (info={ "requestUrl": "[redacted RPC URL]" })');
    expect(formatted).not.toContain('example-key');
    expect(formatted).not.toContain('example-token');
  });

  it('stops a URL at a space, double quote or angle bracket', () => {
    expect(replaceHttpUrls('a https://one.example.test/x b <https://two.example.test/y>', () => 'URL')).toBe('a URL b <URL>');
  });
});
