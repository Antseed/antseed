import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Wallet } from 'ethers';
import { AntsContext } from './service/context.js';
import { createAntsServer, type AntsServer } from './server.js';

const directories: string[] = [];
const servers: AntsServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

async function setup() {
  vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-auth-test-'));
  directories.push(dataDir);
  const server = await createAntsServer({ port: 0, dataDir, address: Wallet.createRandom().address, serveWeb: false,
    chain: { chainId: 'base-local', evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [] } });
  servers.push(server);
  return { server, authorization: `Bearer ${server.token}` };
}

it('requires the session token on API routes reached through a percent-encoded path', async () => {
  const { server } = await setup();
  for (const url of ['/%61pi/wallet/request', '/%61%70%69/wallet/request', '/api/%77allet/request']) {
    expect((await server.app.inject({ method: 'GET', url })).statusCode, url).toBe(401);
  }
  expect((await server.app.inject({ method: 'POST', url: '/%61pi/wallet/cancel', payload: { id: 'x' } })).statusCode).toBe(401);
});

it('refuses requests for a foreign host name or from a non-local page', async () => {
  const { server, authorization } = await setup();
  const url = '/api/wallet/request';
  expect((await server.app.inject({ method: 'GET', url, headers: { authorization, host: 'rebind.example:3119' } })).statusCode).toBe(403);
  expect((await server.app.inject({ method: 'GET', url, headers: { authorization, origin: 'https://untrusted.example' } })).statusCode).toBe(403);
  expect((await server.app.inject({ method: 'GET', url, headers: { authorization, 'sec-fetch-site': 'cross-site' } })).statusCode).toBe(403);
  for (const host of ['127.0.0.1:3119', 'localhost:3119']) {
    const local = await server.app.inject({ method: 'GET', url, headers: { authorization, host, origin: `http://${host}` } });
    expect(local.statusCode, host).toBe(200);
  }
  expect((await server.app.inject({ method: 'GET', url })).statusCode).toBe(401);
});
