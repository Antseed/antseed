import { describe, it, expect } from 'vitest';
import {
  httpResponseLayout,
  inspectHttpResponseHeaders,
  encodeHttpRequest,
  encodeHttpRequestPrefix,
  decodeHttpRequest,
  encodeHttpResponse,
  encodeHttpResponsePrefix,
  decodeHttpResponse,
  encodeHttpResponseChunk,
  decodeHttpResponseChunk,
  encodeHttpRequestChunk,
  decodeHttpRequestChunk,
} from './request-codec.js';

describe('http payload codec', () => {
  it('round-trips a request with headers, unicode path, and body', () => {
    const request = {
      requestId: 'req-1',
      method: 'POST',
      path: '/v1/messages?q=café',
      headers: { 'Content-Type': 'application/json', 'x-antseed-provider': 'anthropic' },
      body: new TextEncoder().encode('{"model":"m","messages":[]}'),
    };
    const decoded = decodeHttpRequest(encodeHttpRequest(request));
    expect(decoded).toEqual(request);
  });

  it('round-trips a response', () => {
    const response = {
      requestId: 'req-2',
      statusCode: 402,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode('{"error":"payment_required"}'),
    };
    expect(decodeHttpResponse(encodeHttpResponse(response))).toEqual(response);
  });

  it('encodes a response prefix followed by body bytes', () => {
    const response = {
      requestId: 'req-prefix',
      statusCode: 200,
      headers: { 'content-type': 'video/mp4' },
      body: new Uint8Array([1, 2, 3]),
    };
    const prefix = encodeHttpResponsePrefix(response, response.body.length);
    expect(new Uint8Array([...prefix, ...response.body])).toEqual(encodeHttpResponse(response));
    expect(() => encodeHttpResponsePrefix(response, 2 ** 32)).toThrow(RangeError);
  });

  it('encodes a request prefix followed by body bytes', () => {
    const request = {
      requestId: 'req-prefix',
      method: 'POST',
      path: '/v1/messages?q=café',
      headers: { 'content-type': 'application/json' },
      body: new Uint8Array([1, 2, 3]),
    };
    const prefix = encodeHttpRequestPrefix(request, request.body.length);
    expect(new Uint8Array([...prefix, ...request.body])).toEqual(encodeHttpRequest(request));
    expect(() => encodeHttpRequestPrefix(request, 2 ** 32)).toThrow(RangeError);
  });

  it('round-trips response and request chunks', () => {
    const chunk = { requestId: 'req-3', done: false, data: new TextEncoder().encode('data: x\n\n') };
    expect(decodeHttpResponseChunk(encodeHttpResponseChunk(chunk))).toEqual(chunk);
    const done = { requestId: 'req-3', done: true, data: new Uint8Array(0) };
    expect(decodeHttpRequestChunk(encodeHttpRequestChunk(done))).toEqual(done);
  });
});

describe('inspectHttpResponseHeaders', () => {
  const layout = (headers: Record<string, string>) => httpResponseLayout({ requestId: 'r', headers });
  it('passes every header field the codec\'s two-byte lengths carry, up to the last byte', () => {
    expect(inspectHttpResponseHeaders(layout({ a: 'x'.repeat(0xffff), ['k'.repeat(0xffff)]: 'v' }))).toBeNull();
  });
  it('reports a header name or value one byte too long, measured in UTF-8', () => {
    expect(inspectHttpResponseHeaders(layout({ a: 'x'.repeat(0x10000) }))).toBe('header-too-long');
    expect(inspectHttpResponseHeaders(layout({ ['k'.repeat(0x10000)]: 'v' }))).toBe('header-too-long');
    expect(inspectHttpResponseHeaders(layout({ a: '\u00e9'.repeat(0x8000) }))).toBe('header-too-long');
  });
  it('reports more headers than the count field holds', () => {
    expect(inspectHttpResponseHeaders({ headers: Array.from({ length: 0x10000 }, () => ({ key: new Uint8Array(1), val: new Uint8Array(1) })) })).toBe('too-many-headers');
    expect(inspectHttpResponseHeaders({ headers: Array.from({ length: 0xffff }, () => ({ key: new Uint8Array(1), val: new Uint8Array(1) })) })).toBeNull();
  });
});
