import { describe, expect, it } from 'vitest';
import { detectRequestServiceApiProtocol, selectTargetProtocolForRequest } from '../src/detect.js';
import { dataServiceDelivered, dataServicePath, dataServiceRoute, isDataRelayRefusal, isReplayableDataMethod, splitDataServicePath, withDataService } from '../src/data-service.js';
import { requestService } from '../src/native-video.js';

const body = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe('data service requests', () => {
  it('detects /v1/data/<service>/ as http-402', () => {
    expect(detectRequestServiceApiProtocol({ path: '/v1/data/flights/search', headers: {} })).toBe('http-402');
    expect(detectRequestServiceApiProtocol({ path: '/v1/data/flights', headers: {} })).toBe('http-402');
    expect(detectRequestServiceApiProtocol({ path: '/v1/database', headers: {} })).toBeNull();
  });

  it('serves data only on data services, never through a chat fallback', () => {
    expect(selectTargetProtocolForRequest('http-402', ['http-402'])).toEqual({ targetProtocol: 'http-402', requiresTransform: false });
    expect(selectTargetProtocolForRequest('http-402', ['openai-chat-completions'])).toBeNull();
    expect(selectTargetProtocolForRequest('openai-chat-completions', ['http-402'])).toBeNull();
  });

  it('names the service in the path and keeps the API path unchanged', () => {
    expect(dataServiceRoute({ path: '/v1/data/flights/api/v1/search?limit=5' }))
      .toEqual({ protocol: 'http-402', service: 'flights', operationPath: '/api/v1/search?limit=5', remainder: '/api/v1/search?limit=5' });
    expect(dataServiceRoute({ path: '/v1/data/chain%20state/blocks/latest' }))
      .toEqual({ protocol: 'http-402', service: 'chain state', operationPath: '/blocks/latest', remainder: '/blocks/latest' });
    expect(dataServiceRoute({ path: '/v1/data/' })).toBeNull();
    expect(dataServiceRoute({ path: '/v1/data/%E0%A4%A/x' })).toBeNull();
    expect(dataServiceRoute({ path: '/v1/chat/completions' })).toBeNull();
  });

  it('reserves no path under the service: its root and any document path are the API\'s own', () => {
    expect(dataServiceRoute({ path: '/v1/data/flights' })?.operationPath).toBe('/');
    expect(dataServiceRoute({ path: '/v1/data/flights/' })?.operationPath).toBe('/');
    expect(dataServiceRoute({ path: '/v1/data/flights?q=1' })?.operationPath).toBe('/?q=1');
    expect(dataServiceRoute({ path: '/v1/data/flights/openapi.json' })?.operationPath).toBe('/openapi.json');
  });

  it('formats a parsed route with another service, keeping a bare service, a trailing slash and a query apart', () => {
    for (const [path, expected] of [
      ['/v1/data/flights', '/v1/data/air%20fares'],
      ['/v1/data/flights/', '/v1/data/air%20fares/'],
      ['/v1/data/flights?q=1', '/v1/data/air%20fares?q=1'],
      ['/v1/data/0xabc%40flights/orders/1', '/v1/data/air%20fares/orders/1'],
    ] as const) {
      expect(dataServicePath(dataServiceRoute({ path })!, 'air fares')).toBe(expected);
    }
  });

  it('reads the requested service from the path, ignoring any model in the body', () => {
    const request = {
      requestId: 'r', method: 'POST', path: '/v1/data/flights/search',
      headers: { 'content-type': 'application/json' }, body: body({ model: 'something-else', from: 'TLV' }),
    };
    expect(requestService(request)).toBe('flights');
  });

  it('renames the service in the path without touching the API path', () => {
    expect(withDataService({ path: '/v1/data/alias/search?q=1' }, 'flights')?.path).toBe('/v1/data/flights/search?q=1');
    expect(withDataService({ path: '/v1/data/alias' }, 'flights')?.path).toBe('/v1/data/flights');
    // A trailing slash and a query right after the service stay as sent.
    expect(withDataService({ path: '/v1/data/alias/' }, 'flights')?.path).toBe('/v1/data/flights/');
    expect(withDataService({ path: '/v1/data/alias?q=1' }, 'flights')?.path).toBe('/v1/data/flights?q=1');
    expect(withDataService({ path: '/v1/data/%E0%A4%A/x' }, 'flights')).toBeNull();
    expect(withDataService({ path: '/v1/chat/completions' }, 'flights')).toBeNull();
  });

  it('counts a 2xx answer with a body as delivered and nothing else', () => {
    expect(dataServiceDelivered({ statusCode: 200, body: body({ rows: [] }) }, 'GET')).toBe(true);
    expect(dataServiceDelivered({ statusCode: 201, body: body({ id: 7 }) }, 'post')).toBe(true);
    expect(dataServiceDelivered({ statusCode: 204, body: new Uint8Array() }, 'DELETE')).toBe(false);
    expect(dataServiceDelivered({ statusCode: 400, body: body({ error: 'bad input' }) }, 'POST')).toBe(false);
    // The API's own 402 (the seller did not pay it) is an error like any other: free.
    expect(dataServiceDelivered({ statusCode: 402, body: body({ x402Version: 2, accepts: [] }) }, 'GET')).toBe(false);
    expect(dataServiceDelivered({ statusCode: 502, body: body({ error: 'upstream' }) }, 'GET')).toBe(false);
  });

  it('counts no answer HTTP delivers without a body as delivered, whatever bytes a provider handed over', () => {
    expect(dataServiceDelivered({ statusCode: 200, body: body({ rows: [] }) }, 'HEAD')).toBe(false);
    expect(dataServiceDelivered({ statusCode: 200, body: body({ rows: [] }) }, 'head')).toBe(false);
    expect(dataServiceDelivered({ statusCode: 204, body: body({ rows: [] }) }, 'DELETE')).toBe(false);
    expect(dataServiceDelivered({ statusCode: 205, body: body({ rows: [] }) }, 'POST')).toBe(false);
  });
});

describe('isDataRelayRefusal', () => {
  const refusal = (code: unknown) => body({ error: { code, message: 'x' } });
  it("reads the seller's own unmarked 502 by its code", () => {
    expect(isDataRelayRefusal({ statusCode: 502, headers: { 'content-type': 'application/json' }, body: refusal('data_response_too_large') })).toBe(true);
    expect(isDataRelayRefusal({ statusCode: 502, headers: {}, body: refusal('data_response_undecodable') })).toBe(true);
  });
  it("never reads the provider's own answer, another status, another code or a body that is not JSON as one", () => {
    expect(isDataRelayRefusal({ statusCode: 502, headers: { 'x-antseed-data-response': 'provider' }, body: refusal('data_response_too_large') })).toBe(false);
    expect(isDataRelayRefusal({ statusCode: 500, headers: {}, body: refusal('data_response_too_large') })).toBe(false);
    expect(isDataRelayRefusal({ statusCode: 502, headers: {}, body: refusal('bad_gateway') })).toBe(false);
    expect(isDataRelayRefusal({ statusCode: 502, headers: {}, body: new TextEncoder().encode('<html>') })).toBe(false);
  });
});

describe('the data path split and replay rule shared with the relay', () => {
  it('splits a data path untrimmed, and tells a malformed one from a non-data path', () => {
    expect(splitDataServicePath('/v1/data/%20flights%20/search?q=1')).toEqual({ service: ' flights ', remainder: '/search?q=1' });
    expect(splitDataServicePath('/V1/DATA/flights')).toEqual({ service: 'flights', remainder: '' });
    expect(splitDataServicePath('/v1/chat/completions')).toBeNull();
    expect(splitDataServicePath('/v1/data//search')).toBeUndefined();
    expect(splitDataServicePath('/v1/data/%E0%A4%A/search')).toBeUndefined();
    // The route trims, and names no service for a blank one.
    expect(dataServiceRoute({ path: '/v1/data/%20flights%20/search' })?.service).toBe('flights');
    expect(dataServiceRoute({ path: '/v1/data/%20/search' })).toBeNull();
  });

  it('replays only methods that change nothing, whatever their case', () => {
    for (const method of ['GET', 'head', 'Options']) expect(isReplayableDataMethod(method)).toBe(true);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'TRACE']) expect(isReplayableDataMethod(method)).toBe(false);
  });
});
