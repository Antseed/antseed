import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Interface, Wallet } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COLONY_POOL_ABI, ColonyPoolClient, NotPoolOperatorError, type PoolTailAuth } from '../payments/evm/colony-pool-client.js';
import { endedChannelPool, endedColonyPool, HELD_RELEASE_MARGIN_MS, settleEndedChannelHeld, type HeldReleaseClient } from './held-release.js';

const CHANNELS = '0x' + '11'.repeat(20);
const CHANNEL = '0x' + 'ab'.repeat(32);
const AUTH: PoolTailAuth = { cumulativeAmount: 600_000n, metadata: '0x1234', signature: '0x' + '22'.repeat(65) };
const RELEASE_AT = 1_900_000_000n;
const signer = Wallet.createRandom();

/** A pool that holds `held` for the channel, claimable until `claimableUntil` (null: releasable now). */
function fakePool(state: { held: bigint; claimableUntil: bigint | null; tailPays?: boolean; releaseSchedules?: boolean }) {
  const client = {
    heldUnattributedFrom: vi.fn(async () => ({ gross: state.held, net: state.held })),
    heldClaimableUntil: vi.fn(async () => state.claimableUntil),
    attributeHeldWouldPay: vi.fn(async () => state.tailPays ?? false),
    attributeHeldFrom: vi.fn(async () => {
      state.held -= 100n;
      state.tailPays = false;
      return '0xattribute';
    }),
    releaseHeldFrom: vi.fn(async () => {
      if (state.releaseSchedules) {
        state.claimableUntil = RELEASE_AT;
        state.releaseSchedules = false;
      } else {
        state.held = 0n;
      }
      return '0xrelease';
    }),
  } satisfies HeldReleaseClient;
  return client;
}

describe('settleEndedChannelHeld', () => {
  it('does nothing for a channel with nothing held', async () => {
    const pool = fakePool({ held: 0n, claimableUntil: null });
    expect(await settleEndedChannelHeld(pool, signer, CHANNELS, CHANNEL, AUTH, () => {})).toBeNull();
    expect(pool.attributeHeldWouldPay).not.toHaveBeenCalled();
    expect(pool.releaseHeldFrom).not.toHaveBeenCalled();
  });

  it('waits out the claim window a close started, sending nothing', async () => {
    const pool = fakePool({ held: 500n, claimableUntil: RELEASE_AT });
    expect(await settleEndedChannelHeld(pool, signer, CHANNELS, CHANNEL, null, () => {}))
      .toBe(Number(RELEASE_AT) * 1000 + HELD_RELEASE_MARGIN_MS);
    expect(pool.releaseHeldFrom).not.toHaveBeenCalled();
    expect(pool.attributeHeldFrom).not.toHaveBeenCalled();
  });

  it('releases once the window has passed', async () => {
    const pool = fakePool({ held: 500n, claimableUntil: null });
    expect(await settleEndedChannelHeld(pool, signer, CHANNELS, CHANNEL, null, () => {})).toBeNull();
    expect(pool.releaseHeldFrom).toHaveBeenCalledWith(signer, CHANNELS, CHANNEL);
  });

  it('starts the window for a channel that ended without the pool\'s close, then waits it out', async () => {
    const pool = fakePool({ held: 500n, claimableUntil: null, releaseSchedules: true });
    const lines: string[] = [];
    expect(await settleEndedChannelHeld(pool, signer, CHANNELS, CHANNEL, null, (line) => lines.push(line)))
      .toBe(Number(RELEASE_AT) * 1000 + HELD_RELEASE_MARGIN_MS);
    expect(pool.releaseHeldFrom).toHaveBeenCalledOnce();
    expect(lines.join('\n')).toMatch(/can pay worker tails from until it is released, which anyone may do from 2030-/);
  });

  it('pays the latest auth\'s worker tail from the hold before waiting for the window', async () => {
    const pool = fakePool({ held: 500n, claimableUntil: RELEASE_AT, tailPays: true });
    expect(await settleEndedChannelHeld(pool, signer, CHANNELS, CHANNEL, AUTH, () => {}))
      .toBe(Number(RELEASE_AT) * 1000 + HELD_RELEASE_MARGIN_MS);
    expect(pool.attributeHeldFrom).toHaveBeenCalledWith(signer, CHANNELS, CHANNEL, AUTH);
    expect(pool.releaseHeldFrom).not.toHaveBeenCalled();

    // Called again once the window passed: the tail is paid, so only the release goes out.
    pool.heldClaimableUntil.mockResolvedValue(null);
    expect(await settleEndedChannelHeld(pool, signer, CHANNELS, CHANNEL, AUTH, () => {})).toBeNull();
    expect(pool.attributeHeldFrom).toHaveBeenCalledOnce();
    expect(pool.releaseHeldFrom).toHaveBeenCalledOnce();
  });

  it('sends no attribution a tail would not pay', async () => {
    const pool = fakePool({ held: 500n, claimableUntil: RELEASE_AT, tailPays: false });
    await settleEndedChannelHeld(pool, signer, CHANNELS, CHANNEL, AUTH, () => {});
    expect(pool.attributeHeldWouldPay).toHaveBeenCalledWith(signer.address, CHANNELS, CHANNEL, AUTH);
    expect(pool.attributeHeldFrom).not.toHaveBeenCalled();
  });

  it('says so when its key is not an operator of the pool, then releases as usual', async () => {
    const pool = fakePool({ held: 500n, claimableUntil: null });
    pool.attributeHeldWouldPay.mockRejectedValue(new NotPoolOperatorError(signer.address));
    const lines: string[] = [];
    expect(await settleEndedChannelHeld(pool, signer, CHANNELS, CHANNEL, AUTH, (line) => lines.push(line))).toBeNull();
    expect(pool.attributeHeldFrom).not.toHaveBeenCalled();
    expect(pool.releaseHeldFrom).toHaveBeenCalledOnce();
    expect(lines.join('\n')).toMatch(/is not an operator of the pool/);
  });

  it('passes on any other failure to check the tail', async () => {
    const pool = fakePool({ held: 500n, claimableUntil: null });
    pool.attributeHeldWouldPay.mockRejectedValue(new Error('rpc down'));
    await expect(settleEndedChannelHeld(pool, signer, CHANNELS, CHANNEL, AUTH, () => {})).rejects.toThrow('rpc down');
    expect(pool.releaseHeldFrom).not.toHaveBeenCalled();
  });
});

describe('ColonyPoolClient held claim reads', () => {
  const servers: Server[] = [];
  afterEach(() => { for (const server of servers.splice(0)) server.close(); });
  const pool = new Interface(COLONY_POOL_ABI);

  /** eth_call transactions the endpoints saw. */
  const calls: Array<{ from?: string }> = [];

  /** A JSON-RPC endpoint whose every eth_call reverts with `revertData` (or returns empty when null). */
  async function rpc(revertData: string | null): Promise<string> {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        type Call = { id: number; method: string; params?: unknown[] };
        const parsed = JSON.parse(body) as Call | Call[];
        const replies = [parsed].flat().map(({ id, method, params }) => {
          if (method === 'eth_chainId') return { jsonrpc: '2.0', id, result: '0x7a69' };
          if (method === 'eth_call') calls.push(params?.[0] as { from?: string });
          if (method === 'eth_call' && revertData) return { jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted', data: revertData } };
          return { jsonrpc: '2.0', id, result: '0x' };
        });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  const client = (rpcUrl: string): ColonyPoolClient =>
    new ColonyPoolClient({ rpcUrl, contractAddress: '0x' + '33'.repeat(20), evmChainId: 31337 });

  it('reads the release time a still-claimable hold reverts with', async () => {
    const url = await rpc(pool.encodeErrorResult('HeldStillClaimable', [RELEASE_AT]));
    expect(await client(url).heldClaimableUntil(CHANNELS, CHANNEL)).toBe(RELEASE_AT);
  });

  it('reads a releasable hold as null', async () => {
    expect(await client(await rpc(null)).heldClaimableUntil(CHANNELS, CHANNEL)).toBeNull();
  });

  it('throws on any other revert', async () => {
    const url = await rpc(pool.encodeErrorResult('ChannelStillActive', []));
    await expect(client(url).heldClaimableUntil(CHANNELS, CHANNEL)).rejects.toThrow();
  });

  it('reads a tail that pays nothing, or is not the buyer\'s, as not paying', async () => {
    expect(await client(await rpc(pool.encodeErrorResult('NothingToClaim', []))).attributeHeldWouldPay(signer.address, CHANNELS, CHANNEL, AUTH)).toBe(false);
    expect(await client(await rpc(pool.encodeErrorResult('InvalidSignature', []))).attributeHeldWouldPay(signer.address, CHANNELS, CHANNEL, AUTH)).toBe(false);
    expect(await client(await rpc(null)).attributeHeldWouldPay(signer.address, CHANNELS, CHANNEL, AUTH)).toBe(true);
  });

  it('simulates the tail from the operator key it is given, and refuses for any other', async () => {
    calls.length = 0;
    await client(await rpc(null)).attributeHeldWouldPay(signer.address, CHANNELS, CHANNEL, AUTH);
    expect(calls.at(-1)?.from?.toLowerCase()).toBe(signer.address.toLowerCase());
    await expect(client(await rpc(pool.encodeErrorResult('NotOperator', []))).attributeHeldWouldPay(signer.address, CHANNELS, CHANNEL, AUTH))
      .rejects.toBeInstanceOf(NotPoolOperatorError);
  });
});

describe('endedChannelPool', () => {
  const ORIGINAL = '0x' + '33'.repeat(20);
  const REPLACEMENT = '0x' + '44'.repeat(20);
  const OWN = '0x' + '55'.repeat(20);

  it('settles in the pool the channel was reserved for, after a restart with another seller contract', () => {
    // The node now runs a replacement pool: the old channel's hold is still in the original one.
    expect(endedChannelPool(ORIGINAL.slice(2), REPLACEMENT, OWN)).toBe(ORIGINAL);
    expect(endedChannelPool(ORIGINAL, REPLACEMENT, OWN)).toBe(ORIGINAL);
  });

  it('uses the configured pool only for a channel stored without its seller', () => {
    expect(endedChannelPool(undefined, REPLACEMENT, OWN)).toBe(REPLACEMENT);
    expect(endedChannelPool('', REPLACEMENT, OWN)).toBe(REPLACEMENT);
  });

  it('finds no pool for a channel reserved for the node\'s own address', () => {
    expect(endedChannelPool(OWN.toUpperCase().replace('0X', ''), REPLACEMENT, OWN)).toBeNull();
  });
});

describe('endedColonyPool', () => {
  const POOL = '0x' + '33'.repeat(20);
  const OWN = '0x' + '55'.repeat(20);

  it('names the channel\'s pool while this seller runs a colony pool', () => {
    expect(endedColonyPool(POOL, { servesColony: true, channelWorkers: 0 }, POOL, OWN)).toBe(POOL);
  });

  it('names the pool of a channel workers served, after a restart without the colony provider or its configuration', () => {
    expect(endedColonyPool(POOL.slice(2), { servesColony: false, channelWorkers: 2 }, undefined, OWN)).toBe(POOL);
  });

  it('names none for a seller contract no colony pool served, or a channel of the node\'s own', () => {
    // Another kind of seller contract: never read as a pool.
    expect(endedColonyPool(POOL, { servesColony: false, channelWorkers: 0 }, POOL, OWN)).toBeNull();
    expect(endedColonyPool(POOL, { servesColony: true, channelWorkers: 0 }, undefined, OWN)).toBeNull();
    expect(endedColonyPool(OWN, { servesColony: true, channelWorkers: 1 }, POOL, OWN)).toBeNull();
    expect(endedColonyPool(null, { servesColony: true, channelWorkers: 1 }, undefined, OWN)).toBeNull();
  });
});
