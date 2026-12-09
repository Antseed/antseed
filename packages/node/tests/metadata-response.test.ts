import type { Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ConnectionManager } from '../src/p2p/connection-manager.js';

/** Answers one `GET /metadata` as if it came from `remoteAddress` and returns the raw response. */
function request(manager: ConnectionManager, remoteAddress: string): string {
  let response = '';
  const socket = { remoteAddress, end: (data: string) => { response = data; } } as unknown as Socket;
  manager['_sendHttpMetadataResponse'](socket, 'GET /metadata HTTP/1.1', false, undefined);
  return response;
}

const status = (response: string): string => response.split('\r\n', 1)[0]!.replace('HTTP/1.1 ', '');
const body = (response: string): string => response.slice(response.indexOf('\r\n\r\n') + 4);

describe('ConnectionManager metadata responses', () => {
  it('limits requests per address and tells the client when to retry', () => {
    const manager = new ConnectionManager(undefined, { metadataRequestsPerIpPerMinute: 2 });
    manager.setMetadataProvider(() => ({ peerId: 'p', signature: 's' }));

    expect(status(request(manager, '203.0.113.5'))).toBe('200 OK');
    expect(status(request(manager, '203.0.113.5'))).toBe('200 OK');
    const throttled = request(manager, '203.0.113.5');
    expect(status(throttled)).toBe('429 Too Many Requests');
    expect(throttled).toMatch(/\r\nRetry-After: \d+\r\n/);

    expect(status(request(manager, '203.0.113.6'))).toBe('200 OK');
    for (let i = 0; i < 5; i++) expect(status(request(manager, '127.0.0.1'))).toBe('200 OK');
  });

  it('does not limit requests when the limit is 0', () => {
    const manager = new ConnectionManager(undefined, { metadataRequestsPerIpPerMinute: 0 });
    manager.setMetadataProvider(() => ({ peerId: 'p', signature: 's' }));
    for (let i = 0; i < 100; i++) expect(status(request(manager, '203.0.113.5'))).toBe('200 OK');
  });

  it('serves a re-signed metadata object, not the body cached for its old signature', () => {
    const manager = new ConnectionManager();
    const metadata = { peerId: 'p', timestamp: 1, signature: 'old' };
    manager.setMetadataProvider(() => metadata);

    expect(JSON.parse(body(request(manager, '127.0.0.1')))).toEqual(metadata);
    metadata.timestamp = 2;
    metadata.signature = 'new';
    const response = request(manager, '127.0.0.1');
    expect(JSON.parse(body(response))).toEqual({ peerId: 'p', timestamp: 2, signature: 'new' });
    expect(response).toContain(`Content-Length: ${Buffer.byteLength(body(response))}\r\n`);
  });

  it('does not count a 503 before metadata is ready against the limit', () => {
    const manager = new ConnectionManager(undefined, { metadataRequestsPerIpPerMinute: 1 });
    expect(status(request(manager, '203.0.113.5'))).toBe('503 Service Unavailable');
    manager.setMetadataProvider(() => ({ peerId: 'p', signature: 's' }));
    expect(status(request(manager, '203.0.113.5'))).toBe('200 OK');
    expect(status(request(manager, '203.0.113.5'))).toBe('429 Too Many Requests');
  });

  it('answers 503 while there is no metadata', () => {
    const manager = new ConnectionManager();
    expect(status(request(manager, '127.0.0.1'))).toBe('503 Service Unavailable');
    manager.setMetadataProvider(() => null);
    expect(status(request(manager, '127.0.0.1'))).toBe('503 Service Unavailable');
  });
});
