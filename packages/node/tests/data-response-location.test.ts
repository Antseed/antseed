import { describe, expect, it } from 'vitest';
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
