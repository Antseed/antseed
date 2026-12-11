import { describe, expect, it, vi } from 'vitest';
import type { ColonyState } from '../api';
import { claimColonyRewards, colonyAntsToClaim, colonyClaimable, colonyClaimComplete, type ColonyClaimCall } from './colony-claim';

describe('colonyAntsToClaim', () => {
  it('fails rather than claim nothing when the refresh after the emissions pull failed', () => {
    expect(() => colonyAntsToClaim(null)).toThrow(/Choose Claim again/);
  });

  it('fails rather than claim from the Mac app’s last read when its read of the pool failed', () => {
    const stale = { claimFresh: false, claim: { usdc: '0', ants: '5', antsEpochs: [], unpulledEpochs: [2] } } as unknown as ColonyState;
    expect(() => colonyAntsToClaim(stale)).toThrow(/Choose Claim again/);
  });

  it('claims no ANTS while the pool cannot send them yet', () => {
    const fresh = { claim: { usdc: '1', ants: '5', antsEpochs: [3], unpulledEpochs: [], workerAntsEpochs: [1], antsTransferable: false } } as unknown as ColonyState;
    expect(colonyAntsToClaim(fresh)).toEqual({ antsEpochs: [], workerAntsEpochs: [], outright: false });
  });

  it('claims the epochs the fresh read lists', () => {
    const fresh = { claim: { usdc: '0', ants: '5', antsEpochs: [3, 4], unpulledEpochs: [], workerAntsEpochs: [1] } } as unknown as ColonyState;
    expect(colonyAntsToClaim(fresh)).toEqual({ antsEpochs: [3, 4], workerAntsEpochs: [1], outright: false });
  });

  it('shows and claims what the pool owes outright a payout wallet with no weight in any epoch', () => {
    const state = { claim: { usdc: '0', ants: '5', outrightAnts: '5', antsEpochs: [], unpulledEpochs: [], workerAntsEpochs: [] } } as unknown as ColonyState;
    expect(colonyClaimable(state)).toMatchObject({ ants: 5n, nothing: false });
    expect(colonyAntsToClaim(state)).toEqual({ antsEpochs: [], workerAntsEpochs: [], outright: true });
  });

  it('keeps what the pool owes outright there while it cannot send ANTS yet', () => {
    const state = { claim: { usdc: '0', ants: '5', outrightAnts: '5', antsEpochs: [], unpulledEpochs: [1], antsTransferable: false } } as unknown as ColonyState;
    expect(colonyClaimable(state)).toMatchObject({ antsOpen: false, unpulled: [], nothing: true });
    expect(colonyAntsToClaim(state).outright).toBe(false);
  });

  it('offers a pull that credits the wallet outright though nothing is claimable yet', () => {
    const state = { claim: { usdc: '0', ants: '0', antsEpochs: [], unpulledEpochs: [2] } } as unknown as ColonyState;
    expect(colonyClaimable(state)).toMatchObject({ unpulled: [2], nothing: false });
  });
});

describe('claimColonyRewards', () => {
  const POOL = '0x2000000000000000000000000000000000000002';
  const WORKER = '0x4000000000000000000000000000000000000004';

  function state(claim: Partial<NonNullable<ColonyState['claim']>>, claimFresh?: boolean): ColonyState {
    return {
      pool: POOL, worker: WORKER, payout: '0x3000000000000000000000000000000000000003',
      claim: { usdc: '0', ants: '0', antsEpochs: [], unpulledEpochs: [], workerAntsEpochs: [], ...claim },
      ...(claimFresh === undefined ? {} : { claimFresh }),
    };
  }

  /** A wallet that sends every transaction, numbering their hashes in order. */
  function wallet(reloads: Array<ColonyState | null>) {
    const sent: ColonyClaimCall[] = [];
    const send = vi.fn(async (_pool: string, call: ColonyClaimCall) => {
      sent.push(call);
      return `0x${sent.length}` as `0x${string}`;
    });
    const reload = vi.fn(async () => reloads.shift() ?? null);
    return { sent, actions: { send, reload, onStep: () => {} } };
  }

  it('claims the USDC, pulls the pool’s ANTS and claims what the read after the pull lists', async () => {
    const { sent, actions } = wallet([state({ ants: '9', antsEpochs: [2], workerAntsEpochs: [1], outrightAnts: '4' }, true)]);
    await expect(claimColonyRewards(state({ usdc: '7', unpulledEpochs: [2] }), actions)).resolves.toEqual({
      last: '0x5', paid: true, notes: [],
      confirmed: ['the USDC', 'the pull of the pool’s ANTS', 'ANTS', 'this Mac’s earlier ANTS', 'the ANTS owed outright'],
    });
    expect(sent).toEqual([
      { functionName: 'claimUsdc' },
      { functionName: 'claimEpochEmissions', args: [[2n]] },
      { functionName: 'claimAnts', args: [[2n]] },
      { functionName: 'claimAntsFor', args: [WORKER, [1n]] },
      { functionName: 'claimOwedAnts' },
    ]);
  });

  it('stops as partial, naming the pull, when the pull went through but the pool could not be read after it', async () => {
    // The Mac app answers with its last read: no claimable epoch yet, the pulled one still listed.
    const { sent, actions } = wallet([state({ unpulledEpochs: [2] }, false)]);
    const result = await claimColonyRewards(state({ unpulledEpochs: [2] }), actions);
    expect(result).toMatchObject({ paid: false, confirmed: ['the pull of the pool’s ANTS'], notes: [expect.stringMatching(/Choose Claim again/)] });
    expect(colonyClaimComplete(result)).toBe(false);
    expect(sent).toEqual([{ functionName: 'claimEpochEmissions', args: [[2n]] }]);
  });

  it('stops the same way when the Mac app could not be reached after the pull', async () => {
    const { sent, actions } = wallet([null]);
    const result = await claimColonyRewards(state({ unpulledEpochs: [2] }), actions);
    expect(result.notes).toEqual([expect.stringMatching(/Choose Claim again/)]);
    expect(sent).toHaveLength(1);
  });

  it('reports a paid USDC claim as partial when the wallet rejects the ANTS claim after it', async () => {
    const { sent, actions } = wallet([]);
    actions.send.mockImplementation(async (_pool: string, call: ColonyClaimCall) => {
      if (call.functionName === 'claimAnts') throw new Error('User rejected the request.');
      sent.push(call);
      return `0x${sent.length}` as `0x${string}`;
    });
    const result = await claimColonyRewards(state({ usdc: '7', ants: '3', antsEpochs: [2], outrightAnts: '1' }), actions);
    expect(result).toEqual({ last: '0x1', paid: true, confirmed: ['the USDC'], notes: ['User rejected the request.'] });
    expect(colonyClaimComplete(result)).toBe(false);
    // Nothing after the rejected step is sent: the retry reads what is left.
    expect(sent).toEqual([{ functionName: 'claimUsdc' }]);
  });

  it('throws when the first step fails, with nothing confirmed', async () => {
    const { actions } = wallet([]);
    actions.send.mockRejectedValueOnce(new Error('User rejected the request.'));
    await expect(claimColonyRewards(state({ usdc: '7' }), actions)).rejects.toThrow('User rejected the request.');
  });

  it('reads the pool again before a claim from a page showing the Mac app’s last read', async () => {
    const { sent, actions } = wallet([state({ ants: '3', antsEpochs: [4] }, true)]);
    await expect(claimColonyRewards(state({ usdc: '7', ants: '3', antsEpochs: [3] }, false), actions)).resolves.toEqual({ last: '0x1', paid: true, confirmed: ['ANTS'], notes: [] });
    expect(sent).toEqual([{ functionName: 'claimAnts', args: [[4n]] }]);
  });

  it('sends nothing when the read before the claim describes another pool than the page showed', async () => {
    const other = { ...state({ usdc: '7', ants: '3', antsEpochs: [4] }, true), pool: '0x5000000000000000000000000000000000000005' };
    const { sent, actions } = wallet([other]);
    await expect(claimColonyRewards(state({ usdc: '7' }, false), actions)).rejects.toThrow(/changed its pool or payout wallet since this page read it/);
    expect(sent).toEqual([]);
  });

  it('sends nothing when the read before the claim names another payout wallet or Mac', async () => {
    for (const change of [{ payout: '0x6000000000000000000000000000000000000006' }, { worker: '0x7000000000000000000000000000000000000007' }]) {
      const { sent, actions } = wallet([{ ...state({ usdc: '7' }, true), ...change }]);
      await expect(claimColonyRewards(state({ usdc: '7' }, false), actions)).rejects.toThrow(/changed its pool or payout wallet/);
      expect(sent).toEqual([]);
    }
  });

  it('sends nothing while the pool still cannot be read', async () => {
    const { sent, actions } = wallet([state({ usdc: '7' }, false)]);
    await expect(claimColonyRewards(state({ usdc: '7' }, false), actions)).rejects.toThrow(/Choose Claim again/);
    expect(sent).toEqual([]);
  });

  it('claims what there is when a pull fails, reports the claim as partial, and has nothing to report when nothing was sent', async () => {
    const pulled = wallet([state({ ants: '3', antsEpochs: [1] })]);
    pulled.actions.send.mockRejectedValueOnce(new Error('reward locked'));
    const result = await claimColonyRewards(state({ ants: '3', antsEpochs: [1], unpulledEpochs: [2] }), pulled.actions);
    expect(result).toMatchObject({ last: '0x1', paid: true, notes: [expect.stringMatching(/epochs 2 weren’t pulled \(reward locked\)/)] });
    expect(colonyClaimComplete(result)).toBe(false);
    expect(pulled.sent).toEqual([{ functionName: 'claimAnts', args: [[1n]] }]);

    const nothing = wallet([]);
    await expect(claimColonyRewards(state({}), nothing.actions)).rejects.toThrow('Nothing to claim yet.');
    expect(nothing.actions.reload).not.toHaveBeenCalled();
  });

  it('reports a USDC claim whose emissions pull the wallet rejected as partial, not complete', async () => {
    const { sent, actions } = wallet([state({}, true)]);
    actions.send.mockImplementation(async (_pool: string, call: ColonyClaimCall) => {
      if (call.functionName === 'claimEpochEmissions') throw new Error('User rejected the request.');
      sent.push(call);
      return `0x${sent.length}` as `0x${string}`;
    });
    const result = await claimColonyRewards(state({ usdc: '7', unpulledEpochs: [2] }), actions);
    expect(result).toMatchObject({ last: '0x1', paid: true });
    expect(result.notes).toEqual([expect.stringMatching(/User rejected the request/)]);
    expect(colonyClaimComplete(result)).toBe(false);
  });

  it('does not call a pull that paid the wallet nothing a claim', async () => {
    const { sent, actions } = wallet([state({}, true)]);
    const result = await claimColonyRewards(state({ unpulledEpochs: [2] }), actions);
    expect(sent).toEqual([{ functionName: 'claimEpochEmissions', args: [[2n]] }]);
    expect(result).toMatchObject({ last: '0x1', paid: false, notes: [expect.stringMatching(/none of them are claimable/)] });
    expect(colonyClaimComplete(result)).toBe(false);
  });

  it('stops, naming what already confirmed, when the Mac app moved to another pool during the claim', async () => {
    const other = { ...state({ ants: '3', antsEpochs: [2] }, true), pool: '0x5000000000000000000000000000000000000005' };
    const { sent, actions } = wallet([other]);
    const result = await claimColonyRewards(state({ usdc: '7', unpulledEpochs: [2] }), actions);
    expect(result).toMatchObject({
      confirmed: ['the USDC', 'the pull of the pool’s ANTS'],
      notes: [expect.stringMatching(/changed its pool or payout wallet/)],
    });
    expect(sent.map((call) => call.functionName)).toEqual(['claimUsdc', 'claimEpochEmissions']);
  });

  it('stops when the Mac app’s payout wallet changed during the claim', async () => {
    const relinked = { ...state({ ants: '3', antsEpochs: [2] }, true), payout: '0x6000000000000000000000000000000000000006' };
    const { sent, actions } = wallet([relinked]);
    const result = await claimColonyRewards(state({ unpulledEpochs: [2] }), actions);
    expect(result.notes).toEqual([expect.stringMatching(/changed its pool or payout wallet/)]);
    expect(sent).toHaveLength(1);
  });

  it('stops before sending anything when the Mac app moved pools and nothing confirmed yet', async () => {
    const other = { ...state({ ants: '3', antsEpochs: [2] }, true), worker: '0x7000000000000000000000000000000000000007' };
    const { sent, actions } = wallet([other]);
    actions.send.mockRejectedValueOnce(new Error('reward locked'));
    await expect(claimColonyRewards(state({ unpulledEpochs: [2] }), actions)).rejects.toThrow(/changed its pool or payout wallet/);
    expect(sent).toEqual([]);
  });
});
