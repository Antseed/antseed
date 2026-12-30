import { afterEach, expect, it, vi } from 'vitest';
import { createServer } from './server.js';

vi.mock('./crypto-context.js', () => ({ loadCryptoContext: async () => null }));
const servers: Awaited<ReturnType<typeof createServer>>[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(server => server.close())); });

async function setup() {
  const server = await createServer({ port: 0, chainOverrides: { chainId: 'base-local', evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [] } });
  servers.push(server);
  return { server, authorization: `Bearer ${(server as unknown as { bearerToken: string }).bearerToken}` };
}

it('requires the session token on API routes reached through a percent-encoded path', async () => {
  const { server } = await setup();
  for (const url of ['/%61pi/operator/sign', '/%61%70%69/operator', '/api/%6Fperator']) {
    const response = await server.inject({ method: url.endsWith('sign') ? 'POST' : 'GET', url, payload: url.endsWith('sign') ? { operator: '0x0000000000000000000000000000000000000001' } : undefined });
    expect(response.statusCode, url).toBe(401);
  }
});

it('keeps GET /api/config open and every other API route behind the token', async () => {
  const { server, authorization } = await setup();
  expect((await server.inject({ method: 'GET', url: '/api/config' })).statusCode).toBe(200);
  expect((await server.inject({ method: 'GET', url: '/api/config?x=1' })).statusCode).toBe(200);
  expect((await server.inject({ method: 'GET', url: '/api/operator' })).statusCode).toBe(401);
  expect((await server.inject({ method: 'POST', url: '/api/pay/completed' })).statusCode).toBe(401);
  expect((await server.inject({ method: 'POST', url: '/api/pay/completed', headers: { authorization } })).statusCode).toBe(200);
});

it('refuses requests for a foreign host name or from a non-local page', async () => {
  const { server, authorization } = await setup();
  const foreignHost = await server.inject({ method: 'POST', url: '/api/pay/completed', headers: { authorization, host: 'rebind.example:3118' } });
  expect(foreignHost.statusCode).toBe(403);
  const foreignOrigin = await server.inject({ method: 'POST', url: '/api/pay/completed', headers: { authorization, origin: 'https://untrusted.example' } });
  expect(foreignOrigin.statusCode).toBe(403);
  const crossSite = await server.inject({ method: 'GET', url: '/api/config', headers: { 'sec-fetch-site': 'cross-site' } });
  expect(crossSite.statusCode).toBe(403);
  for (const host of ['127.0.0.1:3118', 'localhost:3118']) {
    const local = await server.inject({ method: 'POST', url: '/api/pay/completed', headers: { authorization, host, origin: `http://${host}` } });
    expect(local.statusCode, host).toBe(200);
  }
});
