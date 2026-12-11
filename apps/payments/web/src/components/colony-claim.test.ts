import { describe, expect, it, vi } from 'vitest';
import { encodeFunctionData } from 'viem';
import { COLONY_POOL_ABI } from '@antseed/wallet-config/abis';
import type { ColonyState } from '../api';
import { claimColonyRewards, colonyAntsToClaim, colonyClaimable, colonyClaimComplete, colonyClaimIsPayout, colonyPulls, type ColonyClaimCall } from './colony-claim';
import { sendPoolTransaction, WalletStepError } from './pool-transaction';

const CURRENT = '0x8000000000000000000000000000000000000008';
const PREVIOUS = '0x9000000000000000000000000000000000000009';
/** An epoch of the current emissions contract, to pull or to claim ANTS of. */
const at = (epoch: number) => ({ source: CURRENT, epoch });

/** What the Mac app answers for its payout wallet on a verified pool, with `claim` over an empty one read at block 100 (after any pull here). */
function colony(claim: Partial<NonNullable<ColonyState['claim']>>, claimFresh = true): ColonyState {
  return {
    pool: '0x2000000000000000000000000000000000000002', poolCode: 'verified', worker: '0x4000000000000000000000000000000000000004',
    payout: '0x3000000000000000000000000000000000000003', account: '0x3000000000000000000000000000000000000003',
    claim: { usdc: '0', ants: '0', antsEpochs: [], unpulledEpochs: [], emissions: CURRENT, workerAntsEpochs: [], antsTransferable: true, outrightAnts: '0', block: 100, antsError: null, ...claim },
    claimFresh,
  };
}

describe('colonyAntsToClaim', () => {
  it('fails rather than claim nothing when the refresh after the emissions pull failed', () => {
    expect(() => colonyAntsToClaim(null)).toThrow(/Choose Claim again/);
  });

  it('fails rather than claim from the Mac app’s last read when its read of the pool failed', () => {
    const stale = colony({ ants: '5', unpulledEpochs: [at(2)] }, false);
    expect(() => colonyAntsToClaim(stale)).toThrow(/Choose Claim again/);
  });

  it('claims no ANTS while the pool cannot send them yet', () => {
    const fresh = colony({ usdc: '1', ants: '5', antsEpochs: [at(3)], workerAntsEpochs: [at(1)], antsTransferable: false });
    expect(colonyAntsToClaim(fresh)).toEqual({ antsEpochs: [], workerAntsEpochs: [], outright: false });
  });

  it('claims the epochs the fresh read lists', () => {
    const fresh = colony({ ants: '5', antsEpochs: [at(3), at(4)], workerAntsEpochs: [at(1)] });
    expect(colonyAntsToClaim(fresh)).toEqual({ antsEpochs: [{ source: CURRENT, epochs: [3, 4] }], workerAntsEpochs: [{ source: CURRENT, epochs: [1] }], outright: false });
  });

  it('groups the epochs to claim by the emissions contract each was earned under', () => {
    const fresh = colony({ ants: '5', antsEpochs: [at(3), { source: PREVIOUS, epoch: 3 }, at(4)], workerAntsEpochs: [{ source: PREVIOUS, epoch: 1 }] });
    expect(colonyAntsToClaim(fresh)).toEqual({
      antsEpochs: [{ source: CURRENT, epochs: [3, 4] }, { source: PREVIOUS, epochs: [3] }],
      workerAntsEpochs: [{ source: PREVIOUS, epochs: [1] }],
      outright: false,
    });
  });

  it('claims no ANTS from epochs it can’t read (a bare epoch number, or no emissions contract)', () => {
    for (const antsEpochs of [[3], [{ epoch: 3 }], [{ source: 'nope', epoch: 3 }]]) {
      expect(() => colonyAntsToClaim(colony({ ants: '5', antsEpochs: antsEpochs as never }))).toThrow(/can’t read/);
    }
  });

  it('shows and claims what the pool owes outright a payout wallet with no weight in any epoch', () => {
    const state = colony({ ants: '5', outrightAnts: '5' });
    expect(colonyClaimable(state)).toMatchObject({ ants: 5n, nothing: false });
    expect(colonyAntsToClaim(state)).toEqual({ antsEpochs: [], workerAntsEpochs: [], outright: true });
  });

  it('keeps what the pool owes outright there while it cannot send ANTS yet', () => {
    const state = colony({ ants: '5', outrightAnts: '5', unpulledEpochs: [at(1)], antsTransferable: false });
    expect(colonyClaimable(state)).toMatchObject({ antsOpen: false, unpulled: 0, nothing: true });
    expect(colonyAntsToClaim(state).outright).toBe(false);
  });

  it('offers a pull that credits the wallet outright though nothing is claimable yet', () => {
    const state = colony({ unpulledEpochs: [at(2)] });
    expect(colonyClaimable(state)).toMatchObject({ unpulled: 1, nothing: false });
  });
});

describe('colonyPulls', () => {
  const pullsOf = (unpulledEpochs: unknown[]) => colonyPulls(colony({ unpulledEpochs: unpulledEpochs as never }));

  it('groups pulls by the emissions contract they name, in any case, each epoch once', () => {
    expect(pullsOf([at(3), { source: CURRENT.toUpperCase().replace('0X', '0x'), epoch: 4 }, at(3)])).toEqual({
      groups: [{ source: CURRENT, epochs: [3, 4] }], count: 2, invalid: 0,
    });
  });

  it('groups pulls naming an earlier emissions contract by that contract, in the order listed', () => {
    expect(pullsOf([{ source: PREVIOUS, epoch: 2 }, at(5), { source: PREVIOUS, epoch: 1 }])).toEqual({
      groups: [{ source: PREVIOUS, epochs: [2, 1] }, { source: CURRENT, epochs: [5] }], count: 3, invalid: 0,
    });
  });

  it('counts what is not an epoch with an address', () => {
    expect(pullsOf([3, { source: CURRENT, epoch: -1 }, { source: CURRENT, epoch: 1.5 }, { source: 'nope', epoch: 1 }, { epoch: 2 }, null, { source: PREVIOUS, epoch: 3 }])).toMatchObject({ count: 1, invalid: 6 });
  });
});

describe('claimColonyRewards', () => {
  const WORKER = '0x4000000000000000000000000000000000000004';
  const PAYOUT = '0x3000000000000000000000000000000000000003';
  const state = colony;

  /**
   * A wallet connected as the payout account that sends every transaction, numbering their hashes
   * (and blocks) in order. `reloads` answers the claim's reads of the Mac app in turn: the one before
   * the first transaction, then the one after the pulls.
   */
  function wallet(reloads: Array<ColonyState | null>) {
    const sent: ColonyClaimCall[] = [];
    const accounts: string[] = [];
    const active = { address: PAYOUT as string | undefined, connector: 'injected' as string | undefined };
    const send = vi.fn(async (_pool: string, call: ColonyClaimCall, account: string) => {
      // Only a call the pool takes: encoding against its ABI throws on any other signature.
      encodeFunctionData({ abi: COLONY_POOL_ABI, functionName: call.functionName, args: call.args } as Parameters<typeof encodeFunctionData>[0]);
      sent.push(call);
      accounts.push(account);
      return { hash: `0x${sent.length}` as `0x${string}`, block: BigInt(sent.length) };
    });
    const reload = vi.fn(async (_minBlock?: bigint) => reloads.shift() ?? null);
    // The pool's payout for the Mac: this wallet, unless a test re-links it.
    const payoutOf = vi.fn(async (_pool: string, _worker: string, _block?: bigint): Promise<`0x${string}`> => PAYOUT);
    const wait = vi.fn(async () => {});
    return { sent, accounts, active, actions: { send, reload, onStep: () => {}, wallet: () => ({ ...active }), payoutOf, wait } };
  }

  /** Claims from `start`, which the read before the first transaction confirms, then `after`. */
  function claim(start: ColonyState, after: Array<ColonyState | null> = []) {
    const w = wallet([start, ...after]);
    return { ...w, run: () => claimColonyRewards(start, w.actions) };
  }

  it('claims the USDC, pulls the pool’s ANTS and claims what the read after the pull lists, all from the payout account', async () => {
    const { sent, accounts, run } = claim(state({ usdc: '7', unpulledEpochs: [at(2)] }), [state({ ants: '9', antsEpochs: [at(2)], workerAntsEpochs: [at(1)], outrightAnts: '4' }, true)]);
    await expect(run()).resolves.toEqual({
      last: '0x5', paid: true, notes: [], deferred: [],
      confirmed: ['the USDC', 'the pull of the pool’s ANTS', 'ANTS', 'this Mac’s earlier ANTS', 'the ANTS owed outright'],
    });
    expect(sent).toEqual([
      { functionName: 'claimUsdc' },
      { functionName: 'claimEpochEmissions', args: [CURRENT, [2n]] },
      { functionName: 'claimAnts', args: [CURRENT, [2n]] },
      { functionName: 'claimAntsFor', args: [WORKER, CURRENT, [1n]] },
      { functionName: 'claimOwedAnts' },
    ]);
    expect(new Set(accounts)).toEqual(new Set([PAYOUT]));
  });

  it('pulls a reward only the previous emissions contract still holds from that contract, then claims it', async () => {
    const { sent, run } = claim(state({ unpulledEpochs: [{ source: PREVIOUS, epoch: 2 }] }), [state({ ants: '9', antsEpochs: [{ source: PREVIOUS, epoch: 2 }] }, true)]);
    await expect(run()).resolves.toMatchObject({ paid: true, notes: [], confirmed: ['the pull of the pool’s ANTS', 'ANTS'] });
    expect(sent).toEqual([
      { functionName: 'claimEpochEmissions', args: [PREVIOUS, [2n]] },
      { functionName: 'claimAnts', args: [PREVIOUS, [2n]] },
    ]);
  });

  it('pulls an epoch from each emissions contract that holds part of its reward', async () => {
    const { sent, run } = claim(state({ unpulledEpochs: [at(2), { source: PREVIOUS, epoch: 2 }] }), [state({ ants: '9', antsEpochs: [at(2)] }, true)]);
    await run();
    expect(sent.slice(0, 2)).toEqual([
      { functionName: 'claimEpochEmissions', args: [CURRENT, [2n]] },
      { functionName: 'claimEpochEmissions', args: [PREVIOUS, [2n]] },
    ]);
  });

  it('sends nothing when the Mac app lists a pull this page can’t read', async () => {
    const { sent, run } = claim(state({ usdc: '7', unpulledEpochs: [{ source: 'not-an-address', epoch: 2 }] as never }));
    await expect(run()).rejects.toThrow(/can’t read/);
    expect(sent).toEqual([]);
  });

  it('stops as partial, naming the pull, when the pull went through but the pool could not be read after it', async () => {
    // The Mac app answers with its last read: no claimable epoch yet, the pulled one still listed.
    const { sent, run } = claim(state({ unpulledEpochs: [at(2)] }), [state({ unpulledEpochs: [at(2)] }, false)]);
    const result = await run();
    expect(result).toMatchObject({ paid: false, confirmed: ['the pull of the pool’s ANTS'], notes: [expect.stringMatching(/Choose Claim again/)] });
    expect(colonyClaimComplete(result)).toBe(false);
    expect(sent).toEqual([{ functionName: 'claimEpochEmissions', args: [CURRENT, [2n]] }]);
  });

  it('stops the same way when the Mac app could not be reached after the pull', async () => {
    const { sent, run } = claim(state({ unpulledEpochs: [at(2)] }), [null]);
    const result = await run();
    expect(result.notes).toEqual([expect.stringMatching(/Choose Claim again/)]);
    expect(sent).toHaveLength(1);
  });

  it('reports a paid USDC claim as partial when the wallet rejects the ANTS claim after it', async () => {
    const { sent, actions, run } = claim(state({ usdc: '7', ants: '3', antsEpochs: [at(2)], outrightAnts: '1' }));
    actions.send.mockImplementation(async (_pool: string, call: ColonyClaimCall) => {
      if (call.functionName === 'claimAnts') throw new Error('User rejected the request.');
      sent.push(call);
      return { hash: `0x${sent.length}` as `0x${string}`, block: BigInt(sent.length) };
    });
    const result = await run();
    expect(result).toEqual({ last: '0x1', paid: true, confirmed: ['the USDC'], notes: ['User rejected the request.'], deferred: [] });
    expect(colonyClaimComplete(result)).toBe(false);
    // Nothing after the rejected step is sent: the retry reads what is left.
    expect(sent).toEqual([{ functionName: 'claimUsdc' }]);
  });

  it('stops as partial, sending nothing more, when the wallet switches accounts between two steps', async () => {
    const { sent, accounts, active, actions, run } = claim(state({ usdc: '7', ants: '3', antsEpochs: [at(2)] }));
    actions.send.mockImplementation(async (_pool: string, call: ColonyClaimCall, account: string) => {
      sent.push(call);
      accounts.push(account);
      // The user picks another account in the wallet while the USDC claim confirms.
      active.address = '0x5000000000000000000000000000000000000005';
      return { hash: `0x${sent.length}` as `0x${string}`, block: BigInt(sent.length) };
    });
    const result = await run();
    expect(result).toMatchObject({ paid: true, confirmed: ['the USDC'], notes: [expect.stringMatching(/switched accounts/)] });
    expect(colonyClaimComplete(result)).toBe(false);
    expect(sent).toEqual([{ functionName: 'claimUsdc' }]);
    expect(accounts).toEqual([PAYOUT]);
  });

  it('stops the same way when the wallet switches connectors during a pull, rather than note the pull and go on', async () => {
    const { sent, active, actions, run } = claim(state({ usdc: '7', unpulledEpochs: [at(2)] }), [state({ ants: '3', antsEpochs: [at(2)] }, true)]);
    actions.send.mockImplementation(async (_pool: string, call: ColonyClaimCall) => {
      sent.push(call);
      active.connector = 'walletConnect';
      return { hash: `0x${sent.length}` as `0x${string}`, block: BigInt(sent.length) };
    });
    const result = await run();
    expect(result.notes).toEqual([expect.stringMatching(/switched accounts/)]);
    expect(sent).toEqual([{ functionName: 'claimUsdc' }]);
  });

  it('sends nothing from a wallet other than the one the claim was read for', async () => {
    const { sent, active, run } = claim(state({ usdc: '7' }));
    active.address = '0x5000000000000000000000000000000000000005';
    await expect(run()).rejects.toThrow(/Connect the wallet this page read the claim for/);
    expect(sent).toEqual([]);
  });

  it('sends nothing to a pool the Mac app does not recognize as an Antseed Colony pool contract', async () => {
    for (const poolCode of ['unverified', 'noContract', 'unknown'] as const) {
      const start = { ...state({ usdc: '7', ants: '5', antsEpochs: [at(2)] }), poolCode };
      const { sent, run } = claim(start);
      await expect(run()).rejects.toThrow(poolCode === 'noContract' ? /nothing to link or claim/ : poolCode === 'unverified' ? /isn’t a known Antseed Colony pool/ : /hasn’t checked/);
      expect(sent).toEqual([]);
    }
  });

  it('lets an earlier payout wallet claim what the pool credited it, from itself, without the Mac’s ANTS that go to the payout', async () => {
    const EARLIER = '0x5000000000000000000000000000000000000005';
    const theirs = (claimState: Partial<NonNullable<ColonyState['claim']>>) => ({ ...state(claimState), account: EARLIER });
    const start = theirs({ usdc: '7', ants: '9', antsEpochs: [at(2)], workerAntsEpochs: [at(1)] });
    expect(colonyClaimIsPayout(start)).toBe(false);
    expect(colonyClaimIsPayout(state({}))).toBe(true);
    const { sent, accounts, active, run } = claim(start);
    active.address = EARLIER;
    await expect(run()).resolves.toMatchObject({ paid: true, notes: [], confirmed: ['the USDC', 'ANTS'] });
    expect(sent).toEqual([{ functionName: 'claimUsdc' }, { functionName: 'claimAnts', args: [CURRENT, [2n]] }]);
    expect(new Set(accounts)).toEqual(new Set([EARLIER]));
  });


  it('throws when the first step fails, with nothing confirmed', async () => {
    const { actions, run } = claim(state({ usdc: '7' }));
    actions.send.mockRejectedValueOnce(new Error('User rejected the request.'));
    await expect(run()).rejects.toThrow('User rejected the request.');
  });

  it('reads the pool again before the first transaction and claims what that read lists', async () => {
    const { sent, actions } = wallet([state({ ants: '3', antsEpochs: [at(4)] }, true)]);
    await expect(claimColonyRewards(state({ usdc: '7', ants: '3', antsEpochs: [at(3)] }, false), actions)).resolves.toEqual({ last: '0x1', paid: true, confirmed: ['ANTS'], notes: [], deferred: [] });
    expect(sent).toEqual([{ functionName: 'claimAnts', args: [CURRENT, [4n]] }]);
  });

  it('sends nothing when the page read the pool fine but the Mac app switched pools since', async () => {
    const other = { ...state({ usdc: '7', ants: '3', antsEpochs: [at(4)] }, true), pool: '0x5000000000000000000000000000000000000005' };
    const { sent, actions } = wallet([other]);
    await expect(claimColonyRewards(state({ usdc: '7' }, true), actions)).rejects.toThrow(/changed its pool or payout wallet since this page read it/);
    expect(sent).toEqual([]);
  });

  it('sends nothing when the read before the claim names another payout wallet, Mac or claiming wallet', async () => {
    const changes = [
      { payout: '0x6000000000000000000000000000000000000006' },
      { worker: '0x7000000000000000000000000000000000000007' },
      { account: '0x5000000000000000000000000000000000000005' },
    ];
    for (const change of changes) {
      const { sent, actions } = wallet([{ ...state({ usdc: '7' }, true), ...change }]);
      await expect(claimColonyRewards(state({ usdc: '7' }), actions)).rejects.toThrow(/changed its pool or payout wallet/);
      expect(sent).toEqual([]);
    }
  });

  it('sends nothing while the pool still cannot be read', async () => {
    const { sent, actions } = wallet([state({ usdc: '7' }, false)]);
    await expect(claimColonyRewards(state({ usdc: '7' }, false), actions)).rejects.toThrow(/Choose Claim again/);
    expect(sent).toEqual([]);
  });

  it('claims what there is when a pull fails, reports the claim as partial, and has nothing to report when nothing was sent', async () => {
    const pulled = claim(state({ ants: '3', antsEpochs: [at(1)], unpulledEpochs: [at(2)] }), [state({ ants: '3', antsEpochs: [at(1)] })]);
    pulled.actions.send.mockRejectedValueOnce(new Error('reward locked'));
    const result = await pulled.run();
    expect(result).toMatchObject({ last: '0x1', paid: true, notes: [expect.stringMatching(/epochs 2 weren’t pulled \(reward locked\)/)] });
    expect(colonyClaimComplete(result)).toBe(false);
    expect(pulled.sent).toEqual([{ functionName: 'claimAnts', args: [CURRENT, [1n]] }]);

    const nothing = claim(state({}));
    await expect(nothing.run()).rejects.toThrow('Nothing to claim yet.');
    expect(nothing.actions.reload).toHaveBeenCalledTimes(1);
  });

  it('stops at an emissions pull the user rejects in the wallet: no later pull or claim asks for approval', async () => {
    const start = state({ usdc: '7', ants: '3', antsEpochs: [at(1)], unpulledEpochs: [at(2), { source: PREVIOUS, epoch: 3 }] });
    const { sent, actions, run } = claim(start, [state({ ants: '3', antsEpochs: [at(1)] }, true)]);
    actions.send.mockImplementation(async (_pool: string, call: ColonyClaimCall) => {
      if (call.functionName === 'claimEpochEmissions') throw new WalletStepError('You rejected the transaction in the wallet, so it wasn’t sent.');
      sent.push(call);
      return { hash: `0x${sent.length}` as `0x${string}`, block: BigInt(sent.length) };
    });
    const result = await run();
    expect(result).toMatchObject({ last: '0x1', paid: true, confirmed: ['the USDC'], notes: [expect.stringMatching(/You rejected/)] });
    expect(colonyClaimComplete(result)).toBe(false);
    // Neither the second pull nor the funded epoch's claim was asked for.
    expect(sent).toEqual([{ functionName: 'claimUsdc' }]);
    expect(actions.reload).toHaveBeenCalledTimes(1);

    // With nothing confirmed yet, the rejection is the claim's error.
    const first = claim(state({ unpulledEpochs: [at(2), { source: PREVIOUS, epoch: 3 }] }));
    first.actions.send.mockRejectedValueOnce(new WalletStepError('The transaction was canceled in the wallet, so it did nothing.'));
    await expect(first.run()).rejects.toThrow(/canceled in the wallet/);
    expect(first.actions.send).toHaveBeenCalledTimes(1);
  });

  it('stops at a network switch the wallet rejects before the first pull: no later pull or claim asks for approval', async () => {
    const start = state({ usdc: '7', ants: '3', antsEpochs: [at(1)], outrightAnts: '1', unpulledEpochs: [at(2), { source: PREVIOUS, epoch: 3 }] });
    const { sent, actions, run } = claim(start, [state({ ants: '3', antsEpochs: [at(1)], outrightAnts: '1' }, true)]);
    // The wallet is on the payments network for the USDC, then on another chain, and rejects the switch back.
    let onNetwork = true;
    const receipts = { waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => ({ status: 'success' as const, transactionHash: hash, blockNumber: BigInt(sent.length) }) };
    const switches = vi.fn(async () => {
      if (!onNetwork) throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
    });
    actions.send.mockImplementation((_pool: string, call: ColonyClaimCall) => sendPoolTransaction(receipts, {
      ensureNetwork: switches,
      write: async () => {
        sent.push(call);
        onNetwork = false;
        return `0x${sent.length}` as `0x${string}`;
      },
    }));
    const result = await run();
    expect(result).toMatchObject({ last: '0x1', paid: true, confirmed: ['the USDC'], notes: [expect.stringMatching(/rejected the network switch/)] });
    expect(colonyClaimComplete(result)).toBe(false);
    // One switch was asked for and rejected; neither pull nor any ANTS claim prompted again.
    expect(switches).toHaveBeenCalledTimes(2);
    expect(sent).toEqual([{ functionName: 'claimUsdc' }]);
    expect(actions.reload).toHaveBeenCalledTimes(1);

    // With nothing confirmed yet, the rejected switch is the claim's error, and nothing more is asked.
    const first = claim(state({ ants: '3', antsEpochs: [at(1)], unpulledEpochs: [at(2), { source: PREVIOUS, epoch: 3 }] }));
    const firstSwitch = vi.fn(async () => { throw Object.assign(new Error('User rejected the request.'), { code: 4001 }); });
    const write = vi.fn(async () => '0x1' as `0x${string}`);
    first.actions.send.mockImplementation(() => sendPoolTransaction(receipts, { ensureNetwork: firstSwitch, write }));
    await expect(first.run()).rejects.toThrow(/rejected the network switch/);
    expect(firstSwitch).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it('stops at a sent pull whose receipt cannot be read: it is not reported as not pulled, and nothing more asks for approval', async () => {
    const start = state({ usdc: '7', ants: '3', antsEpochs: [at(1)], unpulledEpochs: [at(2), { source: PREVIOUS, epoch: 3 }] });
    const { sent, actions, run } = claim(start, [state({ ants: '3', antsEpochs: [at(1)] }, true)]);
    // The wallet sends each transaction; the RPC fails while waiting for the pull's receipt.
    const receipts = {
      waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
        if (sent.at(-1)?.functionName === 'claimEpochEmissions') throw new Error('HTTP request failed');
        return { status: 'success' as const, transactionHash: hash, blockNumber: BigInt(sent.length) };
      },
    };
    actions.send.mockImplementation((_pool: string, call: ColonyClaimCall) => sendPoolTransaction(receipts, {
      ensureNetwork: async () => {},
      write: async () => {
        sent.push(call);
        return `0x${sent.length}` as `0x${string}`;
      },
    }));
    const result = await run();
    expect(result).toMatchObject({ paid: true, confirmed: ['the USDC'], notes: [expect.stringMatching(/0x2 was sent, but its result couldn’t be read/)] });
    expect(result.notes.join(' ')).not.toMatch(/weren’t pulled/);
    expect(colonyClaimComplete(result)).toBe(false);
    // Neither the second pull nor the ANTS claim was asked for.
    expect(sent.map((call) => call.functionName)).toEqual(['claimUsdc', 'claimEpochEmissions']);
    expect(actions.reload).toHaveBeenCalledTimes(1);
  });

  it('claims ANTS only from a read at or after the pull’s block, never from one that predates it', async () => {
    // The pull confirms in block 2; the Mac app's next read is from block 1, still showing the epoch unpulled.
    const { sent, actions, run } = claim(state({ usdc: '7', unpulledEpochs: [at(2)] }), [state({ unpulledEpochs: [at(2)], block: 1 }, true)]);
    const result = await run();
    expect(actions.reload).toHaveBeenLastCalledWith(2n);
    expect(result).toMatchObject({ paid: true, confirmed: ['the USDC', 'the pull of the pool’s ANTS'], notes: [expect.stringMatching(/from before the pull/)] });
    expect(colonyClaimComplete(result)).toBe(false);
    expect(sent.map((call) => call.functionName)).toEqual(['claimUsdc', 'claimEpochEmissions']);
  });

  it('claims the USDC alone, as partial, when the Mac app could read the USDC but not the ANTS', async () => {
    const unread = state({ usdc: '7', antsError: 'pendingAnts reverted' });
    expect(colonyClaimable(unread)).toMatchObject({ usdc: 7n, ants: 0n, unpulled: 0, nothing: false });
    const { sent, run } = claim(unread);
    const result = await run();
    expect(sent).toEqual([{ functionName: 'claimUsdc' }]);
    expect(result).toMatchObject({ paid: true, confirmed: ['the USDC'], notes: [expect.stringMatching(/ANTS couldn’t be read/)] });
    expect(colonyClaimComplete(result)).toBe(false);
  });

  it('never calls a USDC-only claim complete while the pool keeps the ANTS until transfers open', async () => {
    const { sent, run } = claim(state({ usdc: '7', ants: '3', antsEpochs: [at(1)], antsTransferable: false }));
    const result = await run();
    expect(sent).toEqual([{ functionName: 'claimUsdc' }]);
    expect(result).toMatchObject({ notes: [], deferred: [expect.stringMatching(/until ANTS transfers open/)] });
    expect(colonyClaimComplete(result)).toBe(false);
  });

  it('claims each emissions contract’s ANTS in its own call, naming the contract', async () => {
    const { sent, run } = claim(state({
      ants: '9', antsEpochs: [at(2), { source: PREVIOUS, epoch: 2 }], workerAntsEpochs: [{ source: PREVIOUS, epoch: 1 }],
    }));
    await expect(run()).resolves.toMatchObject({ paid: true, notes: [], confirmed: ['ANTS', 'ANTS', 'this Mac’s earlier ANTS'] });
    expect(sent).toEqual([
      { functionName: 'claimAnts', args: [CURRENT, [2n]] },
      { functionName: 'claimAnts', args: [PREVIOUS, [2n]] },
      { functionName: 'claimAntsFor', args: [WORKER, PREVIOUS, [1n]] },
    ]);
  });

  it('notes a pull the pool refuses (an emissions contract it no longer takes) and claims the rest', async () => {
    const start = state({ ants: '3', antsEpochs: [at(1)], unpulledEpochs: [at(2)] });
    const { sent, actions, run } = claim(start, [state({ ants: '3', antsEpochs: [at(1)], unpulledEpochs: [at(2)] })]);
    actions.send.mockImplementationOnce(async () => { throw new Error('execution reverted: UnknownEmissionsSource()'); });
    const result = await run();
    expect(sent).toEqual([{ functionName: 'claimAnts', args: [CURRENT, [1n]] }]);
    expect(result.notes).toEqual([expect.stringMatching(/epochs 2 weren’t pulled \(execution reverted: UnknownEmissionsSource/)]);
  });

  it('does not call a pull that paid the wallet nothing a claim', async () => {
    const { sent, run } = claim(state({ unpulledEpochs: [at(2)] }), [state({}, true)]);
    const result = await run();
    expect(sent).toEqual([{ functionName: 'claimEpochEmissions', args: [CURRENT, [2n]] }]);
    expect(result).toMatchObject({ last: '0x1', paid: false, notes: [expect.stringMatching(/none of them are claimable/)] });
    expect(colonyClaimComplete(result)).toBe(false);
  });

  it('stops, naming what already confirmed, when the Mac app moved to another pool during the claim', async () => {
    const other = { ...state({ ants: '3', antsEpochs: [at(2)] }, true), pool: '0x5000000000000000000000000000000000000005' };
    const { sent, run } = claim(state({ usdc: '7', unpulledEpochs: [at(2)] }), [other]);
    const result = await run();
    expect(result).toMatchObject({
      confirmed: ['the USDC', 'the pull of the pool’s ANTS'],
      notes: [expect.stringMatching(/changed its pool or payout wallet/)],
    });
    expect(sent.map((call) => call.functionName)).toEqual(['claimUsdc', 'claimEpochEmissions']);
  });

  it('stops when the Mac app’s payout wallet changed during the claim', async () => {
    const relinked = { ...state({ ants: '3', antsEpochs: [at(2)] }, true), payout: '0x6000000000000000000000000000000000000006' };
    const { sent, run } = claim(state({ unpulledEpochs: [at(2)] }), [relinked]);
    const result = await run();
    expect(result.notes).toEqual([expect.stringMatching(/changed its pool or payout wallet/)]);
    expect(sent).toHaveLength(1);
  });

  it('checks the pool still pays this wallet right before claiming the Mac’s earlier ANTS, and at the claim’s block', async () => {
    const { actions, run } = claim(state({ workerAntsEpochs: [at(1)] }));
    await expect(run()).resolves.toMatchObject({ paid: true, notes: [], confirmed: ['this Mac’s earlier ANTS'] });
    expect(actions.payoutOf.mock.calls).toEqual([
      ['0x2000000000000000000000000000000000000002', WORKER],
      ['0x2000000000000000000000000000000000000002', WORKER, 1n],
    ]);
  });

  it('sends no claimAntsFor once the payout wallet was re-linked after the read, and reports the claim as partial', async () => {
    const NEW = '0x6000000000000000000000000000000000000006';
    const { sent, actions, run } = claim(state({ usdc: '7', workerAntsEpochs: [at(1)], outrightAnts: '4' }));
    actions.payoutOf.mockResolvedValue(NEW);
    const result = await run();
    expect(result).toMatchObject({ paid: true, confirmed: ['the USDC'], notes: [expect.stringContaining(`pays this Mac’s ANTS to ${NEW}`)] });
    expect(colonyClaimComplete(result)).toBe(false);
    expect(sent.map((call) => call.functionName)).toEqual(['claimUsdc']);
  });

  it('sends nothing when the payout wallet was re-linked before the first step, the Mac’s earlier ANTS', async () => {
    const { sent, actions, run } = claim(state({ workerAntsEpochs: [at(1)] }));
    actions.payoutOf.mockResolvedValue('0x6000000000000000000000000000000000000006');
    await expect(run()).rejects.toThrow(/not this wallet, so its earlier ANTS weren’t claimed/);
    expect(sent).toEqual([]);
  });

  it('reports where the Mac’s earlier ANTS went when the payout wallet was re-linked as the claim ran, never as paid to this wallet', async () => {
    const NEW = '0x6000000000000000000000000000000000000006';
    const { sent, actions, run } = claim(state({ workerAntsEpochs: [at(1), ...Array.from({ length: 60 }, (_, index) => at(index + 2))], outrightAnts: '4' }));
    // This wallet when checked, another at the claim's block.
    actions.payoutOf.mockImplementation(async (_pool, _worker, block) => (block === undefined ? PAYOUT : NEW));
    const result = await run();
    expect(result.paid).toBe(false);
    expect(result.confirmed).toEqual([`this Mac’s earlier ANTS, sent to ${NEW}: the pool’s payout wallet changed during the claim`]);
    expect(result.notes).toEqual([expect.stringContaining(`changed to ${NEW} during the claim`)]);
    expect(colonyClaimComplete(result)).toBe(false);
    expect(sent.map((call) => call.functionName)).toEqual(['claimAntsFor']);
  });

  it('does not count the Mac’s earlier ANTS as paid here when the payout at the claim’s block cannot be read', async () => {
    const { actions, run } = claim(state({ workerAntsEpochs: [at(1)] }));
    actions.payoutOf.mockImplementation(async (_pool, _worker, block) => {
      if (block !== undefined) throw new Error('missing trie node');
      return PAYOUT;
    });
    const result = await run();
    expect(result).toMatchObject({ paid: false, confirmed: ['this Mac’s earlier ANTS, to the pool’s payout wallet when it ran'], notes: [expect.stringMatching(/could not be read/)] });
    expect(actions.payoutOf).toHaveBeenCalledTimes(1 + 5);
    expect(actions.wait).toHaveBeenCalledTimes(4);
  });

  it('stops before sending anything when the Mac app moved pools and nothing confirmed yet', async () => {
    const other = { ...state({ ants: '3', antsEpochs: [at(2)] }, true), worker: '0x7000000000000000000000000000000000000007' };
    const { sent, actions, run } = claim(state({ unpulledEpochs: [at(2)] }), [other]);
    actions.send.mockRejectedValueOnce(new Error('reward locked'));
    await expect(run()).rejects.toThrow(/changed its pool or payout wallet/);
    expect(sent).toEqual([]);
  });
});
