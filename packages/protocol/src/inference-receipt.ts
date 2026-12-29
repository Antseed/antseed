import {
  type SigningKey,
  type TypedDataDomain,
  TypedDataEncoder,
  ZeroHash,
  concat,
  getAddress,
  isHexString,
  keccak256,
  recoverAddress,
} from 'ethers';
import { INFERENCE_RECEIPT_TYPES, makeWorkersDomain } from './signatures.js';

export { INFERENCE_RECEIPT_TYPES, makeWorkersDomain };

/**
 * Inference receipts: fixed-depth (32) Merkle tree of per-request worker-signed
 * EIP-712 receipts (`AntseedWorkers` v1), anchored by the buyer's SpendingAuth
 * metadata v6 root. Empty leaves are `ZeroHash`; append proofs carry 32 siblings.
 */

export interface InferenceReceipt {
  channelId: string;
  /** The receipt's place in the channel's tree, from 1. */
  index: bigint;
  /** The address whose key signs the receipt: the seller's, or a worker's registered for it. */
  worker: string;
  requestHash: string;
  responseHash: string;
  /** USDC base units charged for this request. */
  cost: bigint;
  /** The seller's total for the channel with this request in it, USDC base units. */
  cumulativeAmount: bigint;
  /** Unix seconds. */
  servedAt: number;
}

/** A receipt as it travels with a NeedAuth: its fields as strings, the signature and the append proof. */
export interface InferenceReceiptPayload {
  channelId: string;
  index: string;
  worker: string;
  requestHash: string;
  responseHash: string;
  cost: string;
  cumulativeAmount: string;
  servedAt: number;
  /** The worker's EIP-712 signature over the receipt, in the AntseedWorkers domain. */
  signature: string;
  /**
   * The 32 sibling hashes of the receipt's position, leaf level first, as one
   * hex string. With an empty leaf they give the root the buyer last signed,
   * and with the receipt they give the next root.
   */
  appendProof: string;
}

/** Depth of a channel's receipt tree. */
export const RECEIPT_TREE_DEPTH = 32;

const MAX_UINT48 = 2 ** 48 - 1;
const MAX_UINT128 = (1n << 128n) - 1n;
const MAX_RECEIPTS = 1n << BigInt(RECEIPT_TREE_DEPTH);
const PROOF_HEX_LENGTH = 2 + RECEIPT_TREE_DEPTH * 64;
const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

function isCanonicalSignature(signature: string): boolean {
  if (!isHexString(signature, 65)) return false;
  const r = BigInt(`0x${signature.slice(2, 66)}`);
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = Number.parseInt(signature.slice(130, 132), 16);
  return r > 0n && r < SECP256K1_ORDER && s > 0n && s <= SECP256K1_HALF_ORDER && (v === 27 || v === 28);
}

/** keccak256(abi.encode(left, right)): two bytes32 words encode as their 64 bytes. */
function parent(left: string, right: string): string {
  return keccak256(concat([left, right]));
}

/** The root of an empty subtree of each height: EMPTY_SUBTREES[0] is the empty leaf. */
const EMPTY_SUBTREES: readonly string[] = (() => {
  const roots = [ZeroHash];
  for (let height = 0; height < RECEIPT_TREE_DEPTH; height++) roots.push(parent(roots[height]!, roots[height]!));
  return roots;
})();

/** The root of a channel's tree before its first receipt. Metadata without a root stands for it. */
export const EMPTY_RECEIPT_ROOT: string = EMPTY_SUBTREES[RECEIPT_TREE_DEPTH]!;

/** The receipt hash: a leaf of the channel's tree, and the EIP-712 struct hash of what the worker signs. */
export function hashInferenceReceipt(receipt: InferenceReceipt): string {
  return TypedDataEncoder.hashStruct('InferenceReceipt', INFERENCE_RECEIPT_TYPES, receipt);
}

/** The digest the worker signs. */
export function inferenceReceiptDigest(domain: TypedDataDomain, receipt: InferenceReceipt): string {
  return TypedDataEncoder.hash(domain, INFERENCE_RECEIPT_TYPES, receipt);
}

/**
 * Sign a receipt. Synchronous, so a seller numbers, signs and sends a receipt
 * without yielding: receipts reach the buyer in the order they were numbered.
 */
export function signInferenceReceipt(
  signer: { signingKey: SigningKey },
  domain: TypedDataDomain,
  receipt: InferenceReceipt,
): string {
  return signer.signingKey.sign(inferenceReceiptDigest(domain, receipt)).serialized;
}

/** The address that signed `receipt`, or null when the signature is malformed or non-canonical for OpenZeppelin ECDSA. */
export function recoverInferenceReceiptSigner(
  domain: TypedDataDomain,
  receipt: InferenceReceipt,
  signature: string,
): string | null {
  if (!isCanonicalSignature(signature)) return null;
  try {
    return recoverAddress(inferenceReceiptDigest(domain, receipt), signature);
  } catch {
    return null;
  }
}

/**
 * The root of the tree that holds `leaf` as receipt number `index` (from 1),
 * given the sibling hashes from the leaf up. null when the proof is malformed.
 * Mirrors AntseedWorkers.rootFrom.
 */
export function receiptRootFromProof(leaf: string, index: bigint, siblings: readonly string[]): string | null {
  if (index < 1n || index > MAX_RECEIPTS || siblings.length !== RECEIPT_TREE_DEPTH || !isHexString(leaf, 32)) return null;
  let position = index - 1n;
  let root: string = leaf;
  for (const sibling of siblings) {
    if (!isHexString(sibling, 32)) return null;
    root = (position & 1n) === 0n ? parent(root, sibling) : parent(sibling, root);
    position >>= 1n;
  }
  return root;
}

/**
 * The root after `leaf` is put at position `index`, when `siblings` show that
 * the position is empty in the tree with root `currentRoot`. null when they do
 * not: the proof is malformed, the position is taken, or it belongs to another
 * tree. Every other leaf of the tree is left as it was.
 */
export function appendReceiptToRoot(
  currentRoot: string | undefined,
  leaf: string,
  index: bigint,
  siblings: readonly string[],
): string | null {
  if (leaf === ZeroHash) return null;
  const before = receiptRootFromProof(ZeroHash, index, siblings);
  if (before === null || before.toLowerCase() !== (currentRoot ?? EMPTY_RECEIPT_ROOT).toLowerCase()) return null;
  return receiptRootFromProof(leaf, index, siblings);
}

/**
 * What appending needs of a tree: how many receipts it holds and, for each
 * level whose bit is set in that count, the root of the full subtree waiting
 * for its right-hand neighbour. At most 32 hashes, whatever the count.
 */
export interface ReceiptTreeState {
  count: bigint;
  /** One entry per level; entries of levels whose bit is clear in `count` are not read. */
  frontier: string[];
}

export function emptyReceiptTree(): ReceiptTreeState {
  return { count: 0n, frontier: Array<string>(RECEIPT_TREE_DEPTH).fill(ZeroHash) };
}

/** Root of the tree in `state`. */
export function receiptTreeRoot(state: ReceiptTreeState): string {
  let root = ZeroHash;
  for (let height = 0; height < RECEIPT_TREE_DEPTH; height++) {
    root = ((state.count >> BigInt(height)) & 1n) === 1n
      ? parent(state.frontier[height]!, root)
      : parent(root, EMPTY_SUBTREES[height]!);
  }
  return root;
}

/** The sibling hashes of the next free position (receipt number `count + 1`), leaf level first. */
export function nextReceiptProof(state: ReceiptTreeState): string[] {
  const siblings: string[] = [];
  for (let height = 0; height < RECEIPT_TREE_DEPTH; height++) {
    siblings.push(((state.count >> BigInt(height)) & 1n) === 1n ? state.frontier[height]! : EMPTY_SUBTREES[height]!);
  }
  return siblings;
}

/**
 * `state` with `leaf` appended as receipt number `count + 1`. The input is not
 * changed. A frontier holds one receipt fewer than the tree has positions (a
 * full tree has no next position to keep hashes for), so the last position,
 * which the contract would take, is refused here.
 */
export function appendReceiptLeaf(state: ReceiptTreeState, leaf: string): ReceiptTreeState {
  if (state.count < 0n || state.frontier.length !== RECEIPT_TREE_DEPTH) {
    throw new Error('Malformed receipt tree state');
  }
  if (state.count >= MAX_RECEIPTS - 1n) throw new Error('Receipt tree is full');
  if (!isHexString(leaf, 32) || leaf === ZeroHash) throw new Error('Receipt leaf must be a non-zero bytes32 hex string');
  const frontier = [...state.frontier];
  let node: string = leaf;
  let size = state.count + 1n;
  for (let height = 0; height < RECEIPT_TREE_DEPTH; height++) {
    if ((size & 1n) === 1n) {
      frontier[height] = node;
      break;
    }
    node = parent(frontier[height]!, node);
    size >>= 1n;
  }
  return { count: state.count + 1n, frontier };
}

/**
 * The proof of receipt number `index` (from 1) in the tree whose leaves are
 * `leaves`, in order: what AntseedWorkers.inferenceSigned takes as `siblings`.
 */
export function receiptProof(leaves: readonly string[], index: bigint): string[] {
  if (index < 1n || index > BigInt(leaves.length)) throw new Error(`No receipt number ${index} among ${leaves.length}`);
  for (const leaf of leaves) {
    if (!isHexString(leaf, 32)) throw new Error('Receipt leaf must be a bytes32 hex string');
  }
  let level = [...leaves];
  let position = Number(index - 1n);
  const siblings: string[] = [];
  for (let height = 0; height < RECEIPT_TREE_DEPTH; height++) {
    const empty = EMPTY_SUBTREES[height]!;
    siblings.push(level[(position ^ 1) >>> 0] ?? empty);
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(parent(level[i]!, level[i + 1] ?? empty));
    level = next;
    position >>>= 1;
  }
  return siblings;
}

/** The 32 sibling hashes as one hex string, as a receipt payload carries them. */
export function encodeReceiptProof(siblings: readonly string[]): string {
  if (siblings.length !== RECEIPT_TREE_DEPTH) {
    throw new Error(`A receipt proof has ${RECEIPT_TREE_DEPTH} bytes32 hashes`);
  }
  for (let i = 0; i < RECEIPT_TREE_DEPTH; i++) {
    if (!(i in siblings) || !isHexString(siblings[i], 32)) {
      throw new Error(`A receipt proof has ${RECEIPT_TREE_DEPTH} bytes32 hashes`);
    }
  }
  return concat(siblings as string[]).toLowerCase();
}

/** The sibling hashes in `proof`, or null when it is not 32 bytes32 values. */
export function decodeReceiptProof(proof: string): string[] | null {
  if (proof.length !== PROOF_HEX_LENGTH || !isHexString(proof)) return null;
  const lower = proof.toLowerCase();
  const siblings: string[] = [];
  for (let i = 0; i < RECEIPT_TREE_DEPTH; i++) siblings.push(`0x${lower.slice(2 + i * 64, 66 + i * 64)}`);
  return siblings;
}

export function toInferenceReceiptPayload(
  receipt: InferenceReceipt,
  signature: string,
  siblings: readonly string[],
): InferenceReceiptPayload {
  return {
    channelId: receipt.channelId,
    index: receipt.index.toString(),
    worker: receipt.worker,
    requestHash: receipt.requestHash,
    responseHash: receipt.responseHash,
    cost: receipt.cost.toString(),
    cumulativeAmount: receipt.cumulativeAmount.toString(),
    servedAt: receipt.servedAt,
    signature,
    appendProof: encodeReceiptProof(siblings),
  };
}

function decimal(value: unknown, max: bigint): bigint | null {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,39})$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= max ? parsed : null;
}

function bytes32(value: unknown): string | null {
  return typeof value === 'string' && isHexString(value, 32) ? value.toLowerCase() : null;
}

/**
 * The receipt, signature and sibling hashes in a payload, or null when any
 * field is missing, malformed or out of the range the contract's types hold.
 */
export function parseInferenceReceiptPayload(
  payload: unknown,
): { receipt: InferenceReceipt; signature: string; siblings: string[] } | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const fields = payload as Record<string, unknown>;
  const channelId = bytes32(fields.channelId);
  const requestHash = bytes32(fields.requestHash);
  const responseHash = bytes32(fields.responseHash);
  const index = decimal(fields.index, MAX_RECEIPTS);
  const cost = decimal(fields.cost, MAX_UINT128);
  const cumulativeAmount = decimal(fields.cumulativeAmount, MAX_UINT128);
  const servedAt = fields.servedAt;
  const signature = fields.signature;
  const siblings = typeof fields.appendProof === 'string' ? decodeReceiptProof(fields.appendProof) : null;
  if (
    !channelId || !requestHash || !responseHash || index === null || index < 1n || cost === null || cumulativeAmount === null || !siblings
    || typeof servedAt !== 'number' || !Number.isSafeInteger(servedAt) || servedAt < 0 || servedAt > MAX_UINT48
    || typeof signature !== 'string' || !isHexString(signature, 65)
    || typeof fields.worker !== 'string' || !isHexString(fields.worker, 20)
  ) {
    return null;
  }
  return {
    receipt: { channelId, index, worker: getAddress(fields.worker.toLowerCase()), requestHash, responseHash, cost, cumulativeAmount, servedAt },
    signature,
    siblings,
  };
}
