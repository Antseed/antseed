/**
 * Golden test vectors pinning the AntseedWorkers v1 EIP-712 receipt, fixed-depth
 * Merkle tree, and SpendingAuth metadata v6 encodings.
 */

import { describe, it, expect } from 'vitest';
import { AbiCoder, Signature, TypedDataEncoder, Wallet, ZeroHash, concat, id, keccak256 } from 'ethers';
import {
  EMPTY_RECEIPT_ROOT,
  INFERENCE_RECEIPT_TYPES,
  RECEIPT_TREE_DEPTH,
  appendReceiptLeaf,
  appendReceiptToRoot,
  decodeReceiptProof,
  emptyReceiptTree,
  encodeReceiptProof,
  hashInferenceReceipt,
  inferenceReceiptDigest,
  makeWorkersDomain,
  nextReceiptProof,
  parseInferenceReceiptPayload,
  receiptProof,
  receiptRootFromProof,
  receiptTreeRoot,
  recoverInferenceReceiptSigner,
  signInferenceReceipt,
  toInferenceReceiptPayload,
  type InferenceReceipt,
  type ReceiptTreeState,
} from './inference-receipt.js';
import {
  METADATA_VERSION_RECEIPTS,
  SPENDING_AUTH_TYPES,
  ZERO_METADATA,
  decodeSpendingAuthMetadata,
  encodeMetadata,
  getServiceMetadataId,
  makeChannelsDomain,
  readReceiptRoot,
  signSpendingAuth,
} from './signatures.js';
import { decodeNeedAuth, encodeNeedAuth } from './payment-codec.js';

const coder = AbiCoder.defaultAbiCoder();
const testKey = (hex: string) => new Wallet('0x' + hex.padStart(64, '0'));
const testAddress = (hex: string) => '0x' + hex.padStart(40, '0');

// Fixed synthetic test keys and addresses for deterministic vector checks.
const buyer = testKey('a11ce');
const seller = testKey('b0b');
const workers = [testKey('3ac'), testKey('c0da'), testKey('5ba2c')];
const workersDomain = makeWorkersDomain(8453, testAddress('c0de'));
const channelsDomain = makeChannelsDomain(8453, testAddress('c4a7'));
const SERVED_AT = 1_800_000_000;

const channelId = keccak256(coder.encode(['address', 'address', 'bytes32'], [buyer.address, seller.address, id('salt')]));
const receipts: InferenceReceipt[] = workers.map((worker, position) => {
  const index = BigInt(position + 1);
  return {
    channelId,
    index,
    worker: worker.address,
    requestHash: id(`request ${index}`),
    responseHash: id(`response ${index}`),
    cost: 1000n * index,
    cumulativeAmount: 500n * index * (index + 1n),
    servedAt: SERVED_AT,
  };
});
const leaves = receipts.map(hashInferenceReceipt);

function treeOf(count: number, leafAt: (position: number) => string = (position) => id(`leaf ${position}`)): {
  state: ReceiptTreeState;
  leaves: string[];
} {
  let state = emptyReceiptTree();
  const made: string[] = [];
  for (let position = 0; position < count; position++) {
    made.push(leafAt(position));
    state = appendReceiptLeaf(state, made[position]!);
  }
  return { state, leaves: made };
}

describe('inference receipt vectors shared with the AntseedWorkers contract', () => {
  it('pins the receipt hash', () => {
    expect(leaves[0]).toBe('0x33a6ac37d0172c1daf83b1da47dbdf5d702ffe9e18557202f3a6b7726140af42');
    expect(leaves[0]).toBe(keccak256(coder.encode(
      ['bytes32', 'bytes32', 'uint64', 'address', 'bytes32', 'bytes32', 'uint128', 'uint128', 'uint48'],
      [
        id('InferenceReceipt(bytes32 channelId,uint64 index,address worker,bytes32 requestHash,bytes32 responseHash,uint128 cost,uint128 cumulativeAmount,uint48 servedAt)'),
        channelId, 1n, workers[0]!.address, id('request 1'), id('response 1'), 1000n, 1000n, SERVED_AT,
      ],
    )));
  });

  it('pins the tree root and the proof of the third receipt', () => {
    const proof = receiptProof(leaves, 3n);
    expect(keccak256(encodeReceiptProof(proof))).toBe('0xef5849324e0871b928089f42be0bb4b578344cb5d9d91e967df80674dd71c8bd');
    expect(receiptRootFromProof(leaves[2]!, 3n, proof)).toBe('0x08543f557dd161f9bf5b875860ff588095867ebe72d3c6f3b0692ed23d8ac2c5');
    expect(receiptTreeRoot(treeOf(3, (position) => leaves[position]!).state)).toBe(
      '0x08543f557dd161f9bf5b875860ff588095867ebe72d3c6f3b0692ed23d8ac2c5',
    );
  });

  it('pins what the worker signs', async () => {
    const digest = inferenceReceiptDigest(workersDomain, receipts[2]!);
    expect(digest).toBe('0xe73edf91f5485e0a8045a45d6a826c85f00261b32c06379e0bea42f2c866e12e');
    const signature = signInferenceReceipt(workers[2]!, workersDomain, receipts[2]!);
    expect(signature).toBe(
      '0x61a047fd52055fcbdab1de160774ba9296c5b268a6c1c1ba438fe3feba29458430436431dbd832d7d191a2764402d1a626fb3246b35e9802f39cca1e9bf09cd51b',
    );
    // The synchronous signature is the one a wallet's signTypedData gives.
    expect(signature).toBe(await workers[2]!.signTypedData(workersDomain, INFERENCE_RECEIPT_TYPES, receipts[2]!));
    expect(recoverInferenceReceiptSigner(workersDomain, receipts[2]!, signature)).toBe(workers[2]!.address);
  });

  it('pins what the buyer signs: the unchanged SpendingAuth, over metadata that holds the root', async () => {
    const metadata = {
      ...ZERO_METADATA,
      cumulativeInputTokens: 300n,
      cumulativeOutputTokens: 600n,
      cumulativeRequestCount: 3n,
      receiptRoot: receiptTreeRoot(treeOf(3, (position) => leaves[position]!).state),
    };
    const metadataHash = keccak256(encodeMetadata(metadata));
    expect(metadataHash).toBe('0x263f8d8351e9b9b727332e3ed9b51ad91b0e9774226efe4f14071082ece5165b');
    const spending = { channelId, cumulativeAmount: 6000n, metadataHash };
    expect(TypedDataEncoder.hash(channelsDomain, SPENDING_AUTH_TYPES, spending)).toBe(
      '0xe2e1e20bddd5f7dcead272856a279a5c5f2b0f77d5362bb5d948867a4859fbb0',
    );
    expect(await signSpendingAuth(buyer, channelsDomain, spending)).toBe(
      '0xbafdeb8ffe87557e2e231703f2fc1d04b724c07678a8a8856e48ed37979b1a414e44cf6670a59e9ee99a92f809aabe76a1e15e4040674931d4d9b2431ae2db671b',
    );
  });
});

describe('receipt tree', () => {
  it('starts at the root of 2^32 empty leaves', () => {
    let root = ZeroHash;
    for (let height = 0; height < RECEIPT_TREE_DEPTH; height++) root = keccak256(coder.encode(['bytes32', 'bytes32'], [root, root]));
    expect(EMPTY_RECEIPT_ROOT).toBe(root);
    expect(receiptTreeRoot(emptyReceiptTree())).toBe(root);
  });

  it('keeps the same root whether it is grown leaf by leaf or built from all leaves', () => {
    for (const count of [1, 2, 3, 4, 5, 7, 8, 9, 16, 31, 33]) {
      const { state, leaves: made } = treeOf(count);
      const root = receiptTreeRoot(state);
      for (let index = 1n; index <= BigInt(count); index++) {
        expect(receiptRootFromProof(made[Number(index) - 1]!, index, receiptProof(made, index))).toBe(root);
      }
    }
  });

  it('gives each next receipt a proof that extends the root before it, and fits no taken position', () => {
    let state = emptyReceiptTree();
    let root: string | undefined;
    for (let position = 0; position < 20; position++) {
      const leaf = id(`leaf ${position}`);
      const index = BigInt(position + 1);
      const proof = nextReceiptProof(state);
      const next = appendReceiptToRoot(root, leaf, index, proof);
      state = appendReceiptLeaf(state, leaf);
      expect(next).toBe(receiptTreeRoot(state));
      // The same proof no longer fits once the position is taken, and never fitted the one before it.
      expect(appendReceiptToRoot(next!, id('again'), index, proof)).toBeNull();
      if (index > 1n) expect(appendReceiptToRoot(root, leaf, index - 1n, proof)).toBeNull();
      root = next!;
    }
  });

  it('leaves every earlier receipt provable after an append', () => {
    const { state, leaves: made } = treeOf(5);
    const sixth = id('sixth');
    const root = appendReceiptToRoot(receiptTreeRoot(state), sixth, 6n, nextReceiptProof(state))!;
    const all = [...made, sixth];
    for (let index = 1n; index <= 6n; index++) {
      expect(receiptRootFromProof(all[Number(index) - 1]!, index, receiptProof(all, index))).toBe(root);
    }
  });

  it('refuses an append that is malformed or belongs to another tree', () => {
    const { state } = treeOf(3);
    const root = receiptTreeRoot(state);
    const proof = nextReceiptProof(state);
    const leaf = id('fourth');
    expect(appendReceiptToRoot(root, leaf, 4n, proof)).not.toBeNull();
    expect(appendReceiptToRoot(root, ZeroHash, 4n, proof)).toBeNull();
    expect(appendReceiptToRoot(root, leaf, 0n, proof)).toBeNull();
    expect(appendReceiptToRoot(root, leaf, (1n << 32n) + 1n, proof)).toBeNull();
    expect(appendReceiptToRoot(root, leaf, 4n, proof.slice(1))).toBeNull();
    expect(appendReceiptToRoot(root, leaf, 3n, receiptProof(treeOf(3).leaves, 3n))).toBeNull();
    expect(appendReceiptToRoot(receiptTreeRoot(treeOf(2).state), leaf, 4n, proof)).toBeNull();
    expect(appendReceiptToRoot(undefined, leaf, 4n, proof)).toBeNull();
    const swapped = [...proof];
    swapped[5] = id('not a sibling');
    expect(appendReceiptToRoot(root, leaf, 4n, swapped)).toBeNull();
  });

  it('allows a skipped position, which only leaves a gap', () => {
    const { state } = treeOf(1);
    // Receipt number 3 of a tree that holds one: position 2 is empty, and so is position 1.
    const siblings = receiptProof([id('leaf 0'), ZeroHash, ZeroHash], 3n);
    const root = appendReceiptToRoot(receiptTreeRoot(state), id('third'), 3n, siblings);
    expect(root).toBe(receiptRootFromProof(id('third'), 3n, siblings));
    expect(root).not.toBeNull();
  });

  it('refuses to append past what a frontier can hold', () => {
    // A tree one receipt short of full, without building it: every level's subtree is waiting.
    const almostFull = { count: (1n << 32n) - 2n, frontier: emptyReceiptTree().frontier.map((_, level) => id(`subtree ${level}`)) };
    const last = appendReceiptLeaf(almostFull, id('leaf'));
    expect(last.count).toBe((1n << 32n) - 1n);
    // Its root still depends on every level, as a tree with all but the last position taken must.
    expect(receiptTreeRoot(last)).not.toBe(receiptTreeRoot(emptyReceiptTree()));
    expect(() => appendReceiptLeaf(last, id('one more'))).toThrow('Receipt tree is full');
  });
});

describe('SpendingAuth metadata with a receipt root', () => {
  const usage = {
    cumulativeInputTokens: 11n,
    cumulativeOutputTokens: 22n,
    cumulativeRequestCount: 3n,
    cumulativeInputCharacters: 5n,
    services: [{
      serviceId: getServiceMetadataId('service-a'),
      cumulativeAmount: 7n,
      cumulativeInputTokens: 11n,
      cumulativeCachedInputTokens: 1n,
      cumulativeOutputTokens: 22n,
      cumulativeRequestCount: 3n,
      cumulativeOutputImages: 0n,
    }],
  };
  const root = id('a root');

  it('encodes exactly as before when there is no root', () => {
    expect(readReceiptRoot(encodeMetadata(usage))).toBeUndefined();
    expect(decodeSpendingAuthMetadata(encodeMetadata(usage)).version).toBe(5n);
    expect(decodeSpendingAuthMetadata(encodeMetadata(usage))).not.toHaveProperty('receiptRoot');
  });

  it('puts the root in the tenth word, where the contract reads it, and keeps the leading words', () => {
    const encoded = encodeMetadata({ ...usage, receiptRoot: root });
    expect(METADATA_VERSION_RECEIPTS).toBe(6n);
    expect(`0x${encoded.slice(2 + 9 * 64, 2 + 10 * 64)}`).toBe(root);
    expect(readReceiptRoot(encoded)).toBe(root);
    // The stats contract reads the first four words of any version.
    expect(coder.decode(['uint256', 'uint256', 'uint256', 'uint256'], encoded).map(BigInt)).toEqual([6n, 11n, 22n, 3n]);
    const decoded = decodeSpendingAuthMetadata(encoded);
    expect(decoded.version).toBe(6n);
    expect(decoded.receiptRoot).toBe(root);
    expect(decoded.cumulativeInputCharacters).toBe(5n);
    expect(decoded.services).toHaveLength(1);
    expect(encodeMetadata(decoded)).toBe(encoded);
  });

  it('carries a pool worker block after it unchanged', () => {
    const tail = [{ worker: workers[0]!.address, cumulativeAmount: 4n }];
    const encoded = encodeMetadata({ ...usage, receiptRoot: root, workers: tail });
    expect(readReceiptRoot(encoded)).toBe(root);
    expect(decodeSpendingAuthMetadata(encoded).workers).toEqual(tail);
    expect(encoded.startsWith(encodeMetadata({ ...usage, receiptRoot: root }))).toBe(true);
  });

  it('reads no root from other versions or from short bytes', () => {
    const v6 = encodeMetadata({ ...usage, receiptRoot: root });
    expect(readReceiptRoot(v6.slice(0, 2 + 10 * 64 - 2))).toBeUndefined();
    expect(readReceiptRoot(`0x${'0'.repeat(63)}5${v6.slice(66)}`)).toBeUndefined();
    expect(readReceiptRoot('0x')).toBeUndefined();
    expect(readReceiptRoot('not hex')).toBeUndefined();
    // Half a byte too many: not bytes at all, and still no throw.
    expect(readReceiptRoot(`${v6}0`)).toBeUndefined();
  });

  it('refuses a root that is not 32 bytes', () => {
    expect(() => encodeMetadata({ ...usage, receiptRoot: '0x1234' })).toThrow('receiptRoot must be a bytes32 hex string');
    expect(() => encodeMetadata({ ...usage, receiptRoot: '' })).toThrow('receiptRoot must be a bytes32 hex string');
  });
});

describe('receipt payload', () => {
  const signature = signInferenceReceipt(workers[0]!, workersDomain, receipts[0]!);
  const payload = toInferenceReceiptPayload(receipts[0]!, signature, nextReceiptProof(emptyReceiptTree()));

  it('round-trips a receipt, its signature and its proof', () => {
    const parsed = parseInferenceReceiptPayload(JSON.parse(JSON.stringify(payload)));
    expect(parsed?.receipt).toEqual(receipts[0]);
    expect(parsed?.signature).toBe(signature);
    expect(parsed?.siblings).toEqual(nextReceiptProof(emptyReceiptTree()));
    expect(decodeReceiptProof(payload.appendProof)).toHaveLength(RECEIPT_TREE_DEPTH);
  });

  it('refuses a payload with a missing, malformed or out-of-range field', () => {
    const broken: Array<Record<string, unknown>> = [
      { channelId: '0x1234' },
      { index: '0' },
      { index: '-1' },
      { index: '01' },
      { index: ((1n << 32n) + 1n).toString() },
      { index: (1n << 64n).toString() },
      { worker: '0x1234' },
      { requestHash: 'zz' },
      { responseHash: undefined },
      { cost: 1000 },
      { cost: (1n << 128n).toString() },
      { cumulativeAmount: '1e3' },
      { servedAt: '1800000000' },
      { servedAt: 2 ** 48 },
      { servedAt: 1.5 },
      { signature: '0x1234' },
      { appendProof: payload.appendProof.slice(0, -2) },
      { appendProof: nextReceiptProof(emptyReceiptTree()) },
    ];
    for (const change of broken) expect(parseInferenceReceiptPayload({ ...payload, ...change })).toBeNull();
    expect(parseInferenceReceiptPayload(null)).toBeNull();
    expect(parseInferenceReceiptPayload([payload])).toBeNull();
    expect(parseInferenceReceiptPayload('receipt')).toBeNull();
  });

  it('rejects malleable high-s, non-27/28 v, and 64-byte compact worker signatures', () => {
    const sig = Signature.from(signature);
    const secpOrder = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const highS = (secpOrder - BigInt(sig.s)).toString(16).padStart(64, '0');
    const flippedV = (sig.v === 27 ? 28 : 27).toString(16).padStart(2, '0');
    expect(recoverInferenceReceiptSigner(workersDomain, receipts[0]!, `${sig.r}${highS}${flippedV}`)).toBeNull();
    expect(recoverInferenceReceiptSigner(workersDomain, receipts[0]!, `${sig.r}${sig.s.slice(2)}00`)).toBeNull();
    expect(recoverInferenceReceiptSigner(workersDomain, receipts[0]!, `${sig.r}${sig.s.slice(2)}01`)).toBeNull();
    expect(recoverInferenceReceiptSigner(workersDomain, receipts[0]!, `${sig.r}${sig.s.slice(2)}23`)).toBeNull();
    expect(recoverInferenceReceiptSigner(workersDomain, receipts[0]!, sig.compactSerialized)).toBeNull();
  });

  it('validates 32-byte word widths in Merkle proof helpers and normalizes proof hex casing', () => {
    const siblings = nextReceiptProof(emptyReceiptTree());
    const realLeaf = hashInferenceReceipt(receipts[0]!);
    // Reject splicing empty leaf with a 64-byte sibling to forge a parent hash.
    expect(receiptRootFromProof('0x', 1n, [concat([realLeaf, siblings[0]!]), ...siblings.slice(1)])).toBeNull();
    expect(receiptRootFromProof('0x1234', 1n, siblings)).toBeNull();
    expect(receiptRootFromProof('not-hex', 1n, siblings)).toBeNull();
    expect(receiptRootFromProof(realLeaf, 1n, ['0x1234', ...siblings.slice(1)])).toBeNull();
    expect(receiptRootFromProof(realLeaf, 1n, ['not-hex', ...siblings.slice(1)])).toBeNull();

    expect(() => appendReceiptLeaf(emptyReceiptTree(), ZeroHash)).toThrow('non-zero bytes32');
    expect(() => appendReceiptLeaf(emptyReceiptTree(), '0x1234')).toThrow('non-zero bytes32');
    expect(() => encodeReceiptProof(['0x1234', ...siblings.slice(1)])).toThrow('bytes32');

    const sparse = [...siblings];
    delete sparse[3];
    expect(() => encodeReceiptProof(sparse)).toThrow('bytes32');

    const upperProof = `0x${encodeReceiptProof(siblings).slice(2).toUpperCase()}`;
    expect(decodeReceiptProof(upperProof)).toEqual(siblings);
  });

  it('travels in a NeedAuth, strips untrusted extra properties, and drops malformed receipts without losing the frame', () => {
    const needAuth = {
      channelId,
      requiredCumulativeAmount: '1000',
      currentAcceptedCumulative: '0',
      deposit: '5000',
      requestId: 'request-1',
      lastRequestCost: '1000',
    };
    expect(decodeNeedAuth(encodeNeedAuth({ ...needAuth, receipt: payload })).receipt).toEqual(payload);
    const withExtra = decodeNeedAuth(encodeNeedAuth({
      ...needAuth,
      receipt: { ...payload, injected: 'attacker-field' } as unknown as typeof payload,
    }));
    expect(withExtra.receipt).toEqual(payload);
    expect('injected' in (withExtra.receipt as unknown as Record<string, unknown>)).toBe(false);
    const malformed = decodeNeedAuth(encodeNeedAuth({ ...needAuth, receipt: { ...payload, cost: 'a lot' } }));
    expect(malformed.receipt).toBeUndefined();
    expect(malformed.lastRequestCost).toBe('1000');
    expect(decodeNeedAuth(encodeNeedAuth(needAuth)).receipt).toBeUndefined();
  });
});
