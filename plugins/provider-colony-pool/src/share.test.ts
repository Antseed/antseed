import { createServer } from 'node:http';
import { AbiCoder, id } from 'ethers';
import { afterEach, describe, expect, it } from 'vitest';
import plugin from './index.js';
import { DEFAULT_PROTOCOL_FEE_BPS, readProtocolFeeBps, readWorkerShareBps } from './share.js';

const POOL = '0x00000000000000000000000000000000000000aa';
const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); });

interface Call { id: number; method: string; params?: Array<{ to?: string; data?: string }> }

/** A JSON-RPC endpoint whose pool reports `feeBps` as its operator fee. */
async function fakeRpc(feeBps: number): Promise<string> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body) as Call | Call[];
      const answer = (call: Call) => ({
        jsonrpc: '2.0', id: call.id,
        result: call.method === 'eth_chainId' ? '0x2105' : AbiCoder.defaultAbiCoder().encode(['uint256'], [feeBps]),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => server.close());
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

const REGISTRY = '0x00000000000000000000000000000000000000bb';
const CHANNELS = '0x00000000000000000000000000000000000000cc';

/**
 * A JSON-RPC endpoint for the chain a pool contract reads: the pool names `REGISTRY`, which names
 * `CHANNELS`, whose `PLATFORM_FEE_BPS` is `feeBps`. Records the contract each call went to.
 */
async function fakeChain(feeBps: number, calls: string[] = []): Promise<string> {
  const coder = AbiCoder.defaultAbiCoder();
  const answers: Record<string, string> = {
    [`${POOL}:${id('registry()').slice(0, 10)}`]: coder.encode(['address'], [REGISTRY]),
    [`${REGISTRY}:${id('channels()').slice(0, 10)}`]: coder.encode(['address'], [CHANNELS]),
    [`${CHANNELS}:${id('PLATFORM_FEE_BPS()').slice(0, 10)}`]: coder.encode(['uint256'], [feeBps]),
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body) as Call | Call[];
      const answer = (call: Call) => {
        if (call.method === 'eth_chainId') return { jsonrpc: '2.0', id: call.id, result: '0x2105' };
        const to = call.params?.[0]?.to?.toLowerCase() ?? '';
        calls.push(to);
        const result = answers[`${to}:${call.params?.[0]?.data?.slice(0, 10)}`];
        return result ? { jsonrpc: '2.0', id: call.id, result } : { jsonrpc: '2.0', id: call.id, error: { code: 3, message: 'execution reverted' } };
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => server.close());
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe('protocol fee', () => {
  it('is PLATFORM_FEE_BPS on the Channels contract the pool contract\'s registry names', async () => {
    const calls: string[] = [];
    expect(await readProtocolFeeBps(await fakeChain(400, calls), POOL)).toBe(400);
    expect(calls).toEqual([POOL, REGISTRY, CHANNELS]);
    expect(await readProtocolFeeBps(await fakeChain(250), POOL)).toBe(250);
  });

  it('refuses a fee above 100%', async () => {
    await expect(readProtocolFeeBps(await fakeChain(10_001), POOL)).rejects.toThrow(/protocol fee of 10001 bps/);
  });

  it('defaults to Base mainnet\'s 4% when it is not read from the chain', () => {
    expect(DEFAULT_PROTOCOL_FEE_BPS).toBe(400);
  });

  it('cannot also be configured when it is read from the chain', () => {
    expect(() => plugin.createProvider({
      ANTSEED_ALLOWED_SERVICES: 'm', ANTSEED_OUTPUT_USD_PER_MILLION: '1', COLONY_POOL_SELLER_ADDRESS: POOL,
      COLONY_POOL_RPC_URL: 'http://127.0.0.1:1', COLONY_POOL_PROTOCOL_FEE_BPS: '200',
    })).toThrow(/read from the Channels contract/);
  });
});

describe('worker share', () => {
  it('is what a pool contract\'s operator fee leaves', async () => {
    expect(await readWorkerShareBps(await fakeRpc(2500), POOL)).toBe(7500);
    expect(await readWorkerShareBps(await fakeRpc(1000), POOL)).toBe(9000);
  });

  it('cannot also be configured when it is read from the pool contract', () => {
    expect(() => plugin.createProvider({
      ANTSEED_ALLOWED_SERVICES: 'm', ANTSEED_OUTPUT_USD_PER_MILLION: '1', COLONY_POOL_SELLER_ADDRESS: POOL,
      COLONY_POOL_RPC_URL: 'http://127.0.0.1:1', COLONY_POOL_WORKER_SHARE_BPS: '8000',
    })).toThrow(/read from the pool contract/);
  });
});
