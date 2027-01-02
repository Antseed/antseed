import { Interface, Wallet } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { COLONY_POOL_ABI, type MulticallRequest } from '@antseed/node/payments';
import type { AntsContext } from './context.js';
import { WalletStepError } from '../wallet-errors.js';
import { claimColonyPool, forgetColonyPool, linkWorkerPayout, colonyPools } from './colony-pools.js';

// Batched epoch reads go through Multicall3; here they are answered by the fixture's client.
const multicall = vi.hoisted(() => ({ client: null as Record<string, (...args: unknown[]) => Promise<unknown>> | null, calls: [] as string[], blockTags: [] as unknown[], at: undefined as unknown }));
vi.mock('@antseed/node/payments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@antseed/node/payments')>()),
  multicallRead: vi.fn(async (_provider: unknown, requests: MulticallRequest[], options?: { blockTag?: unknown }) => {
    multicall.calls.push(requests[0]?.method ?? '');
    multicall.blockTags.push(options?.blockTag);
    // The block this batch reads at, for a view to answer as of it (read as each view is called).
    multicall.at = options?.blockTag;
    return Promise.all(requests.map(async (request) => {
      // Only a call the real contract takes is answered: encoding against its ABI throws on any other.
      request.iface.encodeFunctionData(request.method, request.args ?? []);
      // A method keyed `<target>:<method>` answers for that contract only (an earlier emissions contract, say).
      const method = multicall.client![`${request.target.toLowerCase()}:${request.method}`] ?? multicall.client![request.method]!;
      const value = await method(...(request.args ?? []));
      // A view with several outputs answers with all of them (unpulledEpochAt's source and epoch).
      return value === undefined ? null : Array.isArray(value) ? value : [value];
    }));
  }),
}));

// The fixture chain's published factory. `created` holds the pools it answers `isPool` true for.
const FACTORY = '0x00000000000000000000000000000000000000fa';
const POOL_CODE = '0x6080';
vi.mock('@antseed/node', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@antseed/node')>()),
  COLONY_POOL_FACTORIES: { 'base-local': '0x00000000000000000000000000000000000000fa' },
}));

const wallet = Wallet.createRandom();
const pool = '0x00000000000000000000000000000000000000aa';
const worker = '0x00000000000000000000000000000000000000bb';
const operator = '0x00000000000000000000000000000000000000dd';
const emissions = '0x00000000000000000000000000000000000000ee';
const registry = '0x00000000000000000000000000000000000000ff';
/** `epochs` of the registry's current emissions contract, as pulls or as epochs with ANTS owed. */
const fromCurrent = (...epochs: number[]) => epochs.map((epoch) => ({ source: emissions, epoch }));

const POOL_CALLS = new Interface(COLONY_POOL_ABI);
/** Throws unless `args` fit the pool's `method` signature, so the mock refuses any call the contract would. */
function poolCall(method: string, ...args: unknown[]): void {
  POOL_CALLS.encodeFunctionData(method, args);
}

function linkCode(overrides: Record<string, unknown> = {}): string {
  const payload = { chainId: 31337, pool, worker, payout: wallet.address, deadline: 2_000_000_000, signature: `0x${'11'.repeat(65)}`, ...overrides };
  return `antseed-link:${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
}

/**
 * `unfunded`: epochs the wallet earned in that the pool has not pulled (it lists them under the
 * current emissions contract, or `client.unfundedSource`); `empty`: those of them with no upstream
 * reward. The wallet also earned in epoch 4 of the current emissions contract, already pulled.
 * The pool's ledger is keyed by (emissions contract, epoch), as on-chain.
 */
function fixture(pools: string[] = [pool], unfunded: number[] = [], empty: number[] = []) {
  let pulled = false;
  // The pool's own list of weighted, unpulled (source, epoch) pairs; a pull unlists what it pulled.
  let unpulled = fromCurrent(...unfunded);
  const unlist = (source: string, epochs: number[]) => {
    unpulled = unpulled.filter((pair) => pair.source !== source.toLowerCase() || !epochs.includes(pair.epoch));
  };
  /** Whether the wallet has weight in `epoch` of `source`. */
  const earned = (source: string, epoch: number) =>
    (source === emissions && epoch === 4) || (source === client.unfundedSource && unfunded.includes(epoch));
  const client = {
    usdcBalance: vi.fn(async () => 2_500n),
    // The emissions contract the wallet's unfunded epochs weigh in.
    unfundedSource: emissions,
    // The emissions contract the registry names when a pull lands.
    registryEmissions: emissions,
    // The pool's registry, the emissions contract it names when the pool is read, and that contract's clock.
    registry: vi.fn(async () => registry),
    currentSource: emissions,
    emissions: vi.fn(async (): Promise<unknown> => client.currentSource),
    clock: 6,
    currentEpoch: vi.fn(async (): Promise<unknown> => BigInt(client.clock)),
    pendingAnts: vi.fn(async (_account: string, source: string, epochs: number[]) =>
      (source === emissions && epochs[0] === 4 ? 7n : pulled && source === client.unfundedSource && unfunded.includes(epochs[0]!) ? 3n : 0n)),
    epochWeight: vi.fn(async (source: string, epoch: number, _account: string) => (earned(source, epoch) ? 10n : 0n)),
    claimEpochEmissions: vi.fn(async (_signer: unknown, source: string, epochs: number[]) => {
      poolCall('claimEpochEmissions', source, epochs);
      // As on-chain: only the registry's current emissions contract or one the pool settled under.
      if (source !== client.registryEmissions && !client.sources.includes(source)) throw new Error('UnknownEmissionsSource()');
      pulled = true;
      unlist(source, epochs);
      return 'pull-hash';
    }),
    unpulledEpochCount: vi.fn(async () => BigInt(unpulled.length)),
    unpulledEpochAt: vi.fn(async (index: number): Promise<unknown> => [unpulled[index]!.source, BigInt(unpulled[index]!.epoch)]),
    // Every emissions contract the pool settled under, oldest first.
    sources: [emissions],
    emissionsSourceCount: vi.fn(async () => BigInt(client.sources.length)),
    emissionsSourceAt: vi.fn(async (index: number): Promise<unknown> => client.sources[index]),
    // The emissions contract: the seller reward a pull would bring the pool.
    pendingEmissions: vi.fn(async (_account: string, epochs: number[]) => (empty.includes(epochs[0]!) ? 0n : 5n)),
    claimUsdc: vi.fn(async () => 'usdc-hash'),
    claimAnts: vi.fn(async (_signer: unknown, source: string, epochs: number[]) => { poolCall('claimAnts', source, epochs); return 'ants-hash'; }),
    claimAntsFor: vi.fn(async (_signer: unknown, account: string, source: string, epochs: number[]) => {
      poolCall('claimAntsFor', account, source, epochs);
      return 'ants-for-hash';
    }),
    antsOwed: vi.fn(async () => 0n),
    claimOwedAnts: vi.fn(async () => 'owed-hash'),
    antsTransferable: vi.fn(async () => true),
    // Another account takes the operator fee and the remainder unless a test says otherwise.
    operatorFeeBps: vi.fn(async () => 1_000n),
    // The fee fixed for each (emissions contract, epoch): the current one unless a test says otherwise.
    epochOperatorFeeBps: vi.fn(async (_source: string, _epoch: number) => client.operatorFeeBps()),
    operatorFeeRecipient: vi.fn(async (): Promise<string> => operator),
    remainderRecipient: vi.fn(async (): Promise<string> => operator),
    epochTotalWeight: vi.fn(async (source: string, epoch: number) => (earned(source, epoch) ? 10n : 0n)),
    payout: '0x0000000000000000000000000000000000000000',
    payoutOf: vi.fn(async (): Promise<string> => client.payout),
    setPayout: vi.fn(async (_signer: unknown, authorization: { payout: string }) => { client.payout = authorization.payout; return 'link-hash'; }),
  };
  const code = new Map<string, string>([[pool, POOL_CODE]]);
  const created = new Set<string>([pool]);
  multicall.client = client as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  multicall.calls = [];
  multicall.blockTags = [];
  const chain = { chainId: 'base-local', evmChainId: 31337, colonyPoolAddresses: pools };
  const configured = new Set(pools.map((a) => a.toLowerCase()));
  const linkedWorkers = new Map<string, string[]>();
  const ctx = {
    address: wallet.address,
    chain,
    // The dashboard's own stack: colony pool reads never use it (the pool's registry names its source).
    stack: async () => { throw new Error('stack read'); },
    colonyPoolAddresses: () => (chain.colonyPoolAddresses ?? []).map((a) => a.toLowerCase()),
    rememberColonyPool: vi.fn(async (address: string) => {
      if (!chain.colonyPoolAddresses.some((a) => a.toLowerCase() === address.toLowerCase())) chain.colonyPoolAddresses = [...chain.colonyPoolAddresses, address];
    }),
    colonyPoolWorkers: (address: string) => linkedWorkers.get(address.toLowerCase()) ?? [],
    rememberColonyPoolWorker: async (address: string, linked: string) => {
      linkedWorkers.set(address.toLowerCase(), [...(linkedWorkers.get(address.toLowerCase()) ?? []), linked.toLowerCase()]);
    },
    isLinkedColonyPool: (address: string) => chain.colonyPoolAddresses.some((a) => a.toLowerCase() === address.toLowerCase()) && !configured.has(address.toLowerCase()),
    forgetColonyPool: async (address: string) => {
      if (configured.has(address.toLowerCase())) throw new Error('Only a colony pool linked from this dashboard can be forgotten here');
      chain.colonyPoolAddresses = chain.colonyPoolAddresses.filter((a) => a.toLowerCase() !== address.toLowerCase());
    },
    colonyPool: () => client,
    provider: () => ({
      getCode: async (address: string) => code.get(address.toLowerCase()) ?? '0x',
      call: async (tx: { to: string; data: string }) => {
        if (tx.to !== FACTORY) throw new Error(`unexpected call to ${tx.to}`);
        return `0x${(created.has(`0x${tx.data.slice(-40)}`) ? '1' : '0').padStart(64, '0')}`;
      },
      // Every pull confirms in block 42.
      getTransactionReceipt: vi.fn(async () => ({ blockNumber: 42 })),
    }),
    requireSigner: () => wallet,
  } as unknown as AntsContext;
  return { ctx, client, code, created, chain, isPulled: () => pulled, listUnpulled: (...pairs: Array<{ source: string; epoch: number }>) => { unpulled = pairs; } };
}

const report = vi.fn(async () => {});

describe('colony pool rewards', () => {
  it('reports USDC and ANTS each configured pool owes the wallet', async () => {
    const { ctx } = fixture();
    await expect(colonyPools(ctx)).resolves.toEqual({
      pools: [{ address: pool, usdcOwed: '2500', antsOwed: '7', antsEpochs: fromCurrent(4), pulls: fromCurrent(), forgettable: false }],
    });
  });

  it('claims USDC and the epochs with ANTS owed', async () => {
    const { ctx, client } = fixture();
    await expect(claimColonyPool(ctx, { pool, usdc: true, ants: true }, report)).resolves.toEqual({ hashes: ['usdc-hash', 'ants-hash'] });
    expect(client.claimAnts).toHaveBeenCalledWith(wallet, emissions, [4]);
  });

  it('counts and claims the ANTS the pool owes the wallet outright (operator fee)', async () => {
    const { ctx, client } = fixture();
    client.antsOwed.mockResolvedValue(5n);
    expect((await colonyPools(ctx)).pools[0]!).toMatchObject({ antsOwed: '12', outrightAnts: '5', antsEpochs: fromCurrent(4) });
    await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).resolves.toEqual({ hashes: ['ants-hash', 'owed-hash'] });
    expect(client.claimOwedAnts).toHaveBeenCalledWith(wallet);
  });

  it('keeps ANTS owed outright while ANTS transfers are closed', async () => {
    const { ctx, client } = fixture();
    client.antsOwed.mockResolvedValue(5n);
    client.antsTransferable.mockResolvedValue(false);
    await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).rejects.toThrow(/until ANTS transfers open/);
    expect(client.claimOwedAnts).not.toHaveBeenCalled();
  });

  it('pulls the pool\'s emissions for earned but unfunded epochs before claiming ANTS', async () => {
    const { ctx, client } = fixture([pool], [5]);
    expect((await colonyPools(ctx)).pools[0]!.pulls).toEqual(fromCurrent(5));
    await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).resolves.toEqual({ hashes: ['pull-hash', 'ants-hash'] });
    // Named by source, though it is the current one: an upgrade while the wallet approves can't redirect it.
    expect(client.claimEpochEmissions).toHaveBeenCalledWith(wallet, emissions, [5]);
    expect(client.claimAnts).toHaveBeenCalledWith(wallet, emissions, [4, 5]);
  });

  it('never offers to pull an epoch the emissions contract has no reward for', async () => {
    const { ctx, client } = fixture([pool], [2, 5], [2]);
    expect((await colonyPools(ctx)).pools[0]!.pulls).toEqual(fromCurrent(5));
    await claimColonyPool(ctx, { pool, usdc: false, ants: true }, report);
    expect(client.claimEpochEmissions).toHaveBeenCalledTimes(1);
    expect(client.claimEpochEmissions).toHaveBeenCalledWith(wallet, emissions, [5]);
  });

  it('never pulls an epoch that has not ended, though the pool lists it', async () => {
    const { ctx, client, listUnpulled } = fixture([pool], [5]);
    // Epoch 6 is the current one: the pool credited weight in it, but its emissions aren't final.
    listUnpulled(...fromCurrent(5, 6));
    client.epochWeight.mockImplementation(async (_source: string, epoch: number) => (epoch >= 4 ? 10n : 0n));
    expect((await colonyPools(ctx)).pools[0]!.pulls).toEqual(fromCurrent(5));
    await claimColonyPool(ctx, { pool, usdc: false, ants: true }, report);
    expect(client.claimEpochEmissions).toHaveBeenCalledWith(wallet, emissions, [5]);
  });

  it('keeps a pull whose upstream reward cannot be read, listed or not, so the claim pulls it and the pool says why', async () => {
    const { ctx, client } = fixture([pool], [5]);
    client.pendingEmissions.mockImplementation(async () => undefined as unknown as bigint);
    expect((await colonyPools(ctx)).pools[0]!.pulls).toEqual(fromCurrent(5));
    // The fee recipient with no weight of its own keeps it too, and every finished epoch the pool doesn't list:
    // any of them may pay it outright, so none is dropped for an unreadable reward.
    client.epochWeight.mockResolvedValue(0n);
    client.operatorFeeRecipient.mockResolvedValue(wallet.address);
    expect((await colonyPools(ctx)).pools[0]!.pulls).toEqual(fromCurrent(0, 1, 2, 3, 4, 5));
  });

  it('marks the pool unreadable rather than hide pulls when its unpulled list cannot be read', async () => {
    const { ctx, client } = fixture([pool], [5]);
    client.unpulledEpochAt.mockImplementation(async () => undefined);
    expect((await colonyPools(ctx)).pools[0]!).toMatchObject({ usdcOwed: '2500', antsError: expect.stringMatching(/unpulledEpochAt unavailable/) });
  });

  describe('after the registry replaced its emissions contract', () => {
    const previous = '0x00000000000000000000000000000000000000e1';

    /** The wallet earned in epoch 3 under `previous` (ended there by epoch 5), which alone holds its reward. */
    function replaced() {
      const made = fixture([pool], [3], [3]);
      made.client.sources = [previous, emissions];
      made.client.unfundedSource = previous;
      made.listUnpulled({ source: previous, epoch: 3 });
      const at = made.client as Record<string, unknown>;
      at[`${previous}:currentEpoch`] = vi.fn(async () => 5n);
      at[`${previous}:pendingEmissions`] = vi.fn(async (_account: string, epochs: number[]) => (epochs[0] === 3 && !made.isPulled() ? 5n : 0n));
      return made;
    }

    it('pulls a reward only the previous emissions contract holds from that contract, then claims each contract\'s epochs from it', async () => {
      const { ctx, client } = replaced();
      expect((await colonyPools(ctx)).pools[0]!.pulls).toEqual([{ source: previous, epoch: 3 }]);
      await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).resolves.toEqual({ hashes: ['pull-hash', 'ants-hash', 'ants-hash'] });
      expect(client.claimEpochEmissions).toHaveBeenCalledWith(wallet, previous, [3]);
      // Claimed from a read after the pull: epoch 3 of `previous` is funded now. One claim per emissions contract.
      expect(client.claimAnts.mock.calls.map(([, source, epochs]) => [source, epochs])).toEqual([[previous, [3]], [emissions, [4]]]);
    });

    it('keeps the same epoch of two emissions contracts apart: pulls the previous one\'s though the current one\'s is funded', async () => {
      const { ctx, client, listUnpulled } = replaced();
      listUnpulled({ source: previous, epoch: 4 });
      client.epochWeight.mockImplementation(async (_source: string, epoch: number) => (epoch === 4 ? 10n : 0n));
      (client as Record<string, unknown>)[`${previous}:pendingEmissions`] = vi.fn(async (_account: string, epochs: number[]) => (epochs[0] === 4 ? 5n : 0n));
      expect((await colonyPools(ctx)).pools[0]!).toMatchObject({ antsEpochs: fromCurrent(4), pulls: [{ source: previous, epoch: 4 }] });
    });

    it('pulls by each emissions contract\'s own clock: an epoch ended there counts, one still running does not', async () => {
      const { ctx, client, listUnpulled } = replaced();
      // `previous` is at epoch 9: its epoch 7 ended (though the current contract is only at 6), its epoch 9 has not.
      (client as Record<string, unknown>)[`${previous}:currentEpoch`] = vi.fn(async () => 9n);
      (client as Record<string, unknown>)[`${previous}:pendingEmissions`] = vi.fn(async () => 5n);
      listUnpulled({ source: previous, epoch: 7 }, { source: previous, epoch: 9 });
      client.epochWeight.mockImplementation(async (source: string, epoch: number) =>
        ((source === emissions && epoch === 4) || (source === previous && epoch >= 7) ? 10n : 0n));
      expect((await colonyPools(ctx)).pools[0]!.pulls).toEqual([{ source: previous, epoch: 7 }]);
      // The weight of an epoch past the current contract's clock is read too, on the contract it ended on alone.
      expect(client.epochWeight).toHaveBeenCalledWith(previous, 7, wallet.address);
      expect(client.epochWeight).not.toHaveBeenCalledWith(previous, 9, wallet.address);
      expect(client.epochWeight).not.toHaveBeenCalledWith(emissions, 7, wallet.address);
    });

    it('keeps claiming an epoch past the current contract\'s clock that the previous one funded, after its pull unlists it', async () => {
      const { ctx, client, listUnpulled, isPulled } = replaced();
      // `previous` is at epoch 9; the wallet earned in its epoch 7, which the current contract (at 6) hasn't reached.
      (client as Record<string, unknown>)[`${previous}:currentEpoch`] = vi.fn(async () => 9n);
      (client as Record<string, unknown>)[`${previous}:pendingEmissions`] = vi.fn(async () => (isPulled() ? 0n : 5n));
      listUnpulled({ source: previous, epoch: 7 });
      client.epochWeight.mockImplementation(async (source: string, epoch: number) =>
        ((source === emissions && epoch === 4) || (source === previous && epoch === 7) ? 10n : 0n));
      client.pendingAnts.mockImplementation(async (_account: string, source: string, epochs: number[]) =>
        (source === emissions && epochs[0] === 4 ? 7n : source === previous && epochs[0] === 7 && isPulled() ? 3n : 0n));
      expect((await colonyPools(ctx)).pools[0]!).toMatchObject({ antsEpochs: fromCurrent(4), pulls: [{ source: previous, epoch: 7 }] });
      await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).resolves.toEqual({ hashes: ['pull-hash', 'ants-hash', 'ants-hash'] });
      expect(client.claimAnts.mock.calls.map(([, source, epochs]) => [source, epochs])).toEqual([[previous, [7]], [emissions, [4]]]);
      // A later read (another session, or the payments page reloading) still finds it, though the pool no longer lists it.
      expect(client.unpulledEpochCount).toHaveLastResolvedWith(0n);
      expect((await colonyPools(ctx)).pools[0]!).toMatchObject({ antsOwed: '10', antsEpochs: [{ source: previous, epoch: 7 }, ...fromCurrent(4)], pulls: [] });
    });

    it('marks the pool unreadable rather than hide those epochs when its emissions contracts cannot be read', async () => {
      const { ctx, client } = replaced();
      client.emissionsSourceAt.mockImplementation(async () => undefined);
      expect((await colonyPools(ctx)).pools[0]!).toMatchObject({ usdcOwed: '2500', antsError: expect.stringMatching(/emissionsSourceAt unavailable/) });
    });

    it('never pulls from an emissions contract the pool does not list', async () => {
      const { ctx, client, listUnpulled } = replaced();
      listUnpulled();
      expect((await colonyPools(ctx)).pools[0]!.pulls).toEqual([]);
      expect((client as Record<string, ReturnType<typeof vi.fn>>)[`${previous}:pendingEmissions`]).not.toHaveBeenCalled();
    });

    it('pulls the previous contract\'s rewarded epochs for the fee recipient, whatever its weight', async () => {
      const { ctx, client } = replaced();
      client.epochWeight.mockResolvedValue(0n);
      client.pendingEmissions.mockResolvedValue(0n);
      client.operatorFeeRecipient.mockResolvedValue(wallet.address);
      expect((await colonyPools(ctx)).pools[0]!.pulls).toEqual([{ source: previous, epoch: 3 }]);
    });

    it('scans the previous contract\'s finished epochs too for a wallet a pull credits outright, though the pool lists none', async () => {
      const { ctx, client, listUnpulled } = replaced();
      listUnpulled();
      client.epochWeight.mockResolvedValue(0n);
      client.pendingEmissions.mockResolvedValue(0n);
      client.operatorFeeRecipient.mockResolvedValue(wallet.address);
      expect((await colonyPools(ctx)).pools[0]!.pulls).toEqual([{ source: previous, epoch: 3 }]);
      await claimColonyPool(ctx, { pool, usdc: false, ants: true }, report);
      expect(client.claimEpochEmissions).toHaveBeenCalledWith(wallet, previous, [3]);
    });

    it('stops at a pull the user cancels in the wallet: no later pull or claim asks for approval', async () => {
      const { ctx, client, listUnpulled } = replaced();
      // Two pulls, one per emissions contract, then the ANTS claim.
      listUnpulled({ source: previous, epoch: 3 }, ...fromCurrent(5));
      client.epochWeight.mockImplementation(async (source: string, epoch: number) =>
        ((source === previous ? epoch === 3 : epoch === 4 || epoch === 5) ? 10n : 0n));
      client.pendingEmissions.mockResolvedValue(5n);
      client.claimEpochEmissions.mockRejectedValueOnce(new WalletStepError('You cancelled this wallet request. No transaction was submitted.'));
      report.mockClear();
      // The USDC confirmed first: it stays claimed, and the cancellation is the claim's last step.
      await expect(claimColonyPool(ctx, { pool, usdc: true, ants: true }, report)).resolves.toEqual({ hashes: ['usdc-hash'] });
      expect(client.claimEpochEmissions).toHaveBeenCalledTimes(1);
      expect(client.claimAnts).not.toHaveBeenCalled();
      expect(report).toHaveBeenLastCalledWith(expect.stringMatching(/ANTS not claimed: You cancelled/));
      // With nothing confirmed, the cancellation is the claim's error.
      client.claimEpochEmissions.mockRejectedValueOnce(new WalletStepError('You rejected the wallet request. This request was not submitted.'));
      await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).rejects.toThrow(/You rejected/);
      expect(client.claimEpochEmissions).toHaveBeenCalledTimes(2);
      expect(client.claimAnts).not.toHaveBeenCalled();
    });

    it('reads the current emissions contract\'s clock from the contract the pool\'s registry names, at the ledger\'s block', async () => {
      const { ctx, client, listUnpulled } = replaced();
      // The pool's registry has moved on to `newer`, whose clock (3) is behind the previous contract's;
      // the dashboard's own stack is never asked (the fixture's throws).
      const newer = '0x00000000000000000000000000000000000000e2';
      client.currentSource = newer;
      client.registryEmissions = newer;
      client.sources = [previous, emissions, newer];
      const at = client as Record<string, unknown>;
      at[`${newer}:currentEpoch`] = vi.fn(async () => 3n);
      at[`${newer}:pendingEmissions`] = vi.fn(async () => 5n);
      // Epoch 2 of `newer` ended there; its epoch 3 is still running, though the other contracts are past it.
      listUnpulled({ source: newer, epoch: 2 }, { source: newer, epoch: 3 });
      client.epochWeight.mockImplementation(async (source: string, epoch: number) =>
        ((source === emissions && epoch === 4) || (source === newer && epoch >= 2) ? 10n : 0n));
      expect((await colonyPools(ctx)).pools[0]!.pulls).toEqual([{ source: newer, epoch: 2 }]);
      expect(client.epochWeight).not.toHaveBeenCalledWith(newer, 3, wallet.address);
      // After the pull, the registry and every clock are read at the pull's block, like the ledger.
      multicall.calls = [];
      multicall.blockTags = [];
      report.mockClear();
      await claimColonyPool(ctx, { pool, usdc: false, ants: true }, report);
      expect(client.claimEpochEmissions).toHaveBeenCalledWith(wallet, newer, [2]);
      expect(report).toHaveBeenCalledWith('Colony pool emissions pulled for finished epochs', 'pull-hash');
      const readAt = (method: string) => multicall.calls.flatMap((called, index) => (called === method ? [multicall.blockTags[index]] : []));
      expect(readAt('registry')).toEqual([undefined, 42]);
      expect(readAt('emissions')).toEqual([undefined, 42]);
      expect(readAt('currentEpoch')).toEqual([undefined, 42]);
      expect(readAt('unpulledEpochCount')).toEqual([undefined, 42]);
    });

    it('marks the pool unreadable rather than hide those rewards when the previous contract\'s epoch cannot be read', async () => {
      const { ctx, client } = replaced();
      (client as Record<string, unknown>)[`${previous}:currentEpoch`] = vi.fn(async () => undefined);
      expect((await colonyPools(ctx)).pools[0]!).toMatchObject({ usdcOwed: '2500', antsError: expect.stringMatching(/currentEpoch unavailable/) });
    });
  });

  /** A wallet with no USDC and no weight in any epoch; the emissions contract holds a reward for `rewarded`. */
  function withoutWeight(rewarded: number[]) {
    const made = fixture();
    let pulled = false;
    made.client.usdcBalance.mockResolvedValue(0n);
    made.client.epochWeight.mockResolvedValue(0n);
    made.client.pendingEmissions.mockImplementation(async (_account: string, epochs: number[]) => (rewarded.includes(epochs[0]!) && !pulled ? 5n : 0n));
    const pull = made.client.claimEpochEmissions.getMockImplementation()!;
    made.client.claimEpochEmissions.mockImplementation(async (...args) => { const hash = await pull(...args); pulled = true; return hash; });
    // The pull credits the wallet outright.
    made.client.antsOwed.mockImplementation(async () => (pulled ? 2n : 0n));
    return made;
  }

  it('pulls the emissions that pay the operator fee for a wallet with no weight of its own, then claims it', async () => {
    const { ctx, client } = withoutWeight([3]);
    client.operatorFeeRecipient.mockResolvedValue(wallet.address);
    expect((await colonyPools(ctx)).pools[0]!).toMatchObject({ usdcOwed: '0', antsOwed: '0', antsEpochs: [], pulls: fromCurrent(3) });
    await expect(claimColonyPool(ctx, { pool, usdc: true, ants: true }, report)).resolves.toEqual({ hashes: ['pull-hash', 'owed-hash'] });
    expect(client.claimEpochEmissions).toHaveBeenCalledWith(wallet, emissions, [3]);
    expect(client.claimOwedAnts).toHaveBeenCalledWith(wallet);
    expect(client.claimAnts).not.toHaveBeenCalled();
  });

  it('reads each epoch\'s upstream reward once for a fee wallet that also earned in unfunded epochs', async () => {
    const { ctx, client } = fixture([pool], [2, 3]);
    client.operatorFeeRecipient.mockResolvedValue(wallet.address);
    const view = await colonyPools(ctx);
    expect(view.pools[0]!.pulls).toEqual(fromCurrent(0, 1, 2, 3, 4, 5));
    expect(multicall.calls.filter((method) => method === 'pendingEmissions')).toHaveLength(1);
    expect(client.pendingEmissions).toHaveBeenCalledTimes(6);
  });

  it('takes no epochs whose fee was zero for a fee recipient', async () => {
    const { ctx, client } = fixture();
    client.operatorFeeRecipient.mockResolvedValue(wallet.address);
    client.operatorFeeBps.mockResolvedValue(0n);
    expect((await colonyPools(ctx)).pools[0]!).toMatchObject({ pulls: [] });
  });

  it('finds the epochs that took a fee though the current fee is zero, and pulls only those', async () => {
    const { ctx, client } = fixture();
    client.operatorFeeRecipient.mockResolvedValue(wallet.address);
    client.operatorFeeBps.mockResolvedValue(0n);
    client.epochOperatorFeeBps.mockImplementation(async (_source: string, epoch: number) => (epoch === 2 || epoch === 3 ? 1_000n : 0n));
    expect((await colonyPools(ctx)).pools[0]!).toMatchObject({ pulls: fromCurrent(2, 3) });
  });

  it('pulls, for the remainder recipient, only the epochs nobody earned in, then claims their ANTS', async () => {
    const { ctx, client } = withoutWeight([2, 3]);
    client.remainderRecipient.mockResolvedValue(wallet.address);
    // Workers earned in epoch 2: its ANTS are theirs. Nobody did in epoch 3.
    client.epochTotalWeight.mockImplementation(async (source: string, epoch: number) => (source === emissions && epoch === 2 ? 10n : 0n));
    expect((await colonyPools(ctx)).pools[0]!).toMatchObject({ antsOwed: '0', pulls: fromCurrent(3) });
    await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).resolves.toEqual({ hashes: ['pull-hash', 'owed-hash'] });
    expect(client.claimEpochEmissions).toHaveBeenCalledWith(wallet, emissions, [3]);
    expect(client.claimOwedAnts).toHaveBeenCalledWith(wallet);
  });

  it('marks a pool unreadable when its fee or remainder recipient cannot be read', async () => {
    const { ctx, client } = fixture();
    client.remainderRecipient.mockImplementation(async () => undefined as unknown as string);
    expect((await colonyPools(ctx)).pools[0]!).toMatchObject({ usdcOwed: '2500', antsError: expect.stringMatching(/remainderRecipient unavailable/) });
  });

  it('claims USDC but keeps ANTS owed while ANTS transfers are closed', async () => {
    const { ctx, client } = fixture();
    client.antsTransferable.mockResolvedValue(false);
    await expect(claimColonyPool(ctx, { pool, usdc: true, ants: true }, report)).resolves.toEqual({ hashes: ['usdc-hash'] });
    expect(client.claimAnts).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(expect.stringMatching(/until ANTS transfers open/));
    await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).rejects.toThrow(/until ANTS transfers open/);
  });

  it('stops at a sent pull it cannot check: no later pull or claim asks for approval, and the hash is reported', async () => {
    const { ctx, client, listUnpulled } = fixture([pool], [5]);
    listUnpulled(...fromCurrent(5), { source: '0x00000000000000000000000000000000000000e1', epoch: 2 });
    client.sources = [emissions, '0x00000000000000000000000000000000000000e1'];
    (client as Record<string, unknown>)['0x00000000000000000000000000000000000000e1:currentEpoch'] = vi.fn(async () => 5n);
    client.epochWeight.mockImplementation(async (_source: string, epoch: number) => (epoch === 2 || epoch === 4 || epoch === 5 ? 10n : 0n));
    const sentHash = `0x${'ab'.repeat(32)}`;
    // The browser signer's answer when the wallet sent the pull but its receipt can't be read.
    client.claimEpochEmissions.mockRejectedValueOnce(new WalletStepError(`Transaction ${sentHash} was sent, but the RPC endpoints could not check it. It may have gone through; check it in your wallet or the explorer before retrying.`));
    report.mockClear();
    await expect(claimColonyPool(ctx, { pool, usdc: true, ants: true }, report)).resolves.toEqual({ hashes: ['usdc-hash'] });
    expect(client.claimEpochEmissions).toHaveBeenCalledTimes(1);
    expect(client.claimAnts).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalledWith(expect.stringMatching(/not pulled yet/));
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining(`ANTS not claimed: Transaction ${sentHash} was sent`));
  });

  it('still claims funded epochs when pulling emissions fails', async () => {
    const { ctx, client } = fixture([pool], [5]);
    client.claimEpochEmissions.mockRejectedValueOnce(new Error('EmissionsLocked'));
    await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).resolves.toEqual({ hashes: ['ants-hash'] });
    expect(client.claimAnts).toHaveBeenCalledWith(wallet, emissions, [4]);
  });

  it('claims from a read at the pull\'s block, not from an RPC that has not seen the pull yet', async () => {
    const { ctx, client, isPulled } = fixture([pool], [5]);
    // An endpoint behind the pull still answers "latest" with the pre-pull pool; the receipt's block has it.
    client.pendingAnts.mockImplementation(async (_account: string, _source: string, epochs: number[]) => {
      if (epochs[0] === 4) return 7n;
      return epochs[0] === 5 && isPulled() && multicall.at === 42 ? 3n : 0n;
    });
    await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).resolves.toEqual({ hashes: ['pull-hash', 'ants-hash'] });
    expect(client.claimAnts).toHaveBeenCalledWith(wallet, emissions, [4, 5]);
    expect(multicall.blockTags).toContain(42);
  });

  it('reports the ANTS unclaimed, keeping what confirmed, when the pull\'s receipt cannot be read back', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, client } = fixture([pool], [5]);
      const provider = ctx.provider() as unknown as { getTransactionReceipt: ReturnType<typeof vi.fn> };
      (ctx as unknown as { provider: () => unknown }).provider = () => provider;
      provider.getTransactionReceipt.mockResolvedValue(null);
      report.mockClear();
      const claiming = claimColonyPool(ctx, { pool, usdc: true, ants: true }, report);
      await vi.runAllTimersAsync();
      await expect(claiming).resolves.toEqual({ hashes: ['usdc-hash', 'pull-hash'] });
      expect(client.claimAnts).not.toHaveBeenCalled();
      expect(report).toHaveBeenLastCalledWith(expect.stringMatching(/ANTS not claimed: Could not read the pull's receipt/));
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the current emissions contract on a pull before the pool settled under it', async () => {
    const { ctx, client } = withoutWeight([3]);
    client.sources = [];
    client.remainderRecipient.mockResolvedValue(wallet.address);
    client.epochTotalWeight.mockResolvedValue(0n);
    expect((await colonyPools(ctx)).pools[0]!.pulls).toEqual(fromCurrent(3));
    await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).resolves.toEqual({ hashes: ['pull-hash', 'owed-hash'] });
    expect(client.claimEpochEmissions).toHaveBeenCalledWith(wallet, emissions, [3]);
  });

  it('reports a pull the pool refuses once the registry moved on from the contract it names', async () => {
    const { ctx, client } = withoutWeight([3]);
    client.sources = [];
    client.remainderRecipient.mockResolvedValue(wallet.address);
    client.epochTotalWeight.mockResolvedValue(0n);
    // The registry switched after the read: the pull still names the contract read, which the pool now refuses.
    client.registryEmissions = '0x00000000000000000000000000000000000000e2';
    report.mockClear();
    await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).rejects.toThrow(/Nothing to claim/);
    expect(client.claimEpochEmissions).toHaveBeenCalledWith(wallet, emissions, [3]);
    expect(client.claimOwedAnts).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(expect.stringMatching(/emissions not pulled yet: UnknownEmissionsSource/));
  });

  it('claims USDC even when an ANTS read fails, and reports the ANTS failure as its own step', async () => {
    const { ctx, client } = fixture();
    client.epochWeight.mockRejectedValue(new Error('rpc down'));
    await expect(claimColonyPool(ctx, { pool, usdc: true, ants: false }, report)).resolves.toEqual({ hashes: ['usdc-hash'] });
    expect(client.epochWeight).not.toHaveBeenCalled();
    report.mockClear();
    await expect(claimColonyPool(ctx, { pool, usdc: true, ants: true }, report)).resolves.toEqual({ hashes: ['usdc-hash'] });
    expect(report).toHaveBeenCalledWith(expect.stringMatching(/ANTS not claimed: rpc down/));
    await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).rejects.toThrow();
  });

  it('reads only the pool being claimed', async () => {
    const other = Wallet.createRandom().address.toLowerCase();
    const { ctx, client } = fixture([pool, other]);
    const opened: string[] = [];
    (ctx as unknown as { colonyPool: (address: string) => typeof client }).colonyPool = (address: string) => { opened.push(address.toLowerCase()); return client; };
    await claimColonyPool(ctx, { pool, usdc: true, ants: false }, report);
    expect(new Set(opened)).toEqual(new Set([pool.toLowerCase()]));
  });

  it('fails a link whose save failed, and saves it when the same code is submitted again', async () => {
    const { ctx, client } = fixture([]);
    const remember = ctx.rememberColonyPool.bind(ctx);
    let failed = false;
    (ctx as unknown as { rememberColonyPool: (address: string) => Promise<void> }).rememberColonyPool = async (address: string) => {
      if (!failed) { failed = true; throw new Error('disk full'); }
      await remember(address);
    };
    await expect(linkWorkerPayout(ctx, { code: linkCode() }, report)).rejects.toThrow(/linked, but .*could not save.*disk full.*submit the same code again/);
    expect(report).toHaveBeenCalledWith('Mac linked: its earnings now pay to this wallet', 'link-hash');
    expect(ctx.colonyPoolAddresses()).toEqual([]);
    // The retry finds the link recorded, sends nothing, and saves.
    await expect(linkWorkerPayout(ctx, { code: linkCode() }, report)).resolves.toEqual({ hash: null, pool, worker });
    expect(client.setPayout).toHaveBeenCalledTimes(1);
    expect(ctx.colonyPoolAddresses()).toEqual([pool]);
    expect(ctx.colonyPoolWorkers(pool)).toEqual([worker]);
  });

  it('finds and claims ANTS from every finished epoch, in batches the contract accepts', async () => {
    const { ctx, client } = fixture();
    // Earned in epoch 4 (long past any recent window) and in each of epochs 40..79.
    const earned = (epoch: number) => epoch === 4 || (epoch >= 40 && epoch < 80);
    client.clock = 100;
    client.epochWeight.mockImplementation(async (_source: string, epoch: number) => (earned(epoch) ? 10n : 0n));
    client.pendingAnts.mockImplementation(async (_account: string, _source: string, epochs: number[]) => (earned(epochs[0]!) ? 1n : 0n));
    const view = (await colonyPools(ctx)).pools[0]!;
    expect(view.antsEpochs).toEqual(fromCurrent(4, ...Array.from({ length: 40 }, (_, i) => 40 + i)));
    expect(view.antsOwed).toBe('41');
    await claimColonyPool(ctx, { pool, usdc: false, ants: true }, report);
    expect(client.claimAnts.mock.calls.map(([, source]) => source)).toEqual([emissions, emissions]);
    expect(client.claimAnts.mock.calls.map(([, , epochs]) => epochs)).toEqual([
      [4, ...Array.from({ length: 31 }, (_, i) => 40 + i)],
      Array.from({ length: 9 }, (_, i) => 71 + i),
    ]);
    // Epochs with no weight are never asked about beyond their weight.
    expect(client.pendingAnts).toHaveBeenCalledTimes(82);
    // A hundred epochs' weights are one batched read, not a hundred calls.
    expect(multicall.calls.filter((method) => method === 'epochWeight')).toHaveLength(2);
  });

  it('marks a pool unreadable instead of showing zero when a batched epoch read fails', async () => {
    const { ctx, client } = fixture();
    client.pendingAnts.mockImplementation(async () => undefined as unknown as bigint);
    const [view] = (await colonyPools(ctx)).pools;
    // Its USDC still shows, and is claimable: only the ANTS are unknown.
    expect(view).toMatchObject({ address: pool, usdcOwed: '2500', antsOwed: '0', antsEpochs: [], pulls: [], antsError: expect.stringMatching(/pendingAnts unavailable/) });
    expect(view).not.toHaveProperty('error');
    // USDC doesn't depend on epoch reads: it is still claimed, and the ANTS read failure is reported.
    await expect(claimColonyPool(ctx, { pool, usdc: true, ants: true }, report)).resolves.toEqual({ hashes: ['usdc-hash'] });
    await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).rejects.toThrow(/pendingAnts unavailable/);
  });

  it('marks the pool\'s ANTS unreadable when the current emissions contract\'s own clock cannot be read', async () => {
    const { ctx, client } = fixture();
    client.currentEpoch.mockResolvedValue(undefined);
    expect((await colonyPools(ctx)).pools[0]!).toMatchObject({ usdcOwed: '2500', antsError: expect.stringMatching(/currentEpoch unavailable/) });
  });

  it('keeps the USDC shown and claimable when the pool\'s registry cannot be read', async () => {
    const { ctx, client } = fixture();
    client.emissions.mockRejectedValue(new Error('emissions() reverted'));
    const [view] = (await colonyPools(ctx)).pools;
    expect(view).toMatchObject({ address: pool, usdcOwed: '2500', antsOwed: '0', antsEpochs: [], pulls: [], antsError: expect.stringMatching(/emissions\(\) reverted/) });
    expect(view).not.toHaveProperty('error');
    await expect(claimColonyPool(ctx, { pool, usdc: true, ants: false }, report)).resolves.toEqual({ hashes: ['usdc-hash'] });
  });

  it('refuses a pool whose epochs and linked Macs together take too many reads, before building any read list', async () => {
    const { ctx, client } = fixture();
    // Each count is within its own limit: a clock of 5,000 epochs and four linked Macs paying this wallet.
    client.clock = 5_000;
    const macs = ['0x00000000000000000000000000000000000000c1', '0x00000000000000000000000000000000000000c2', '0x00000000000000000000000000000000000000c3', '0x00000000000000000000000000000000000000c4'];
    for (const mac of macs) await ctx.rememberColonyPoolWorker(pool, mac);
    client.payout = wallet.address;
    const [view] = (await colonyPools(ctx)).pools;
    expect(view).toMatchObject({ address: pool, usdcOwed: '2500', antsEpochs: [], pulls: [], antsError: expect.stringMatching(/60000 reads/) });
    expect(view).not.toHaveProperty('error');
    expect(client.epochWeight).not.toHaveBeenCalled();
    expect(multicall.calls).not.toContain('epochWeight');

    // With two of the Macs paying another wallet, the same epochs fit.
    client.payoutOf.mockImplementation(async (...args: unknown[]) => (macs.slice(2).includes(args[0] as string) ? operator : wallet.address));
    const [fits] = (await colonyPools(ctx)).pools;
    expect(fits).not.toHaveProperty('antsError');
    expect(fits!.antsEpochs).toEqual(fromCurrent(4));
  });

  it('shares one read budget across every colony pool', async () => {
    const [second, third] = ['0x00000000000000000000000000000000000000ab', '0x00000000000000000000000000000000000000ac'];
    const { ctx, client } = fixture([pool, second, third]);
    // 5,000 epochs take 20,000 reads: two pools fit, all three together don't.
    client.clock = 5_000;
    const { pools } = await colonyPools(ctx);
    expect(pools.map((entry) => entry.usdcOwed)).toEqual(['2500', '2500', '2500']);
    expect(pools.filter((entry) => entry.antsError?.match(/more than the \d+ left/))).toHaveLength(1);
    expect(pools.filter((entry) => entry.antsError === undefined && entry.antsEpochs.length === 1)).toHaveLength(2);
  });

  it('keeps showing valid pools when a remembered one cannot be read, and lets it be forgotten', async () => {
    const broken = '0x00000000000000000000000000000000000000cc';
    const { ctx, client } = fixture([pool]);
    await ctx.rememberColonyPool(broken);
    (client as Record<string, unknown>)[`${broken}:usdcBalance`] = vi.fn(async () => { throw new Error('missing revert data'); });
    const { pools } = await colonyPools(ctx);
    expect(pools.find((entry) => entry.address === pool)).toMatchObject({ usdcOwed: '2500', forgettable: false });
    expect(pools.find((entry) => entry.address === broken)).toMatchObject({ error: expect.stringMatching(/missing revert data/), forgettable: true });
    await expect(forgetColonyPool(ctx, { pool })).rejects.toThrow(/linked from this dashboard/);
    await expect(forgetColonyPool(ctx, { pool: broken })).resolves.toEqual({ pool: broken });
    expect(ctx.colonyPoolAddresses()).toEqual([pool]);
  });

  it('refuses pools the dashboard does not know', async () => {
    const { ctx } = fixture([]);
    await expect(claimColonyPool(ctx, { pool, usdc: true, ants: false }, report)).rejects.toThrow(/Unknown colony pool/);
  });

  it('rejects a link to an account without code, or to a contract that is not a colony pool, and never remembers it', async () => {
    const { ctx, client, code } = fixture([]);
    code.delete(pool);
    await expect(linkWorkerPayout(ctx, { code: linkCode() }, report)).rejects.toThrow(/not a contract/);
    code.set(pool, '0x6080');
    client.payoutOf.mockRejectedValueOnce(new Error('could not decode result data'));
    await expect(linkWorkerPayout(ctx, { code: linkCode() }, report)).rejects.toThrow(/not a colony pool/);
    expect(client.setPayout).not.toHaveBeenCalled();
    expect(ctx.colonyPoolAddresses()).toEqual([]);
  });

  it('rejects a link to a contract that answers payoutOf but is not a genuine colony pool, before trusting its answer', async () => {
    const { ctx, client, created } = fixture([]);
    // A look-alike with the same runtime code: answers payoutOf with the linking wallet, so it would pass as already linked.
    created.delete(pool);
    client.payout = wallet.address;
    report.mockClear();
    await expect(linkWorkerPayout(ctx, { code: linkCode() }, report)).rejects.toThrow(/not an Antseed colony pool/);
    expect(client.payoutOf).not.toHaveBeenCalled();
    expect(client.setPayout).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(ctx.colonyPoolAddresses()).toEqual([]);
  });

  it('rejects a link on a chain with no published colony pool factory unless the pool is configured', async () => {
    const { ctx, client, chain } = fixture([]);
    (chain as { chainId: string }).chainId = 'custom-chain';
    await expect(linkWorkerPayout(ctx, { code: linkCode() }, report)).rejects.toThrow(/No Antseed colony pool factory is published for chain custom-chain/);
    expect(client.setPayout).not.toHaveBeenCalled();
    // A pool the operator configured is trusted as configured, whoever created it.
    const configured = fixture([pool]);
    (configured.chain as { chainId: string }).chainId = 'custom-chain';
    configured.created.delete(pool);
    await expect(linkWorkerPayout(configured.ctx, { code: linkCode() }, report)).resolves.toMatchObject({ hash: 'link-hash', pool, worker });
  });

  it('saves a re-link even when this session still shows the pool', async () => {
    const { ctx, client } = fixture([]);
    await linkWorkerPayout(ctx, { code: linkCode() }, report);
    // Another session forgot it on disk; this one still shows it, and the Mac still pays here.
    expect(ctx.colonyPoolAddresses()).toEqual([pool]);
    await expect(linkWorkerPayout(ctx, { code: linkCode() }, report)).resolves.toEqual({ hash: null, pool, worker });
    expect(ctx.rememberColonyPool).toHaveBeenCalledTimes(2);
    expect(client.setPayout).toHaveBeenCalledTimes(1);
    expect(ctx.colonyPoolAddresses()).toEqual([pool]);
  });

  it('does not report or remember a link the pool did not record', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, client } = fixture([]);
      client.setPayout.mockImplementation(async () => 'link-hash');
      const linking = linkWorkerPayout(ctx, { code: linkCode() }, report);
      const settled = expect(linking).rejects.toThrow(/did not record this wallet/);
      await vi.runAllTimersAsync();
      await settled;
      expect(ctx.colonyPoolAddresses()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('finishes a link whose confirmed write was followed by a failed read, without resending it', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, client } = fixture([]);
      const reads = client.payoutOf.getMockImplementation()!;
      let failing = false;
      client.payoutOf.mockImplementation(async () => { if (failing) throw new Error('rpc timeout'); return reads(); });
      client.setPayout.mockImplementation(async (_signer: unknown, authorization: { payout: string }) => { client.payout = authorization.payout; failing = true; return 'link-hash'; });
      const linking = linkWorkerPayout(ctx, { code: linkCode() }, report);
      const settled = expect(linking).rejects.toThrow(/submit the same code again/);
      await vi.runAllTimersAsync();
      await settled;
      expect(ctx.colonyPoolAddresses()).toEqual([]);
      failing = false;
      await expect(linkWorkerPayout(ctx, { code: linkCode() }, report)).resolves.toEqual({ hash: null, pool, worker });
      expect(client.setPayout).toHaveBeenCalledTimes(1);
      expect(ctx.colonyPoolAddresses()).toEqual([pool]);
      expect(ctx.colonyPoolWorkers(pool)).toEqual([worker]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a payout read that fails right after the link confirms', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, client } = fixture([]);
      client.payoutOf.mockResolvedValueOnce('0x0000000000000000000000000000000000000000').mockRejectedValueOnce(new Error('rpc timeout'));
      const linking = linkWorkerPayout(ctx, { code: linkCode() }, report);
      await vi.runAllTimersAsync();
      await expect(linking).resolves.toMatchObject({ hash: 'link-hash' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('submits a Mac link from the payout wallet and starts showing its pool', async () => {
    const { ctx, client } = fixture([]);
    await expect(linkWorkerPayout(ctx, { code: linkCode() }, report)).resolves.toMatchObject({ hash: 'link-hash', pool, worker });
    expect(client.setPayout).toHaveBeenCalledWith(wallet, expect.objectContaining({ worker, payout: wallet.address }));
    expect(ctx.colonyPoolAddresses()).toEqual([pool]);
  });

  it('shows and claims the ANTS a Mac linked here earned before its link, while its payout is this wallet', async () => {
    const { ctx, client } = fixture([]);
    await linkWorkerPayout(ctx, { code: linkCode() }, report);
    // The Mac's own weight in epoch 1, older than its link moved; this wallet's own in epoch 4.
    client.epochWeight.mockImplementation(async (_source: string, epoch: number, account: string) =>
      (account === worker ? (epoch === 1 ? 10n : 0n) : epoch === 4 ? 10n : 0n));
    client.pendingAnts.mockImplementation(async (account: string, _source: string, epochs: number[]) =>
      (account === worker ? (epochs[0] === 1 ? 9n : 0n) : epochs[0] === 4 ? 7n : 0n));
    const view = (await colonyPools(ctx)).pools[0]!;
    expect(view).toMatchObject({ antsOwed: '16', antsEpochs: fromCurrent(4), workerAnts: [{ worker, antsOwed: '9', antsEpochs: fromCurrent(1) }] });
    await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).resolves.toEqual({ hashes: ['ants-hash', 'ants-for-hash'] });
    expect(client.claimAntsFor).toHaveBeenCalledWith(wallet, worker, emissions, [1]);
    // Linked elsewhere since: its ANTS are no longer this wallet's to claim.
    client.payout = Wallet.createRandom().address;
    expect((await colonyPools(ctx)).pools[0]!).not.toHaveProperty('workerAnts');
  });

  it('pulls and claims in one go the ANTS a linked Mac earned before its link in epochs not yet pulled', async () => {
    const { ctx, client, listUnpulled, isPulled } = fixture([]);
    await linkWorkerPayout(ctx, { code: linkCode() }, report);
    listUnpulled(...fromCurrent(2));
    // The Mac's only weight is in epoch 2, whose emissions the pool hasn't pulled yet.
    client.epochWeight.mockImplementation(async (_source: string, epoch: number, account: string) => (account === worker && epoch === 2 ? 10n : 0n));
    client.pendingAnts.mockImplementation(async (account: string, _source: string, epochs: number[]) =>
      (account === worker && epochs[0] === 2 && isPulled() ? 9n : 0n));
    const view = (await colonyPools(ctx)).pools[0]!;
    expect(view).toMatchObject({ pulls: fromCurrent(2), workerAnts: [{ worker, antsOwed: '0', antsEpochs: [] }] });
    await expect(claimColonyPool(ctx, { pool, usdc: false, ants: true }, report)).resolves.toEqual({ hashes: ['pull-hash', 'ants-for-hash'] });
    expect(client.claimEpochEmissions).toHaveBeenCalledWith(wallet, emissions, [2]);
    expect(client.claimAntsFor).toHaveBeenCalledWith(wallet, worker, emissions, [2]);
  });

  it('rejects a link for another wallet, another chain, or a malformed code', async () => {
    const { ctx, client } = fixture();
    await expect(linkWorkerPayout(ctx, { code: linkCode({ payout: Wallet.createRandom().address }) }, report)).rejects.toThrow(/connect that wallet/);
    await expect(linkWorkerPayout(ctx, { code: linkCode({ chainId: 8453 }) }, report)).rejects.toThrow(/chain 8453/);
    await expect(linkWorkerPayout(ctx, { code: 'not a code' }, report)).rejects.toThrow(/not a valid/);
    expect(client.setPayout).not.toHaveBeenCalled();
  });
});
