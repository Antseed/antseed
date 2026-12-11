import type { Address, Hex } from 'viem';
import type { ColonyState } from '../api';

/** AntseedColonyPool.MAX_EPOCHS_PER_CLAIM. */
const MAX_EPOCHS_PER_CLAIM = 32;

function batches<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Whether `state` is what the pool holds now, not the Mac app's last read from before a read failed. */
function isFresh(state: ColonyState | null): state is ColonyState {
  return state !== null && state.claimFresh !== false;
}

/**
 * The ANTS a colony claim sends, read again after it pulled the pool's
 * emissions: this wallet's epochs (`claimAnts`), the linked Mac's own older
 * ones (`claimAntsFor`), and what the pool owes this wallet outright
 * (`claimOwedAnts`). Without a fresh read (none, or the Mac app's last one
 * because its read of the pool failed) there is no telling what to claim, so
 * this throws rather than claim nothing and report success.
 */
export function colonyAntsToClaim(fresh: ColonyState | null): { antsEpochs: number[]; workerAntsEpochs: number[]; outright: boolean } {
  if (!isFresh(fresh)) throw new Error('Could not read what is left to claim after pulling the pool’s ANTS. Choose Claim again.');
  // Until ANTS transfers open the pool can't send ANTS: they stay owed there, and only USDC is claimed.
  if (fresh.claim?.antsTransferable === false) return { antsEpochs: [], workerAntsEpochs: [], outright: false };
  return {
    antsEpochs: fresh.claim?.antsEpochs ?? [],
    workerAntsEpochs: fresh.claim?.workerAntsEpochs ?? [],
    outright: BigInt(fresh.claim?.outrightAnts ?? '0') > 0n,
  };
}

/** Whether a claim from this state can send ANTS now. */
export function colonyAntsTransferable(state: ColonyState | null): boolean {
  return state?.claim?.antsTransferable !== false;
}

/**
 * What the claim button offers from this state: the USDC, the ANTS the pool
 * can pay now (epoch shares and what it owes outright), and the epochs to pull
 * first. Until ANTS transfers open only the USDC counts.
 */
export function colonyClaimable(state: ColonyState | null): { usdc: bigint; ants: bigint; antsOpen: boolean; unpulled: number[]; nothing: boolean } {
  const usdc = BigInt(state?.claim?.usdc ?? '0');
  const ants = BigInt(state?.claim?.ants ?? '0');
  const antsOpen = colonyAntsTransferable(state);
  const unpulled = antsOpen ? state?.claim?.unpulledEpochs ?? [] : [];
  return { usdc, ants, antsOpen, unpulled, nothing: usdc === 0n && (!antsOpen || ants === 0n) && unpulled.length === 0 };
}

/** A pool transaction a claim sends. */
export type ColonyClaimCall =
  | { functionName: 'claimUsdc' | 'claimOwedAnts'; args?: undefined }
  | { functionName: 'claimAnts' | 'claimEpochEmissions'; args: readonly [readonly bigint[]] }
  | { functionName: 'claimAntsFor'; args: readonly [Address, readonly bigint[]] };

/** What a claim did: the last transaction sent, whether any of them paid the wallet, what confirmed and what it left undone. */
export interface ColonyClaimResult {
  /** The last transaction sent, a pull or a payment; null when none was. */
  last: Hex | null;
  /** Whether a transaction paid the wallet (USDC or ANTS): a pull alone moves rewards into the pool, not to the wallet. */
  paid: boolean;
  /** The steps that confirmed, in order ("the USDC", "the pull of the pool’s ANTS", …). */
  confirmed: string[];
  /** Steps that failed or were put off, for the page to show next to a retry. Empty when the claim is complete. */
  notes: string[];
}

/** Whether a claim result is the whole claim: it paid the wallet and left nothing undone. */
export function colonyClaimComplete(result: ColonyClaimResult): boolean {
  return result.paid && result.notes.length === 0;
}

function reason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0]!.slice(0, 200);
}

/**
 * Whether `next` describes the pool, Mac and payout of `start`: the Mac app answers for the pool it is
 * in now, so after a switch a read describes another contract.
 */
function sameClaim(start: ColonyState, next: ColonyState): boolean {
  return (next.pool ?? '').toLowerCase() === (start.pool ?? '').toLowerCase()
    && next.worker.toLowerCase() === start.worker.toLowerCase()
    && (next.payout ?? '').toLowerCase() === (start.payout ?? '').toLowerCase();
}

/**
 * Claims what the pool owes the payout wallet, one transaction per step: its
 * USDC, then ANTS for every finished epoch and those it is owed outright,
 * pulling the pool's emissions first for epochs it hasn't pulled yet (as the
 * ANTS dashboard's claim does). A failed or rejected pull is noted (its epochs
 * stay for a later claim) and the funded ANTS are claimed anyway. Every step is
 * chosen only from a fresh read of the same pool, Mac and payout the claim
 * started with (the state the page shows). A step that fails before anything confirmed throws; once
 * something confirmed, the claim stops there and returns as partial, so the
 * page names what went through and a retry reads what is left.
 */
export async function claimColonyRewards(
  colony: ColonyState,
  { send, reload, onStep }: {
    send: (pool: string, call: ColonyClaimCall) => Promise<Hex>;
    reload: () => Promise<ColonyState | null>;
    onStep: (step: string) => void;
  },
): Promise<ColonyClaimResult> {
  let state: ColonyState | null = colony;
  if (!isFresh(state)) state = await reload();
  if (!isFresh(state) || !state.pool) throw new Error('Could not read what this Mac has to claim. Choose Claim again.');
  if (!sameClaim(colony, state)) {
    throw new Error('Antseed Colony changed its pool or payout wallet since this page read it, so nothing was sent. Choose Claim again.');
  }
  const pool = state.pool;
  const { worker } = state;
  const { usdc, unpulled } = colonyClaimable(state);
  const result: ColonyClaimResult = { last: null, paid: false, confirmed: [], notes: [] };
  const step = async (label: string, call: ColonyClaimCall, pays: boolean): Promise<void> => {
    result.last = await send(pool, call);
    if (pays) result.paid = true;
    result.confirmed.push(label);
  };
  let pullFailed = false;
  try {
    if (usdc > 0n) {
      onStep('Claiming USDC…');
      await step('the USDC', { functionName: 'claimUsdc' }, true);
    }
    // The pool holds no ANTS for an epoch until its emissions are pulled; a pull that fails
    // (the pool's reward is still locked, or the wallet rejected it) leaves those epochs for later.
    for (const epochs of batches(unpulled, MAX_EPOCHS_PER_CLAIM)) {
      onStep('Pulling the pool’s ANTS for finished epochs…');
      try {
        await step('the pull of the pool’s ANTS', { functionName: 'claimEpochEmissions', args: [epochs.map(BigInt)] }, false);
      } catch (error) {
        pullFailed = true;
        result.notes.push(`The pool’s ANTS for epochs ${epochs.join(', ')} weren’t pulled (${reason(error)}): those ANTS wait for another claim.`);
      }
    }
    let fresh: ColonyState | null = state;
    if (unpulled.length > 0) {
      fresh = await reload();
      // Stop rather than send another pool's epochs to this one.
      if (fresh && !sameClaim(colony, fresh)) {
        throw new Error('Antseed Colony changed its pool or payout wallet during the claim, so nothing more was sent.');
      }
    }
    const { antsEpochs, workerAntsEpochs, outright } = colonyAntsToClaim(fresh);
    for (const epochs of batches(antsEpochs, MAX_EPOCHS_PER_CLAIM)) {
      onStep('Claiming ANTS…');
      await step('ANTS', { functionName: 'claimAnts', args: [epochs.map(BigInt)] }, true);
    }
    // ANTS from before the link stay with the Mac's key; the pool sends them to this wallet.
    for (const epochs of batches(workerAntsEpochs, MAX_EPOCHS_PER_CLAIM)) {
      onStep('Claiming this Mac’s earlier ANTS…');
      await step('this Mac’s earlier ANTS', { functionName: 'claimAntsFor', args: [worker as Address, epochs.map(BigInt)] }, true);
    }
    // Not by epoch: the operator fee, or an epoch nobody earned in, which a pull above may just have credited.
    if (outright) {
      onStep('Claiming the ANTS the pool owes this wallet…');
      await step('the ANTS owed outright', { functionName: 'claimOwedAnts' }, true);
    }
  } catch (error) {
    if (result.confirmed.length === 0) throw error;
    result.notes.push(reason(error));
    return result;
  }
  if (!result.last && !pullFailed) throw new Error('Nothing to claim yet.');
  if (!result.paid && !pullFailed) {
    result.notes.push('The pool’s ANTS were pulled, but none of them are claimable to this wallet yet.');
  }
  return result;
}
