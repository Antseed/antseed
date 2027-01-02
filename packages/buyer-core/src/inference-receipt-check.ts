import type { TypedDataDomain } from 'ethers';
import {
  appendReceiptToRoot,
  hashInferenceReceipt,
  parseInferenceReceiptPayload,
  recoverInferenceReceiptSigner,
} from '@antseed/protocol/inference-receipt';

/**
 * Buyer-side verification of an inference receipt before signing its new Merkle
 * root into SpendingAuth metadata v6. Checks buyer-known hashes, cost, seller,
 * canonical worker signature, bounded clock skew, and append-only root transition.
 */

/** How far a receipt's time may be from the buyer's clock, in seconds. */
export const RECEIPT_CLOCK_TOLERANCE_SECS = 600;

export interface ReceiptExpectation {
  /** The AntseedWorkers domain, from the buyer's own configuration. */
  domain: TypedDataDomain;
  channelId: string;
  /**
   * The channel's on-chain seller: the address a receipt's worker must be.
   * AntseedWorkers also takes a worker registered for the seller; a buyer
   * would have to read that registry to accept one, and does not yet.
   */
  sellerAddress: string;
  /** The buyer's own hash of the request it sent. */
  requestHash: string;
  /** The buyer's own hash of the response it received. */
  responseHash: string;
  /** The cost the buyer accepted for the request. */
  cost: bigint;
  /** The cumulative amount of the SpendingAuth the receipt's root goes into. */
  signedCumulative: bigint;
  /** The receipt root the buyer last signed on the channel; undefined when it has signed none. */
  currentRoot: string | undefined;
  /** The buyer's clock, unix seconds. */
  nowSecs: number;
}

/** The root to sign with the receipt in it, or why the receipt is left out. */
export type ReceiptCheck = { root: string; index: bigint } | { problem: string };

/**
 * A receipt verified against buyer hashes, cost, clock skew, worker signature,
 * and append proof, waiting only for the signed cumulative amount to reach its
 * `cumulativeAmount` (for example while a reserve top-up is pending).
 */
export interface DeferredInferenceReceipt {
  channelId: string;
  index: bigint;
  leaf: string;
  cumulativeAmount: bigint;
  siblings: readonly string[];
  /** Projected root after appending this receipt onto the prior signed or queued root. */
  projectedRoot: string;
}

export type ReceiptEvaluation =
  | { status: 'accepted'; root: string; index: bigint }
  | { status: 'deferred'; receipt: DeferredInferenceReceipt; problem: string }
  | { status: 'rejected'; problem: string };

const sameHex = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Verify a receipt payload. When every check passes except
 * `receipt.cumulativeAmount > expected.signedCumulative`, checks the append
 * proof against `projectedRoot ?? expected.currentRoot` and returns
 * `status: 'deferred'` so callers can retain it until a later SpendingAuth
 * covers its running total.
 */
export function evaluateInferenceReceipt(
  payload: unknown,
  expected: ReceiptExpectation,
  projectedRoot?: string,
): ReceiptEvaluation {
  const parsed = parseInferenceReceiptPayload(payload);
  if (!parsed) return { status: 'rejected', problem: 'malformed' };
  const { receipt, signature, siblings } = parsed;
  if (!sameHex(receipt.channelId, expected.channelId)) return { status: 'rejected', problem: 'another channel' };
  if (!sameHex(receipt.requestHash, expected.requestHash)) return { status: 'rejected', problem: 'not the request the buyer sent' };
  if (!sameHex(receipt.responseHash, expected.responseHash)) return { status: 'rejected', problem: 'not the response the buyer received' };
  if (receipt.cost !== expected.cost) {
    return { status: 'rejected', problem: `cost ${receipt.cost} is not the ${expected.cost} the buyer accepted` };
  }
  // AntseedWorkers takes a receipt only with a SpendingAuth that covers its running total.
  if (receipt.cost > receipt.cumulativeAmount) return { status: 'rejected', problem: 'cost above its running total' };
  if (!Number.isFinite(expected.nowSecs) || Math.abs(receipt.servedAt - expected.nowSecs) > RECEIPT_CLOCK_TOLERANCE_SECS) {
    return { status: 'rejected', problem: 'time too far from now' };
  }
  if (!sameHex(receipt.worker, expected.sellerAddress)) return { status: 'rejected', problem: 'worker is not the seller' };
  const signer = recoverInferenceReceiptSigner(expected.domain, receipt, signature);
  if (!signer || !sameHex(signer, receipt.worker)) return { status: 'rejected', problem: 'not signed by its worker' };
  const leaf = hashInferenceReceipt(receipt);
  if (receipt.cumulativeAmount > expected.signedCumulative) {
    const nextProjected = appendReceiptToRoot(projectedRoot ?? expected.currentRoot, leaf, receipt.index, siblings);
    if (!nextProjected) return { status: 'rejected', problem: 'does not extend the receipts already signed' };
    return {
      status: 'deferred',
      problem: `running total ${receipt.cumulativeAmount} is above the ${expected.signedCumulative} being signed`,
      receipt: {
        channelId: receipt.channelId,
        index: receipt.index,
        leaf,
        cumulativeAmount: receipt.cumulativeAmount,
        siblings,
        projectedRoot: nextProjected,
      },
    };
  }
  const root = appendReceiptToRoot(expected.currentRoot, leaf, receipt.index, siblings);
  if (!root) return { status: 'rejected', problem: 'does not extend the receipts already signed' };
  return { status: 'accepted', root, index: receipt.index };
}

export function checkInferenceReceipt(payload: unknown, expected: ReceiptExpectation): ReceiptCheck {
  const result = evaluateInferenceReceipt(payload, expected);
  if (result.status === 'accepted') return { root: result.root, index: result.index };
  return { problem: result.problem };
}
