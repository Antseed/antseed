import { describe, expect, it } from 'vitest';
import { getAddress, Interface, type AbstractProvider, type AbstractSigner } from 'ethers';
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
