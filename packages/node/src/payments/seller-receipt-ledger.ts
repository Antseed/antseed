import type { SigningKey, TypedDataDomain } from 'ethers';
import {
  EMPTY_RECEIPT_ROOT,
  RECEIPT_TREE_DEPTH,
  appendReceiptLeaf,
  decodeReceiptProof,
  emptyReceiptTree,
  encodeReceiptProof,
  hashInferenceReceipt,
  nextReceiptProof,
  receiptProof,
  receiptRootFromProof,
  receiptTreeRoot,
  recoverInferenceReceiptSigner,
  signInferenceReceipt,
  toInferenceReceiptPayload,
  type InferenceReceipt,
  type InferenceReceiptPayload,
  type ReceiptTreeState,
} from '@antseed/protocol/inference-receipt';
import { readReceiptRoot } from '@antseed/protocol/signatures';

/**
 * Seller-side inference receipt ledger: tracks each channel's acknowledged Merkle
 * anchor and pending receipts, follows the buyer's latest SpendingAuth root, and
 * generates AntseedWorkers proofs without ever gating payment or settlement.
 */

/** A receipt as stored: the fields the worker signed and its signature. */
export interface StoredInferenceReceipt {
  sessionId: string;
  /** The receipt's number in its channel, from 1. */
  index: number;
  requestId: string;
  worker: string;
  requestHash: string;
  responseHash: string;
  cost: string;
  cumulativeAmount: string;
  servedAt: number;
  signature: string;
}

/**
 * The buyer's SpendingAuth that signed a channel's first `receiptCount`
 * receipts in. Those are the channel's acknowledged receipts; the ones
 * numbered above it are pending.
 */
export interface ReceiptAnchor {
  sessionId: string;
  receiptCount: number;
  cumulativeAmount: string;
  metadata: string;
  buyerSignature: string;
  /**
   * What appending the next receipt needs of the acknowledged tree: its 32
   * frontier hashes, as one hex string (the way a proof's 32 hashes travel).
   */
  frontier: string;
}

/** Where issued receipts are kept across restarts. The sqlite ChannelStore implements it. */
export interface InferenceReceiptStore {
  /** A channel's receipts numbered `fromIndex` to `toIndex`, both included, in number order. */
  getInferenceReceipts(sessionId: string, fromIndex: number, toIndex: number): StoredInferenceReceipt[];
  getInferenceReceiptAnchor(sessionId: string): ReceiptAnchor | null;
  addInferenceReceipt(receipt: StoredInferenceReceipt): void;
  /** Keep `anchor` as the channel's anchor, in place of the one before. */
  setInferenceReceiptAnchor(anchor: ReceiptAnchor): void;
  /** Delete the channel's receipts numbered `fromIndex` and above, except any its anchor signs in. */
  dropInferenceReceipts(sessionId: string, fromIndex: number): void;
}

/** The buyer's latest SpendingAuth the seller accepted on a channel; null when it has accepted none. */
export type AcceptedAuth = {
  metadata: string;
  cumulativeAmount: bigint;
  /** The buyer's signature of it. */
  signature: string;
} | null;

export interface ReceiptRequest {
  requestId: string;
  requestHash: string;
  responseHash: string;
  cost: bigint;
  /** The seller's total for the channel with this request in it. */
  cumulativeAmount: bigint;
  /** Unix seconds. */
  servedAt: number;
}

/** What AntseedWorkers.inferenceSigned takes to show an inference was served and signed for. */
export interface ReceiptProof {
  receipt: InferenceReceipt;
  workerSignature: string;
  siblings: string[];
  /** The buyer's SpendingAuth whose metadata holds the root: its metadata, amount and signature. */
  metadata: string;
  cumulativeAmount: bigint;
  buyerSignature: string;
}

/** Receipts on their way at once on one channel. More than this and the buyer is not signing them in. */
export const MAX_PENDING_RECEIPTS = 256;

/** Channels whose tree is kept in memory; the store restores the others. */
const MAX_CACHED_CHANNELS = 1024;

interface PendingReceipt {
  stored: StoredInferenceReceipt;
  /** The tree with this receipt in it. */
  tree: ReceiptTreeState;
  root: string;
}

interface ChannelReceipts {
  /** The tree of the acknowledged receipts. */
  tree: ReceiptTreeState;
  root: string;
  anchor: ReceiptAnchor | null;
  pending: PendingReceipt[];
  /** The buyer's latest SpendingAuth carries a root that is neither this tree's nor a pending receipt's. */
  lost: boolean;
  /** Stored anchor frontier failed validation: never issue new receipts or overwrite the anchor. */
  corrupted: boolean;
}

function receiptOf(stored: StoredInferenceReceipt): InferenceReceipt {
  return {
    channelId: stored.sessionId,
    index: BigInt(stored.index),
    worker: stored.worker,
    requestHash: stored.requestHash,
    responseHash: stored.responseHash,
    cost: BigInt(stored.cost),
    cumulativeAmount: BigInt(stored.cumulativeAmount),
    servedAt: stored.servedAt,
  };
}

const sameHex = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export class SellerReceiptLedger {
  private readonly _channels = new Map<string, ChannelReceipts>();

  constructor(
    private readonly _signer: { address: string; signingKey: SigningKey },
    private readonly _domain: TypedDataDomain,
    private readonly _store: InferenceReceiptStore,
  ) {}

  /**
   * Sign the receipt of a request just served and charged, numbered after the
   * channel's latest receipt. Returns null when the channel gets no receipt:
   * the buyer signed a root this ledger does not know, already signed for the
   * request's running total, or has too many receipts waiting for it.
   * Synchronous: call it and send the result without yielding, so receipts
   * reach the buyer in the order they were numbered.
   */
  issue(channelId: string, accepted: AcceptedAuth, request: ReceiptRequest): InferenceReceiptPayload | null {
    const channel = this._follow(channelId, accepted);
    if (channel.lost || channel.pending.length >= MAX_PENDING_RECEIPTS) return null;
    // A receipt for an amount the buyer already signed (or zero/negative cost) could not be signed in.
    if (request.cost <= 0n || request.cumulativeAmount <= (accepted?.cumulativeAmount ?? 0n) || request.cost > request.cumulativeAmount) return null;
    const tip = channel.pending.at(-1)?.tree ?? channel.tree;
    const receipt: InferenceReceipt = {
      channelId,
      index: tip.count + 1n,
      worker: this._signer.address,
      requestHash: request.requestHash,
      responseHash: request.responseHash,
      cost: request.cost,
      cumulativeAmount: request.cumulativeAmount,
      servedAt: request.servedAt,
    };
    const signature = signInferenceReceipt(this._signer, this._domain, receipt);
    const payload = toInferenceReceiptPayload(receipt, signature, nextReceiptProof(tip));
    const tree = appendReceiptLeaf(tip, hashInferenceReceipt(receipt));
    const stored: StoredInferenceReceipt = {
      sessionId: channelId,
      index: Number(receipt.index),
      requestId: request.requestId,
      worker: receipt.worker,
      requestHash: receipt.requestHash,
      responseHash: receipt.responseHash,
      cost: receipt.cost.toString(),
      cumulativeAmount: receipt.cumulativeAmount.toString(),
      servedAt: receipt.servedAt,
      signature,
    };
    // Stored before the state in memory moves: a failed write leaves both as they were.
    this._store.addInferenceReceipt(stored);
    channel.pending.push({ stored, tree, root: receiptTreeRoot(tree) });
    return payload;
  }

  /**
   * Take note of a SpendingAuth the seller just accepted. `issue` and `proof`
   * do so themselves; calling this as each one is accepted keeps the anchor of
   * receipts whose root a later SpendingAuth no longer carries.
   */
  observe(channelId: string, accepted: AcceptedAuth): void {
    this._follow(channelId, accepted);
  }

  /** Drop unacknowledged pending rows and evict in-memory state when a channel closes; anchored proofs remain in the store. */
  forget(channelId: string): void {
    this._store.dropInferenceReceipts(channelId, 1);
    this._channels.delete(channelId);
  }

  /** How many of the channel's receipts the buyer has signed in. */
  acknowledgedCount(channelId: string, accepted: AcceptedAuth): number {
    const { anchor } = this._follow(channelId, accepted);
    if (
      !anchor
      || !readReceiptRoot(anchor.metadata)
      || !Number.isSafeInteger(anchor.receiptCount)
      || anchor.receiptCount < 1
      || anchor.receiptCount >= 2 ** RECEIPT_TREE_DEPTH
    ) {
      return 0;
    }
    return anchor.receiptCount;
  }

  /**
   * The proof of receipt number `index`, against the SpendingAuth that signed
   * it in. null when the buyer has not signed that receipt in. Reads and
   * hashes every acknowledged receipt of the channel: for an operator's use,
   * not for the request path.
   */
  proof(channelId: string, accepted: AcceptedAuth, index: number): ReceiptProof | null {
    const { anchor } = this._follow(channelId, accepted);
    if (!anchor || !Number.isSafeInteger(index) || index < 1 || index > anchor.receiptCount) return null;
    const leaves = this._store.getInferenceReceipts(channelId, 1, anchor.receiptCount);
    const stored = leaves[index - 1];
    if (leaves.length !== anchor.receiptCount || stored?.index !== index) return null;
    try {
      const receipt = receiptOf(stored);
      const anchorAmount = BigInt(anchor.cumulativeAmount);
      if (receipt.cost > receipt.cumulativeAmount || receipt.cumulativeAmount > anchorAmount) return null;
      const siblings = receiptProof(leaves.map((leaf) => hashInferenceReceipt(receiptOf(leaf))), BigInt(index));
      // Checked here as AntseedWorkers.inferenceSigned checks it, so that a store that no longer
      // holds what was signed gives no proof: the tree, the amount and the worker's signature.
      // (The buyer's signature was verified when its SpendingAuth was accepted. The contract's
      // conditions on time are met or not at the moment the proof is used.)
      const root = receiptRootFromProof(hashInferenceReceipt(receipt), receipt.index, siblings);
      const signedRoot = readReceiptRoot(anchor.metadata);
      if (!root || !signedRoot || !sameHex(root, signedRoot)) return null;
      const signer = recoverInferenceReceiptSigner(this._domain, receipt, stored.signature);
      if (!signer || !sameHex(signer, receipt.worker)) return null;
      return {
        receipt,
        workerSignature: stored.signature,
        siblings,
        metadata: anchor.metadata,
        cumulativeAmount: anchorAmount,
        buyerSignature: anchor.buyerSignature,
      };
    } catch {
      return null;
    }
  }

  /** The channel's state, brought up to the buyer's latest accepted SpendingAuth. */
  private _follow(channelId: string, accepted: AcceptedAuth): ChannelReceipts {
    const channel = this._load(channelId);
    if (channel.corrupted) return channel;
    const signedRoot = (accepted ? readReceiptRoot(accepted.metadata) : undefined) ?? EMPTY_RECEIPT_ROOT;
    let signedIn = channel.pending.length - 1;
    while (signedIn >= 0 && !sameHex(channel.pending[signedIn]!.root, signedRoot)) signedIn--;
    channel.lost = signedIn < 0 && !sameHex(channel.root, signedRoot);
    // A root signed for less than its latest receipt's running total proves nothing yet
    // (AntseedWorkers wants that total covered): acknowledged once the buyer has signed that much.
    const covered = signedIn >= 0 && accepted !== null
      && BigInt(channel.pending[signedIn]!.stored.cumulativeAmount) <= accepted.cumulativeAmount;
    if (covered) {
      const last = channel.pending[signedIn]!;
      const anchor: ReceiptAnchor = {
        sessionId: channelId,
        receiptCount: last.stored.index,
        cumulativeAmount: accepted.cumulativeAmount.toString(),
        metadata: accepted.metadata,
        buyerSignature: accepted.signature,
        frontier: encodeReceiptProof(last.tree.frontier),
      };
      // Stored before the state in memory moves: a failed write leaves both as they were.
      this._store.setInferenceReceiptAnchor(anchor);
      channel.pending.splice(0, signedIn + 1);
      channel.tree = last.tree;
      channel.root = last.root;
      channel.anchor = anchor;
    }
    // Paid past without being signed in: left out by the buyer, and so is everything built on it.
    // The receipts up to a root signed for too little are signed in, and wait.
    const firstNotSignedIn = covered ? 0 : signedIn + 1;
    const paid = accepted?.cumulativeAmount ?? 0n;
    const leftOut = channel.pending.findIndex(
      (pending, at) => at >= firstNotSignedIn && BigInt(pending.stored.cumulativeAmount) <= paid,
    );
    if (leftOut >= 0) {
      this._store.dropInferenceReceipts(channelId, channel.pending[leftOut]!.stored.index);
      channel.pending.length = leftOut;
    }
    return channel;
  }

  private _load(channelId: string): ChannelReceipts {
    const cached = this._channels.get(channelId);
    if (cached) {
      // Most recently used last.
      this._channels.delete(channelId);
      this._channels.set(channelId, cached);
      return cached;
    }
    const anchor = this._store.getInferenceReceiptAnchor(channelId);
    let channel: ChannelReceipts;
    if (anchor) {
      const frontier = decodeReceiptProof(anchor.frontier);
      const anchoredRoot = readReceiptRoot(anchor.metadata);
      const validTree = frontier && Number.isSafeInteger(anchor.receiptCount) && anchor.receiptCount >= 1 && anchor.receiptCount < 2 ** RECEIPT_TREE_DEPTH
        ? { count: BigInt(anchor.receiptCount), frontier }
        : null;
      const root = validTree ? receiptTreeRoot(validTree) : null;
      if (!validTree || !root || !anchoredRoot || !sameHex(root, anchoredRoot)) {
        // Keep the stored anchor readable for proof() (which rebuilds from rows) while
        // preventing any new receipts or anchor overwrites on this channel.
        channel = { tree: emptyReceiptTree(), root: EMPTY_RECEIPT_ROOT, anchor, pending: [], lost: true, corrupted: true };
        return this._cache(channelId, channel);
      }
      channel = { tree: validTree, root, anchor, pending: [], lost: false, corrupted: false };
    } else {
      const tree = emptyReceiptTree();
      channel = { tree, root: receiptTreeRoot(tree), anchor: null, pending: [], lost: false, corrupted: false };
    }
    let tip = channel.tree;
    const first = (anchor?.receiptCount ?? 0) + 1;
    for (const stored of this._store.getInferenceReceipts(channelId, first, first + MAX_PENDING_RECEIPTS - 1)) {
      if (BigInt(stored.index) !== tip.count + 1n) {
        // Not the next number: nothing from here on was built on what is held.
        this._store.dropInferenceReceipts(channelId, Number(tip.count) + 1);
        break;
      }
      try {
        tip = appendReceiptLeaf(tip, hashInferenceReceipt(receiptOf(stored)));
        channel.pending.push({ stored, tree: tip, root: receiptTreeRoot(tip) });
      } catch {
        // Corrupted unacknowledged pending row: drop the tail while keeping any intact anchor provable.
        this._store.dropInferenceReceipts(channelId, Number(tip.count) + 1);
        break;
      }
    }
    return this._cache(channelId, channel);
  }

  private _cache(channelId: string, channel: ChannelReceipts): ChannelReceipts {
    this._channels.set(channelId, channel);
    if (this._channels.size > MAX_CACHED_CHANNELS) {
      const oldest = this._channels.keys().next().value;
      if (oldest !== undefined) this._channels.delete(oldest);
    }
    return channel;
  }
}
