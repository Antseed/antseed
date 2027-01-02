import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { AbiCoder, getAddress, getBytes, id, Interface, keccak256, verifyMessage, Wallet, type AbstractProvider, type AbstractSigner } from 'ethers';
import { COLONY_POOL_ABI, ColonyPoolClient, epochBatches, MAX_EPOCHS_PER_CLAIM } from './colony-pool-client.js';

describe('epochBatches', () => {
  it('splits epochs into batches of the pool’s MAX_EPOCHS_PER_CLAIM, in order', () => {
    const epochs = Array.from({ length: MAX_EPOCHS_PER_CLAIM + 3 }, (_, epoch) => epoch);
    expect(epochBatches(epochs).map((batch) => batch.length)).toEqual([MAX_EPOCHS_PER_CLAIM, 3]);
    expect(epochBatches(epochs).flat()).toEqual(epochs);
    expect(epochBatches([])).toEqual([]);
  });
});

const POOL = getAddress('0x00000000000000000000000000000000000000c0');
const EMISSIONS = getAddress('0x00000000000000000000000000000000000000e1');
const ACCOUNT = getAddress('0x00000000000000000000000000000000000000a1');
const WORKER = getAddress('0x00000000000000000000000000000000000000b1');
const pool = new Interface(COLONY_POOL_ABI);

/** A client whose reads hit a fake provider that answers by decoding the call against the pool ABI. */
function clientAnswering(answer: (name: string, args: readonly unknown[]) => unknown[]): ColonyPoolClient {
  const client = new ColonyPoolClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: POOL });
  const provider = {
    provider: null,
    async call(tx: { data: string }) {
      const call = pool.parseTransaction({ data: tx.data })!;
      return pool.encodeFunctionResult(call.fragment, answer(call.name, [...call.args]));
    },
  };
  return client.withProvider(provider as unknown as AbstractProvider);
}

describe('ColonyPoolClient', () => {
  it('reads ANTS weights and shares per emissions contract and epoch', async () => {
    const seen: Array<[string, unknown[]]> = [];
    const client = clientAnswering((name, args) => {
      seen.push([name, args.map((arg) => (Array.isArray(arg) ? [...arg] : arg))]);
      return [7n];
    });
    await expect(client.pendingAnts(ACCOUNT, EMISSIONS, [3, 4])).resolves.toBe(7n);
    await expect(client.epochAnts(EMISSIONS, 3)).resolves.toBe(7n);
    await expect(client.epochWeight(EMISSIONS, 3, ACCOUNT)).resolves.toBe(7n);
    await expect(client.pendingAnts(ACCOUNT, EMISSIONS, [])).resolves.toBe(0n);
    expect(seen).toEqual([
      ['pendingAnts', [ACCOUNT, EMISSIONS, [3n, 4n]]],
      ['epochAnts', [EMISSIONS, 3n]],
      ['epochWeight', [EMISSIONS, 3n, ACCOUNT]],
    ]);
  });

  it('names the emissions contract on every pull and ANTS claim', async () => {
    const client = new ColonyPoolClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: POOL });
    const writes: unknown[][] = [];
    (client as unknown as { _execWrite: (...args: unknown[]) => Promise<string> })._execWrite =
      async (_signer, abi, method, ...args) => {
        // Encoding against the ABI the client sends with proves the call matches the pool's signature.
        new Interface(abi as typeof COLONY_POOL_ABI).encodeFunctionData(method as string, args);
        writes.push([method, ...args]);
        return '0xhash';
      };
    const signer = {} as AbstractSigner;
    await client.claimEpochEmissions(signer, EMISSIONS, [1, 2]);
    await client.claimAnts(signer, EMISSIONS, [1]);
    await client.claimAntsFor(signer, WORKER, EMISSIONS, [2]);
    expect(writes).toEqual([
      ['claimEpochEmissions', EMISSIONS, [1, 2]],
      ['claimAnts', EMISSIONS, [1]],
      ['claimAntsFor', WORKER, EMISSIONS, [2]],
    ]);
    expect(pool.getFunction('claimEpochEmissionsFrom')).toBeNull();
    expect(pool.getFunction('sweepAntsDust')).toBeNull();
  });
});

describe('ColonyPoolClient payout authorization', () => {
  const FACTORY = getAddress('0x00000000000000000000000000000000000000f1');
  const PAYOUT = getAddress('0x00000000000000000000000000000000000000d1');
  const DEADLINE = 2_000_000_000;
  const factory = new Interface(['function isPool(address pool) external view returns (bool)']);

  /** A chain where the factory answers `created` for the pool, and the pool answers any other read with its own bytes. */
  function client(created: boolean, chainId = 8453n): ColonyPoolClient {
    const provider = {
      provider: null,
      async getNetwork() { return { chainId }; },
      async call(tx: { to: string; data: string }) {
        if (tx.to === FACTORY) return factory.encodeFunctionResult('isPool', [created]);
        const nonce = tx.data.startsWith(pool.getFunction('payoutNonce')!.selector);
        return `0x${(nonce ? '3' : 'ab'.repeat(32)).padStart(64, '0')}`;
      },
    };
    return new ColonyPoolClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: POOL }).withProvider(provider as unknown as AbstractProvider);
  }
  const genuine = { evmChainId: 8453, factory: FACTORY };

  it('signs the digest it builds from the chain, pool, worker, payout, nonce and deadline', async () => {
    const signer = Wallet.createRandom();
    const link = await client(true).signPayoutAuthorization(signer, PAYOUT, DEADLINE, genuine);
    const digest = keccak256(AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'uint256', 'address', 'address', 'address', 'uint256', 'uint256'],
      [id('antseed-worker-payout/v1'), 8453, POOL, signer.address, PAYOUT, 3, DEADLINE],
    ));
    expect(verifyMessage(getBytes(digest), link.signature)).toBe(signer.address);
  });

  it('signs only for a pool the factory created, on the expected chain', async () => {
    const signer = Wallet.createRandom();
    const sign = vi.spyOn(signer, 'signMessage');
    await expect(client(false).signPayoutAuthorization(signer, PAYOUT, DEADLINE, genuine)).rejects.toThrow(/nothing was signed/);
    await expect(client(true, 1n).signPayoutAuthorization(signer, PAYOUT, DEADLINE, genuine)).rejects.toThrow(/nothing was signed/);
    expect(sign).not.toHaveBeenCalled();
  });

  it('reads the chain id from the endpoint itself, whatever chain the client is configured for', async () => {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { id: number; method: string; params: Array<{ to?: string }> };
        // Chain 1, where the factory also answers that it created the pool.
        const result = parsed.method === 'eth_chainId' ? '0x1'
          : `0x${(parsed.params[0]?.to?.toLowerCase() === FACTORY.toLowerCase() ? '1' : '0').padStart(64, '0')}`;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const real = new ColonyPoolClient({ rpcUrl, contractAddress: POOL, evmChainId: 8453 });
      const signer = Wallet.createRandom();
      const sign = vi.spyOn(signer, 'signMessage');
      await expect(real.signPayoutAuthorization(signer, PAYOUT, DEADLINE, genuine)).rejects.toThrow(/serves chain 1, not 8453/);
      expect(sign).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });
});
