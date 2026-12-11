import { describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Provider, SerializedHttpRequest, SerializedHttpResponse } from '@antseed/node';
import { BaseProvider } from '@antseed/provider-core';
import { usePaymentNetwork } from './helpers/payment-network.js';

/** What an x402 v2 API answers when the seller has not paid it: its own 402, not Antseed's payment step. */
const UPSTREAM_PAYMENT_REQUIRED = { x402Version: 2, error: 'payment required', accepts: [] };
/** An API answer shaped like Antseed's own payment step: still the API's, so it must never start one. */
const LOOKALIKE_PAYMENT_REQUIRED = { error: 'payment_required', minBudgetPerRequest: '10000' };

describe('data-service payment flow over buyer proxy', () => {
  const network = usePaymentNetwork('data-service');
  const { setupRpc, setupProxyNetwork } = network;

  it('bills each delivered call as one completed request, and passes the API\'s own errors on free', async () => {
    await setupRpc();
    const operations: Array<{ path: string; body: string; headers: Record<string, string> }> = [];
    const json = (req: SerializedHttpRequest, statusCode: number, body: unknown): SerializedHttpResponse => ({
      requestId: req.requestId, statusCode, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)),
    });
    // A provider for one data service: a search that refuses an unknown airport, and one path where
    // the API's own 402 reaches the seller (a seller plugin that could not pay the API passes it on).
    const flights: Provider = {
      name: 'flights-api',
      services: ['flights'],
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      serviceApiProtocols: { flights: ['http-402'] },
      serviceUnitBillingModels: { flights: { 'http-402': {
        version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.005 }],
      } } },
      maxConcurrency: 5,
      getCapacity: () => ({ current: 0, max: 5 }),
      async handleRequest(req: SerializedHttpRequest): Promise<SerializedHttpResponse> {
        // The seller sees the bare service in the path, whatever pin the buyer used.
        if (!req.path.startsWith('/v1/data/flights/')) return json(req, 404, { error: 'not found' });
        const operationPath = req.path.slice('/v1/data/flights'.length);
        if (operationPath === '/premium') return json(req, 402, UPSTREAM_PAYMENT_REQUIRED);
        if (operationPath === '/lookalike') return json(req, 402, LOOKALIKE_PAYMENT_REQUIRED);
        // A create whose answer names the new resource only in its Location, relative to the API's base URL.
        if (operationPath === '/orders' && req.method === 'POST') {
          return { ...json(req, 201, { status: 'created' }), headers: { 'content-type': 'application/json', location: '/orders/42' } };
        }
        if (operationPath === '/orders/42' && req.method === 'GET') return json(req, 200, { id: 42, flight: 'LY1' });
        const body = Buffer.from(req.body).toString();
        operations.push({ path: operationPath, body, headers: req.headers });
        if (JSON.parse(body).from === 'ZZZ') return json(req, 400, { error: 'unknown airport' });
        return json(req, 200, { flights: [{ id: 'LY1' }] });
      },
    };
    const { port, discoveredSeller } = await setupProxyNetwork(flights);
    const base = `http://127.0.0.1:${port}/v1/data/${discoveredSeller.peerId}@flights`;
    const paymentEvents: string[] = [];
    network.buyerNode!.on('payment:required', () => paymentEvents.push('required'));
    network.buyerNode!.on('payment:signed', () => paymentEvents.push('signed'));

    // The body is the operation's own; a `model` field in it names nothing on Antseed.
    const search = (from: string) => fetch(`${base}/search?limit=5`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: 'LIS', model: 'economy' }),
    });
    const bpm = network.buyerNode!.buyerPaymentManager!;
    const first = await search('TLV');
    expect(first.status, await first.clone().text()).toBe(200);
    expect(await first.json()).toEqual({ flights: [{ id: 'LY1' }] });
    // The buyer works out the charge itself, from the service named in the path.
    await vi.waitFor(() => expect(bpm.getVerifiedCost(discoveredSeller.peerId)).toBe(5_000n));
    // An error answer is free on both sides.
    expect((await search('ZZZ')).status).toBe(400);
    expect((await search('TLV')).status).toBe(200);

    await vi.waitFor(() => expect(bpm.getCumulativeAmount(discoveredSeller.peerId)).toBe(10_000n));
    expect(bpm.getVerifiedCost(discoveredSeller.peerId)).toBe(10_000n);

    // An encoded parameter and a trailing slash are the operation's own path: served and billed.
    const encoded = await fetch(`${base}/airports/New%20York/`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: 'TLV' }),
    });
    expect(encoded.status, await encoded.clone().text()).toBe(200);
    await vi.waitFor(() => expect(bpm.getVerifiedCost(discoveredSeller.peerId)).toBe(15_000n));

    const requiredBefore = paymentEvents.filter((event) => event === 'required').length;
    // The API's own 402 reaches the buyer as sent: free, and never read as Antseed's payment step.
    const premium = await fetch(`${base}/premium`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(premium.status).toBe(402);
    expect(await premium.json()).toEqual(UPSTREAM_PAYMENT_REQUIRED);
    // The API's 402 started no payment step of its own.
    expect(paymentEvents.filter((event) => event === 'required')).toHaveLength(requiredBefore);
    await vi.waitFor(() => expect(bpm.getVerifiedCost(discoveredSeller.peerId)).toBe(15_000n));

    // Nor is a 402 whose body reads like Antseed's own payment step, and the channel carries on.
    const lookalike = await fetch(`${base}/lookalike`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(lookalike.status).toBe(402);
    expect(await lookalike.json()).toEqual(LOOKALIKE_PAYMENT_REQUIRED);
    expect(paymentEvents.filter((event) => event === 'required')).toHaveLength(requiredBefore);
    expect((await search('TLV')).status).toBe(200);
    await vi.waitFor(() => expect(bpm.getCumulativeAmount(discoveredSeller.peerId)).toBe(20_000n));
    expect(bpm.getVerifiedCost(discoveredSeller.peerId)).toBe(20_000n);

    // A resource the API names only in its Location reaches the buyer as a path through the proxy,
    // pinned as the call was; fetching it is a call of its own, billed on its own.
    const created = await fetch(`${base}/orders`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"flight":"LY1"}' });
    expect(created.status, await created.clone().text()).toBe(201);
    const location = created.headers.get('location');
    expect(location).toBe(`/v1/data/${discoveredSeller.peerId}@flights/orders/42`);
    await vi.waitFor(() => expect(bpm.getVerifiedCost(discoveredSeller.peerId)).toBe(25_000n));
    const order = await fetch(`http://127.0.0.1:${port}${location}`);
    expect(order.status, await order.clone().text()).toBe(200);
    expect(await order.json()).toEqual({ id: 42, flight: 'LY1' });
    await vi.waitFor(() => expect(bpm.getVerifiedCost(discoveredSeller.peerId)).toBe(30_000n));

    // The seller receives the bare service in the path and the operation's body unchanged.
    expect(operations.map((entry) => entry.path)).toEqual(['/search?limit=5', '/search?limit=5', '/search?limit=5', '/airports/New%20York/', '/search?limit=5']);
    expect(JSON.parse(operations[0]!.body)).toEqual({ from: 'TLV', to: 'LIS', model: 'economy' });
  }, 60_000);

  it('serves a data call through the HTTP relay at the API\'s own path and query, with its body byte for byte, sends a write once, and returns its redirect', async () => {
    await setupRpc();
    // A stub API under a base path, recording exactly what reached it.
    const received: Array<{ method: string; url: string; body: Buffer }> = [];
    const api: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({ method: req.method ?? '', url: req.url ?? '', body: Buffer.concat(chunks) });
        if (req.url === '/v2/orders/fail') {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end('{"error":"unavailable"}');
          return;
        }
        if (req.url === '/v2/bookings') {
          // A write the API answers with a redirect to what it created, as an absolute URL.
          res.writeHead(303, { location: `http://127.0.0.1:${(api.address() as AddressInfo).port}/v2/bookings/7` });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, url: req.url }));
      });
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    try {
      const apiPort = (api.address() as AddressInfo).port;
      const flights = new BaseProvider({
        name: 'flights-api',
        services: ['flights'],
        pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
        serviceApiProtocols: { flights: ['http-402'] },
        serviceUnitBillingModels: { flights: { 'http-402': {
          version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.005 }],
        } } },
        relay: {
          baseUrl: `http://127.0.0.1:${apiPort}/v2`,
          authHeaderName: 'authorization',
          authHeaderValue: 'Bearer seller-key',
          maxConcurrency: 5,
          allowedServices: ['flights'],
          // A seller that retries its API: never for a write, which may already have run.
          retryOn5xx: 2,
          retryBaseDelayMs: 0,
        },
      });
      const { port, discoveredSeller } = await setupProxyNetwork(flights as unknown as Provider);
      const base = `http://127.0.0.1:${port}/v1/data/${discoveredSeller.peerId}@flights`;
      const bpm = network.buyerNode!.buyerPaymentManager!;

      const read = await fetch(`${base}/search?limit=5&q=New%20York`);
      expect(read.status, await read.clone().text()).toBe(200);
      await vi.waitFor(() => expect(bpm.getVerifiedCost(discoveredSeller.peerId)).toBe(5_000n));

      // The operation's own fields, `model` and `service` among them, in the API's own formatting.
      const body = '{ "model" : "economy",\n  "service": "premium", "from": "TLV" }';
      const write = await fetch(`${base}/orders`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      expect(write.status, await write.clone().text()).toBe(200);
      await vi.waitFor(() => expect(bpm.getVerifiedCost(discoveredSeller.peerId)).toBe(10_000n));

      // A write the API fails is sent to it once, comes back as sent, and costs nothing.
      const failed = await fetch(`${base}/orders/fail`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(failed.status).toBe(503);
      expect(await failed.text()).toBe('{"error":"unavailable"}');

      // A redirect is the API's answer, returned as a path through the proxy and never followed
      // (that would send the write elsewhere); it is not a delivered answer, so it costs nothing.
      const booked = await fetch(`${base}/bookings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', redirect: 'manual' });
      expect(booked.status, await booked.clone().text()).toBe(303);
      expect(booked.headers.get('location')).toBe(`/v1/data/${discoveredSeller.peerId}@flights/bookings/7`);

      expect(received.map(({ method, url }) => `${method} ${url}`)).toEqual([
        'GET /v2/search?limit=5&q=New%20York',
        'POST /v2/orders',
        'POST /v2/orders/fail',
        'POST /v2/bookings',
      ]);
      expect(received[1]!.body.toString()).toBe(body);
      expect(bpm.getVerifiedCost(discoveredSeller.peerId)).toBe(10_000n);
    } finally {
      await new Promise<void>((resolve) => api.close(() => resolve()));
    }
  }, 60_000);
});
