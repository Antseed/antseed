import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import type { SerializedHttpRequest, SerializedHttpResponse } from '@antseed/node';
import { HttpRelay, type RelayConfig } from './http-relay.js';
import { rawHttpFetch } from './raw-http-fetch.js';
import { BaseProvider } from './base-provider.js';

/** What the API received for one call. */
interface Received { method: string; url: string; headers: IncomingHttpHeaders; body: Buffer }

/** A data API on a local port: each call is answered by the handler for its path. */
const routes = new Map<string, (res: ServerResponse) => void>();
const received: Received[] = [];
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      const handler = routes.get(new URL(req.url!, 'http://local').pathname);
      if (handler) handler(res);
      else res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function relayFor(overrides: Partial<RelayConfig> = {}) {
  const responses: SerializedHttpResponse[] = [];
  const relay = new HttpRelay({
    baseUrl, authHeaderName: 'x-api-key', authHeaderValue: 'sk-test', maxConcurrency: 2, allowedServices: ['flights'], ...overrides,
  }, { onResponse: (res) => responses.push(res) });
  const send = async (request: Partial<SerializedHttpRequest>) => {
    received.length = 0;
    responses.length = 0;
    await relay.handleRequest({ requestId: 'r1', method: 'GET', path: '/v1/data/flights/search', headers: {}, body: new Uint8Array(), ...request });
    return responses[0]!;
  };
  return send;
}

const raw = new TextEncoder().encode(JSON.stringify({ flights: Array.from({ length: 50 }, (_, i) => ({ id: i })) }));
const gzipped = gzipSync(raw);

describe('HttpRelay data calls on the wire', () => {
  it("relays a data answer's bytes as the API encoded them, with its Content-Encoding, and asks for no coding", async () => {
    routes.set('/v2/search', (res) => res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end(gzipped));
    const answer = await relayFor()({});
    expect(answer.statusCode).toBe(200);
    expect(answer.headers['content-encoding']).toBe('gzip');
    expect(Buffer.from(answer.body)).toEqual(gzipped);
    expect(received[0]!.headers['accept-encoding']).toBeUndefined();
  });

  it('relays an encoded range as the API cut it: the bytes of the range, its Content-Range and Content-Encoding', async () => {
    const range = gzipped.subarray(0, 10);
    routes.set('/v2/export', (res) => res.writeHead(206, {
      'content-type': 'application/json', 'content-encoding': 'gzip', 'content-range': `bytes 0-9/${gzipped.length}`,
    }).end(range));
    const answer = await relayFor()({ path: '/v1/data/flights/export', headers: { range: 'bytes=0-9' } });
    expect(answer.statusCode).toBe(206);
    expect(answer.headers['content-encoding']).toBe('gzip');
    expect(answer.headers['content-range']).toBe(`bytes 0-9/${gzipped.length}`);
    expect(Buffer.from(answer.body)).toEqual(range);
    expect(received[0]!.headers['range']).toBe('bytes=0-9');
  });

  it("sends a data GET's body as the buyer sent it, and an empty one as none", async () => {
    routes.set('/v2/search', (res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'));
    const send = relayFor();
    const body = new TextEncoder().encode('{"query":{"match":{"to":"TLV"}}}');
    expect((await send({ headers: { 'content-type': 'application/json' }, body })).statusCode).toBe(200);
    expect(received[0]!.method).toBe('GET');
    expect(received[0]!.body.toString()).toBe('{"query":{"match":{"to":"TLV"}}}');
    expect(received[0]!.headers['content-length']).toBe(String(body.byteLength));

    expect((await send({})).statusCode).toBe(200);
    expect(received[0]!.body).toHaveLength(0);
    expect(received[0]!.headers['content-length']).toBeUndefined();
    expect(received[0]!.headers['transfer-encoding']).toBeUndefined();
  });

  it("returns a data API's redirect as its answer and never follows it", async () => {
    routes.set('/v2/orders', (res) => res.writeHead(303, { location: `${baseUrl}orders/7` }).end());
    routes.set('/v2/orders/7', (res) => res.writeHead(200).end('{}'));
    const answer = await relayFor({ redirect: 'follow' })({ method: 'POST', path: '/v1/data/flights/orders', body: new TextEncoder().encode('{}') });
    expect([answer.statusCode, answer.headers['location']]).toEqual([303, '/orders/7']);
    expect(received.map((call) => call.url)).toEqual(['/v2/orders']);
  });

  it('answers a HEAD and a 204 with no body', async () => {
    routes.set('/v2/search', (res) => res.writeHead(200, { 'content-type': 'application/json', 'content-length': '2' }).end('{}'));
    routes.set('/v2/orders/7', (res) => res.writeHead(204).end());
    const send = relayFor();
    const head = await send({ method: 'HEAD' });
    expect([head.statusCode, head.body.byteLength]).toEqual([200, 0]);
    const deleted = await send({ method: 'DELETE', path: '/v1/data/flights/orders/7' });
    expect([deleted.statusCode, deleted.body.byteLength]).toEqual([204, 0]);
  });

  it('refuses CONNECT, TRACE and TRACK before the API hears of the call or its credentials', async () => {
    routes.set('/v2/search', (res) => res.writeHead(200, { 'content-type': 'text/plain' }).end('echo'));
    const send = relayFor();
    for (const method of ['TRACE', 'track', 'CONNECT']) {
      const answer = await send({ method });
      expect(answer.statusCode).toBe(405);
      expect(received).toEqual([]);
    }
    const signal = new AbortController().signal;
    for (const method of ['TRACE', 'TRACK', 'connect']) {
      await expect(rawHttpFetch(`${baseUrl}search`, { method, headers: { 'x-api-key': 'sk-test' }, signal })).rejects.toThrow(TypeError);
    }
    expect(received).toEqual([]);
  });

  it('settles a call the API answers by switching protocols, or by closing before any answer, and frees its slot', async () => {
    routes.set('/v2/switch', (res) => {
      const socket = res.socket!;
      res.detachSocket(socket);
      socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n');
    });
    routes.set('/v2/hangup', (res) => res.socket!.destroy());
    const signal = new AbortController().signal;
    await expect(rawHttpFetch(`${baseUrl}switch`, { method: 'GET', headers: { connection: 'upgrade', upgrade: 'echo' }, signal })).rejects.toThrow(/switched protocols before answering/);
    await expect(rawHttpFetch(`${baseUrl}hangup`, { method: 'GET', headers: {}, signal })).rejects.toThrow();
    const send = relayFor({ maxConcurrency: 1 });
    const switched = await send({ path: '/v1/data/flights/switch', headers: { connection: 'upgrade', upgrade: 'echo' } });
    expect(switched.statusCode).toBe(502);
    const hungUp = await send({ path: '/v1/data/flights/hangup' });
    expect(hungUp.statusCode).toBe(502);
    routes.set('/v2/search', (res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'));
    expect((await send({})).statusCode).toBe(200);
  });

  it("answers a data call whole through BaseProvider, whatever Antseed header the API sent", async () => {
    routes.set('/v2/search', (res) => res.writeHead(200, {
      'content-type': 'text/event-stream', 'x-antseed-streaming': '1', 'x-antseed-data-response': 'forged',
    }).end('{"flights":[]}'));
    const provider = new BaseProvider({
      name: 'api402',
      services: ['flights'],
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      relay: { baseUrl, authHeaderName: 'x-api-key', authHeaderValue: 'sk-test', maxConcurrency: 2, allowedServices: ['flights'] },
    });
    const answer = await provider.handleRequest({ requestId: 'r-bp', method: 'GET', path: '/v1/data/flights/search', headers: {}, body: new Uint8Array() });
    expect(answer.statusCode).toBe(200);
    expect(new TextDecoder().decode(answer.body)).toBe('{"flights":[]}');
    expect(Object.keys(answer.headers).filter((name) => name.startsWith('x-antseed-'))).toEqual([]);
  });

  it('gives up on a data API that does not answer in time', async () => {
    routes.set('/v2/slow', () => {});
    const answer = await relayFor({ timeoutMs: 100 })({ path: '/v1/data/flights/slow' });
    expect(answer.statusCode).toBe(502);
    expect(new TextDecoder().decode(answer.body)).toMatch(/timed out after 100ms/);
  });

  it('leaves every other call to fetch, which decodes the answer and drops its Content-Encoding', async () => {
    routes.set('/v2/v1/chat/completions', (res) => res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end(gzipped));
    const answer = await relayFor({ allowedServices: ['gpt'] })({
      method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode('{"model":"gpt","messages":[]}'),
    });
    expect(answer.statusCode).toBe(200);
    expect(answer.headers['content-encoding']).toBeUndefined();
    expect(Buffer.from(answer.body)).toEqual(Buffer.from(raw));
  });
});
