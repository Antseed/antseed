import { describe, expect, it } from 'vitest';
import { AbiCoder, TypedDataEncoder, Wallet, concat, getAddress, keccak256, toUtf8Bytes, zeroPadValue } from 'ethers';
import {
  EIP1271_SWEEP_ADAPTERS,
  getEip1271SweepAdapter,
  hashSweepEip3009Digest,
  verifyAnySweepSignature,
  verifyEip1271WrappedSweepSignature,
} from '../src/payments/evm/eip1271-sweep-adapters.js';
import {
  buildReceiveAuthorization,
  makeUsdcDomain,
} from '../src/payments/evm/signatures.js';
import type { SweepRequestPayload } from '../src/types/protocol.js';

const CHAIN_ID = 8453;
const RELAY = '0x8A791620dd6260079BF849Dc5567aDC3F2FdC318';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const BIZ_DELEGATE = '0xd2e28229f6f2c235e57de2ebc727025a1d0530fb';
const SMA_DELEGATE = '0x69007702764179f14f51cdce752f4f775d74e139';
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = SECP256K1_N / 2n;

const BUYER = new Wallet('0x' + 'a1'.repeat(32));
const OTHER = new Wallet('0x' + 'c3'.repeat(32));

async function makeBasePayload(): Promise<{ payload: SweepRequestPayload; digest: string }> {
  const { message, signature } = await buildReceiveAuthorization(
    BUYER,
    makeUsdcDomain(CHAIN_ID, USDC),
    {
      to: RELAY,
      value: 5_000_000n,
      validAfter: 0n,
      validBefore: 2_000_000_000n,
    },
  );
  const payload: SweepRequestPayload = {
    version: 1,
    evmChainId: CHAIN_ID,
    relayAddress: RELAY,
    from: BUYER.address,
    amount: '5000000',
    validAfter: 0,
    validBefore: 2_000_000_000,
    nonce: message.nonce,
    sig3009: signature,
  };
  return { payload, digest: hashSweepEip3009Digest(payload, USDC) };
}

function withSValue(sig65: string, newS: bigint): string {
  const rPart = sig65.slice(0, 66); // 0x + 64 hex
  const sPart = newS.toString(16).padStart(64, '0');
  const vPart = sig65.slice(130, 132);
  return `${rPart}${sPart}${vPart}`;
}

describe('EIP-1271 sweep adapters', () => {
  it('looks up allowlisted adapters case-insensitively and ignores unknown addresses', () => {
    expect(EIP1271_SWEEP_ADAPTERS).toHaveLength(2);
    expect(getEip1271SweepAdapter(BIZ_DELEGATE)?.id).toBe('Biz.v1.0.0');
    expect(getEip1271SweepAdapter(BIZ_DELEGATE.toUpperCase().replace('0X', '0x'))?.id).toBe('Biz.v1.0.0');
    expect(getEip1271SweepAdapter(SMA_DELEGATE)?.id).toBe('SemiModularAccount7702');
    expect(getEip1271SweepAdapter(getAddress(SMA_DELEGATE))?.id).toBe('SemiModularAccount7702');
    expect(getEip1271SweepAdapter('0x' + '99'.repeat(20))).toBeUndefined();
    expect(getEip1271SweepAdapter('not-an-address')).toBeUndefined();
  });

  it('pins the four on-chain EIP-712 domain and struct typehashes for Biz.v1.0.0 and SemiModularAccount7702', async () => {
    const { digest } = await makeBasePayload();
    const coder = AbiCoder.defaultAbiCoder();

    const BIZ_DOMAIN_TYPEHASH = '0xd87cd6ef79d4e2b95e15ce8abf732db51ec771f1ca2edccf22a46c729ac56472';
    const BIZ_STRUCT_TYPEHASH = '0x31322a37c2a66b24e1088197e5b24fcc050625c13d4b84c3eaa6a8be5270321d';
    const SMA_DOMAIN_TYPEHASH = '0x47e79534a245952e8b16893a336b85a3d9ea9fa8c573f3d803afb92a79469218';
    const SMA_STRUCT_TYPEHASH = '0x294a8735843d4afb4f017c76faf3b7731def145ed0025fc9b1d5ce30adf113ff';

    expect(keccak256(toUtf8Bytes('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)')))
      .toBe(BIZ_DOMAIN_TYPEHASH);
    expect(keccak256(toUtf8Bytes('Biz(bytes32 msgHash)'))).toBe(BIZ_STRUCT_TYPEHASH);
    expect(keccak256(toUtf8Bytes('EIP712Domain(uint256 chainId,address verifyingContract)'))).toBe(SMA_DOMAIN_TYPEHASH);
    expect(keccak256(toUtf8Bytes('ReplaySafeHash(bytes32 hash)'))).toBe(SMA_STRUCT_TYPEHASH);

    // Cross-check manual Solidity-equivalent EIP-712 digests match the adapter signatures byte-for-byte.
    const bizDomainSep = keccak256(coder.encode(
      ['bytes32', 'bytes32', 'bytes32', 'uint256', 'address', 'bytes32'],
      [BIZ_DOMAIN_TYPEHASH, keccak256(toUtf8Bytes('Biz')), keccak256(toUtf8Bytes('v1.0.0')), BigInt(CHAIN_ID), BUYER.address, zeroPadValue(BIZ_DELEGATE, 32)],
    ));
    const bizStructHash = keccak256(coder.encode(['bytes32', 'bytes32'], [BIZ_STRUCT_TYPEHASH, digest]));
    const bizDigest = keccak256(concat(['0x1901', bizDomainSep, bizStructHash]));
    expect(getEip1271SweepAdapter(BIZ_DELEGATE)!.sign(BUYER, digest, CHAIN_ID, BUYER.address))
      .toBe(BUYER.signingKey.sign(bizDigest).serialized);

    const smaDomainSep = keccak256(coder.encode(
      ['bytes32', 'uint256', 'address'],
      [SMA_DOMAIN_TYPEHASH, BigInt(CHAIN_ID), BUYER.address],
    ));
    const smaStructHash = keccak256(coder.encode(['bytes32', 'bytes32'], [SMA_STRUCT_TYPEHASH, digest]));
    const smaDigest = keccak256(concat(['0x1901', smaDomainSep, smaStructHash]));
    expect(getEip1271SweepAdapter(SMA_DELEGATE)!.sign(BUYER, digest, CHAIN_ID, BUYER.address))
      .toBe(`0x0000000000ff00${BUYER.signingKey.sign(smaDigest).serialized.slice(2)}`);
  });

  describe('Biz.v1.0.0 adapter (65 bytes)', () => {
    it('signs and verifies a 65-byte Biz EIP-712 wrapped signature', async () => {
      const { payload, digest } = await makeBasePayload();
      const adapter = getEip1271SweepAdapter(BIZ_DELEGATE)!;

      const wrappedSig = adapter.sign(BUYER, digest, CHAIN_ID, BUYER.address);
      expect(wrappedSig.length).toBe(132);
      expect(adapter.verify(digest, wrappedSig, CHAIN_ID, BUYER.address)).toBe(true);
      expect(verifyEip1271WrappedSweepSignature(digest, wrappedSig, CHAIN_ID, BUYER.address)).toBe(true);

      const expectedWrappedDigest = TypedDataEncoder.hash(
        {
          name: 'Biz',
          version: 'v1.0.0',
          chainId: BigInt(CHAIN_ID),
          verifyingContract: getAddress(BUYER.address),
          salt: zeroPadValue(BIZ_DELEGATE, 32),
        },
        { Biz: [{ name: 'msgHash', type: 'bytes32' }] },
        { msgHash: digest },
      );
      expect(wrappedSig).toBe(BUYER.signingKey.sign(expectedWrappedDigest).serialized);

      const wrappedPayload: SweepRequestPayload = { ...payload, sig3009: wrappedSig };
      expect(verifyAnySweepSignature(wrappedPayload, USDC)).toBe('eip1271');
    });

    it('rejects wrong signer, wrong chainId, wrong length, invalid v, and borderline high-s', async () => {
      const { payload, digest } = await makeBasePayload();
      const adapter = getEip1271SweepAdapter(BIZ_DELEGATE)!;
      const valid = adapter.sign(BUYER, digest, CHAIN_ID, BUYER.address);

      expect(adapter.verify(digest, valid, CHAIN_ID, OTHER.address)).toBe(false);
      expect(adapter.verify(digest, valid, 1, BUYER.address)).toBe(false);
      expect(adapter.verify('0x' + 'ff'.repeat(32), valid, CHAIN_ID, BUYER.address)).toBe(false);
      expect(adapter.verify(digest, valid.slice(0, 130), CHAIN_ID, BUYER.address)).toBe(false);
      expect(adapter.verify(digest, `${valid}00`, CHAIN_ID, BUYER.address)).toBe(false);
      // Non-27/28 v byte rejected
      expect(adapter.verify(digest, `${valid.slice(0, 130)}00`, CHAIN_ID, BUYER.address)).toBe(false);
      expect(adapter.verify(digest, `${valid.slice(0, 130)}01`, CHAIN_ID, BUYER.address)).toBe(false);
      // Borderline high-s (N/2 + 1 < 2^255) and malleable s (N - s) rejected
      const malleableS = SECP256K1_N - BigInt(`0x${valid.slice(66, 130)}`);
      const flippedV = valid.slice(130, 132).toLowerCase() === '1b' ? '1c' : '1b';
      const malleableSig = `${valid.slice(0, 66)}${malleableS.toString(16).padStart(64, '0')}${flippedV}`;
      expect(adapter.verify(digest, malleableSig, CHAIN_ID, BUYER.address)).toBe(false);
      expect(adapter.verify(digest, withSValue(valid, SECP256K1_HALF_N + 1n), CHAIN_ID, BUYER.address)).toBe(false);
      expect(adapter.verify(digest, withSValue(valid, 0n), CHAIN_ID, BUYER.address)).toBe(false);
      // Raw EIP-3009 signature is not a valid Biz wrapped signature
      expect(adapter.verify(digest, payload.sig3009, CHAIN_ID, BUYER.address)).toBe(false);
    });
  });

  describe('SemiModularAccount7702 adapter (72 bytes)', () => {
    it('signs and verifies canonical 72-byte ReplaySafeHash signatures', async () => {
      const { payload, digest } = await makeBasePayload();
      const adapter = getEip1271SweepAdapter(SMA_DELEGATE)!;

      const wrappedSig = adapter.sign(BUYER, digest, CHAIN_ID, BUYER.address);
      expect(wrappedSig.length).toBe(146);
      expect(wrappedSig.slice(0, 16)).toBe('0x0000000000ff00');
      expect(adapter.verify(digest, wrappedSig, CHAIN_ID, BUYER.address)).toBe(true);
      expect(verifyEip1271WrappedSweepSignature(digest, wrappedSig, CHAIN_ID, BUYER.address)).toBe(true);

      const expectedWrappedDigest = TypedDataEncoder.hash(
        {
          chainId: BigInt(CHAIN_ID),
          verifyingContract: getAddress(BUYER.address),
        },
        { ReplaySafeHash: [{ name: 'hash', type: 'bytes32' }] },
        { hash: digest },
      );
      expect(`0x${wrappedSig.slice(16)}`).toBe(BUYER.signingKey.sign(expectedWrappedDigest).serialized);

      const wrappedPayload: SweepRequestPayload = { ...payload, sig3009: wrappedSig };
      expect(verifyAnySweepSignature(wrappedPayload, USDC)).toBe('eip1271');
    });

    it('rejects non-canonical prefixes, wrong length, wrong signer/chainId, invalid v, and high-s', async () => {
      const { digest } = await makeBasePayload();
      const adapter = getEip1271SweepAdapter(SMA_DELEGATE)!;
      const valid = adapter.sign(BUYER, digest, CHAIN_ID, BUYER.address);
      const trailing = `0x${valid.slice(16)}`;

      expect(adapter.verify(digest, `0x0100000000ff00${valid.slice(16)}`, CHAIN_ID, BUYER.address)).toBe(false);
      expect(adapter.verify(digest, `0x0200000000ff00${valid.slice(16)}`, CHAIN_ID, BUYER.address)).toBe(false);
      expect(adapter.verify(digest, `0x0000000000fe00${valid.slice(16)}`, CHAIN_ID, BUYER.address)).toBe(false);
      expect(adapter.verify(digest, `0x0000000000ff01${valid.slice(16)}`, CHAIN_ID, BUYER.address)).toBe(false);
      expect(adapter.verify(digest, trailing, CHAIN_ID, BUYER.address)).toBe(false);
      expect(adapter.verify(digest, `${valid}00`, CHAIN_ID, BUYER.address)).toBe(false);
      expect(adapter.verify(digest, valid, CHAIN_ID, OTHER.address)).toBe(false);
      expect(adapter.verify(digest, valid, 1, BUYER.address)).toBe(false);
      expect(adapter.verify(digest, `0x0000000000ff00${trailing.slice(2, 130)}00`, CHAIN_ID, BUYER.address)).toBe(false);
      expect(adapter.verify(
        digest,
        `0x0000000000ff00${withSValue(trailing, SECP256K1_HALF_N + 1n).slice(2)}`,
        CHAIN_ID,
        BUYER.address,
      )).toBe(false);
    });
  });

  describe('verifyAnySweepSignature', () => {
    it('classifies raw 65B signatures as raw and rejects tampered payloads', async () => {
      const { payload } = await makeBasePayload();
      expect(verifyAnySweepSignature(payload, USDC)).toBe('raw');

      expect(verifyAnySweepSignature({ ...payload, amount: '6000000' }, USDC)).toBeNull();
      expect(verifyAnySweepSignature({ ...payload, from: OTHER.address }, USDC)).toBeNull();
      expect(verifyAnySweepSignature({ ...payload, sig3009: '0x' + 'ab'.repeat(65) }, USDC)).toBeNull();
    });
  });
});
