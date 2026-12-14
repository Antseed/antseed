import { describe, expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
import { exposedDataResponse } from '../src/utils/data-response.js';

const created = (location: string) => ({
  requestId: 'r1', statusCode: 201,
  headers: { 'content-type': 'application/json', Location: location },
  body: new TextEncoder().encode('{"id":1}'),
});

describe("a data answer's Location", () => {
  it.each([
    '/orders/1',
    '/orders/1?expand=items',
    '/airports/S%C3%A3o%20Paulo',
    '/',
  ])('relays the base-relative path %s', async (location) => {
    const { kind, response } = await exposedDataResponse(created(location));
    expect(kind).toBe('provider');
    expect(response.headers['Location']).toBe(location);
  });

  it.each([
    ['an absolute URL', 'https://api.example.com/orders/1'],
    ['a scheme-relative URL', '//evil.example/orders/1'],
    ['a relative reference', 'orders/1'],
    ['a dot segment', '/orders/../admin'],
    ['an encoded slash', '/orders/a%2Fb'],
    ['an encoded semicolon', '/orders/1%3Badmin'],
    ['a path parameter', '/orders/1;admin'],
    ['a backslash', '/\\evil.example/x'],
    ['an empty segment', '/orders//1'],
  ])('drops %s', async (_name, location) => {
    const { kind, response } = await exposedDataResponse(created(location));
    expect(kind).toBe('provider');
    expect(Object.keys(response.headers).map((name) => name.toLowerCase())).not.toContain('location');
    expect(response.headers['content-type']).toBe('application/json');
  });
});

describe("a data answer's content coding", () => {
  const json = new TextEncoder().encode(JSON.stringify({ flights: [1, 2, 3] }));
  const gzipped = new Uint8Array(gzipSync(json));

  it("decodes a gzip answer and drops its Content-Encoding", async () => {
    const { kind, response } = await exposedDataResponse({ requestId: 'r1', statusCode: 200, headers: { 'content-type': 'application/json', 'Content-Encoding': 'gzip' }, body: gzipped });
    expect(kind).toBe('provider');
    expect(response.headers['Content-Encoding']).toBeUndefined();
    expect(Buffer.from(response.body)).toEqual(Buffer.from(json));
  });

  it('relays a gzip answer the API marked no-transform as it was sent', async () => {
    const headers = { 'content-type': 'application/json', 'Content-Encoding': 'gzip', 'Cache-Control': 'private, No-Transform' };
    const { kind, response } = await exposedDataResponse({ requestId: 'r1', statusCode: 200, headers, body: gzipped });
    expect(kind).toBe('provider');
    expect(response.headers['Content-Encoding']).toBe('gzip');
    expect(Buffer.from(response.body)).toEqual(Buffer.from(gzipped));
  });

  it("keeps a bodyless answer's Content-Encoding: a HEAD's describes the GET's body", async () => {
    const { kind, response } = await exposedDataResponse({ requestId: 'r1', statusCode: 200, headers: { 'content-type': 'application/json', 'Content-Encoding': 'gzip' }, body: new Uint8Array() });
    expect(kind).toBe('provider');
    expect(response.headers['Content-Encoding']).toBe('gzip');
  });

  it('drops an identity Content-Encoding', async () => {
    const { response } = await exposedDataResponse({ requestId: 'r1', statusCode: 200, headers: { 'Content-Encoding': 'identity' }, body: json });
    expect(response.headers['Content-Encoding']).toBeUndefined();
  });
});
