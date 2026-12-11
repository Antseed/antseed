import type { Address, Hex } from 'viem';
import type { ColonyPayoutAuthorization } from '../api';
import type { SentTransaction } from './pool-transaction';

/** Reads of payoutOf after setPayout confirms, and the wait between them (a load-balanced RPC can lag the receipt). */
const PAYOUT_READ_ATTEMPTS = 5;
const PAYOUT_READ_RETRY_MS = 1_000;

/** The link the page showed and the user chose: the Mac's pool and key, the connected wallet, and the page's chain. */
export interface ReviewedColonyLink {
  pool: string;
  worker: string;
  payout: string;
  chainId: number;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Submits a Mac's signed payout link from the connected wallet and returns its
 * transaction only once the pool records the wallet. The Mac app signs for the
 * pool it is in when asked, so the authorization must name the pool, Mac,
 * wallet and chain the page showed (`reviewed`) before anything is sent. A
 * call to an account without code succeeds and records nothing (a pool payee
 * that is a plain wallet, say), so the pool must have code and answer payoutOf
 * before the wallet is asked for anything, and must name the wallet after the
 * receipt.
 */
export async function linkColonyPayout(
  authorization: ColonyPayoutAuthorization,
  { reviewed, hasCode, payoutOf, send, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: {
    reviewed: ReviewedColonyLink;
    hasCode: (pool: Address) => Promise<boolean>;
    payoutOf: (pool: Address, worker: Address) => Promise<Address>;
    send: (pool: string, call: { functionName: 'setPayout'; args: readonly [Address, Address, bigint, Hex] }, account: Address) => Promise<SentTransaction>;
    wait?: (ms: number) => Promise<unknown>;
  },
): Promise<Hex> {
  if (!sameAddress(authorization.pool, reviewed.pool) || !sameAddress(authorization.worker, reviewed.worker)) {
    throw new Error('Antseed Colony switched pools since this page read it, so nothing was sent. Reopen this page from the app.');
  }
  if (!sameAddress(authorization.payout, reviewed.payout)) throw new Error('Antseed Colony signed a link to another wallet, so nothing was sent.');
  if (authorization.chainId !== reviewed.chainId) {
    throw new Error(`Antseed Colony signed this link for chain ${authorization.chainId}, not ${reviewed.chainId}, so nothing was sent.`);
  }
  const pool = authorization.pool as Address;
  const worker = authorization.worker as Address;
  const notPool = new Error(`${authorization.pool} is not a colony pool contract, so this Mac can’t be linked there. Check the pool address in Antseed Colony.`);
  if (!await hasCode(pool)) throw notPool;
  try {
    await payoutOf(pool, worker);
  } catch {
    throw notPool;
  }
  const { hash } = await send(authorization.pool, {
    functionName: 'setPayout',
    args: [worker, authorization.payout as Address, BigInt(authorization.deadline), authorization.signature as Hex],
  }, reviewed.payout as Address);
  const wanted = authorization.payout.toLowerCase();
  let recorded: string | null = null;
  for (let attempt = 0; attempt < PAYOUT_READ_ATTEMPTS && recorded?.toLowerCase() !== wanted; attempt++) {
    if (attempt > 0) await wait(PAYOUT_READ_RETRY_MS);
    try { recorded = await payoutOf(pool, worker); } catch { /* read again */ }
  }
  if (recorded?.toLowerCase() !== wanted) {
    throw new Error(recorded === null
      ? 'The transaction confirmed, but the pool’s payout wallet could not be read. Reopen this page from the app to check.'
      : `The transaction confirmed, but the pool did not record this wallet (it pays ${recorded}).`);
  }
  return hash;
}
