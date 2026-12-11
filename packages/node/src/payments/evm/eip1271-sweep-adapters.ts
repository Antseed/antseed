import {
  Signature,
  TypedDataEncoder,
  getAddress,
  recoverAddress,
  zeroPadValue,
  type Wallet,
} from 'ethers';
import type { SweepRequestPayload } from '../../types/protocol.js';
import { RECEIVE_WITH_AUTHORIZATION_TYPES, makeUsdcDomain } from './signatures.js';

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const ECDSA_65_RE = /^0x[0-9a-fA-F]{130}$/;
const UINT256_DECIMAL_RE = /^[0-9]{1,78}$/;

// secp256k1 curve order N and canonical low-s bound N/2.
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = SECP256K1_N / 2n;

export type SweepSignatureKind = 'raw' | 'eip1271';

export interface Eip1271SweepAdapter {
  readonly id: string;
  readonly delegateAddress: string;
  sign(
    wallet: Pick<Wallet, 'signingKey'>,
    eip3009Digest: string,
    chainId: number,
    signerAddress: string,
  ): string;
  verify(
    eip3009Digest: string,
    signature: string,
    chainId: number,
    signerAddress: string,
  ): boolean;
}

function assertAdapterInputs(eip3009Digest: string, chainId: number, signerAddress: string): void {
  if (!BYTES32_RE.test(eip3009Digest)) {
    throw new Error('eip3009Digest must be a 32-byte hex string');
  }
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error('chainId must be a positive safe integer');
  }
  if (!ADDRESS_RE.test(signerAddress)) {
    throw new Error('signerAddress must be a 20-byte hex address');
  }
}

function isValidAdapterInputs(eip3009Digest: string, chainId: number, signerAddress: string): boolean {
  return BYTES32_RE.test(eip3009Digest)
    && Number.isSafeInteger(chainId)
    && chainId > 0
    && ADDRESS_RE.test(signerAddress);
}

/**
 * Verify that `sig65` is a canonical 65-byte ECDSA signature (`v` in {27, 28},
 * `0 < r < N`, `0 < s <= N/2`) recovering `expectedSigner` over `digest`.
 */
function verifyCanonicalEcdsa65(digest: string, sig65: string, expectedSigner: string): boolean {
  if (sig65.length !== 132 || !ECDSA_65_RE.test(sig65)) return false;
  const vByte = Number.parseInt(sig65.slice(130, 132), 16);
  if (vByte !== 27 && vByte !== 28) return false;
  const parsed = Signature.from(sig65);
  if (!parsed.isValid()) return false;
  const rVal = BigInt(parsed.r);
  const sVal = BigInt(parsed.s);
  if (rVal <= 0n || rVal >= SECP256K1_N) return false;
  if (sVal <= 0n || sVal > SECP256K1_HALF_N) return false;
  return recoverAddress(digest, sig65).toLowerCase() === expectedSigner.toLowerCase();
}

// ─── Adapter 1: Biz.v1.0.0 (65-byte EIP-712 wrapped digest) ──────────────

const BIZ_V1_DELEGATE = getAddress('0xd2e28229f6f2c235e57de2ebc727025a1d0530fb');
const BIZ_V1_SALT = zeroPadValue(BIZ_V1_DELEGATE, 32);
const BIZ_V1_TYPES = {
  Biz: [{ name: 'msgHash', type: 'bytes32' }],
};

function hashBizV1Digest(eip3009Digest: string, chainId: number, signerAddress: string): string {
  return TypedDataEncoder.hash(
    {
      name: 'Biz',
      version: 'v1.0.0',
      chainId: BigInt(chainId),
      verifyingContract: getAddress(signerAddress),
      salt: BIZ_V1_SALT,
    },
    BIZ_V1_TYPES,
    { msgHash: eip3009Digest },
  );
}

const BIZ_V1_ADAPTER: Eip1271SweepAdapter = {
  id: 'Biz.v1.0.0',
  delegateAddress: BIZ_V1_DELEGATE,
  sign(wallet, eip3009Digest, chainId, signerAddress) {
    assertAdapterInputs(eip3009Digest, chainId, signerAddress);
    const wrappedDigest = hashBizV1Digest(eip3009Digest, chainId, signerAddress);
    return wallet.signingKey.sign(wrappedDigest).serialized;
  },
  verify(eip3009Digest, signature, chainId, signerAddress) {
    try {
      if (!isValidAdapterInputs(eip3009Digest, chainId, signerAddress)) return false;
      if (signature.length !== 132) return false;
      const wrappedDigest = hashBizV1Digest(eip3009Digest, chainId, signerAddress);
      return verifyCanonicalEcdsa65(wrappedDigest, signature, signerAddress);
    } catch {
      return false;
    }
  },
};

// ─── Adapter 2: SemiModularAccount7702 (72-byte ReplaySafeHash) ──────────

const SMA_7702_DELEGATE = getAddress('0x69007702764179f14f51cdce752f4f775d74e139');
/**
 * Canonical 7-byte SemiModularAccount7702 fallback EOA signature header:
 * - bytes [0..4]: `ValidationLocator` (`options = 0x00`, `FALLBACK_VALIDATION_ID = 0x00000000`)
 * - byte  [5]:    `0xff` (`RESERVED_VALIDATION_DATA_INDEX` for zero pre-validation hooks)
 * - byte  [6]:    `0x00` (`SignatureType.EOA`)
 */
const SMA_7702_HEADER = '0x0000000000ff00';
const SMA_7702_TYPES = {
  ReplaySafeHash: [{ name: 'hash', type: 'bytes32' }],
};

function hashSma7702Digest(eip3009Digest: string, chainId: number, signerAddress: string): string {
  return TypedDataEncoder.hash(
    {
      chainId: BigInt(chainId),
      verifyingContract: getAddress(signerAddress),
    },
    SMA_7702_TYPES,
    { hash: eip3009Digest },
  );
}

const SMA_7702_ADAPTER: Eip1271SweepAdapter = {
  id: 'SemiModularAccount7702',
  delegateAddress: SMA_7702_DELEGATE,
  sign(wallet, eip3009Digest, chainId, signerAddress) {
    assertAdapterInputs(eip3009Digest, chainId, signerAddress);
    const wrappedDigest = hashSma7702Digest(eip3009Digest, chainId, signerAddress);
    const rawSig = wallet.signingKey.sign(wrappedDigest).serialized;
    return `${SMA_7702_HEADER}${rawSig.slice(2)}`;
  },
  verify(eip3009Digest, signature, chainId, signerAddress) {
    try {
      if (!isValidAdapterInputs(eip3009Digest, chainId, signerAddress)) return false;
      if (signature.length !== 146) return false;
      if (signature.slice(0, 16).toLowerCase() !== SMA_7702_HEADER) return false;
      const trailingSig = `0x${signature.slice(16)}`;
      const wrappedDigest = hashSma7702Digest(eip3009Digest, chainId, signerAddress);
      return verifyCanonicalEcdsa65(wrappedDigest, trailingSig, signerAddress);
    } catch {
      return false;
    }
  },
};

/**
 * Strict allowlist of live-verified EIP-7702 delegate signature adapters.
 * Never sign arbitrary contract-requested hashes; only explicitly audited,
 * domain-separated signature-verification wrappers belong here.
 */
export const EIP1271_SWEEP_ADAPTERS: readonly Eip1271SweepAdapter[] = [
  BIZ_V1_ADAPTER,
  SMA_7702_ADAPTER,
];

const ADAPTER_BY_DELEGATE = new Map<string, Eip1271SweepAdapter>(
  EIP1271_SWEEP_ADAPTERS.map((adapter) => [adapter.delegateAddress.toLowerCase(), adapter]),
);

/** Look up an allowlisted EIP-1271 sweep adapter by delegate contract address (case-insensitive). */
export function getEip1271SweepAdapter(delegateAddress: string): Eip1271SweepAdapter | undefined {
  if (!ADDRESS_RE.test(delegateAddress)) return undefined;
  return ADAPTER_BY_DELEGATE.get(delegateAddress.toLowerCase());
}

/**
 * Compute the USDC EIP-3009 `ReceiveWithAuthorization` EIP-712 digest for a sweep payload.
 */
export function hashSweepEip3009Digest(payload: SweepRequestPayload, usdcAddress: string): string {
  if (!ADDRESS_RE.test(usdcAddress)) {
    throw new Error('usdcAddress must be a 20-byte hex address');
  }
  if (!Number.isSafeInteger(payload.evmChainId) || payload.evmChainId <= 0) {
    throw new Error('evmChainId must be a positive safe integer');
  }
  if (!ADDRESS_RE.test(payload.from) || !ADDRESS_RE.test(payload.relayAddress)) {
    throw new Error('Sweep payload address fields must be 20-byte hex addresses');
  }
  if (!UINT256_DECIMAL_RE.test(payload.amount)) {
    throw new Error('Sweep payload amount must be a uint256 decimal string');
  }
  if (!BYTES32_RE.test(payload.nonce)) {
    throw new Error('Sweep payload nonce must be a 32-byte hex string');
  }
  if (!Number.isSafeInteger(payload.validAfter) || payload.validAfter < 0
    || !Number.isSafeInteger(payload.validBefore) || payload.validBefore <= 0) {
    throw new Error('Sweep payload validity window must be valid integer unix seconds');
  }
  return TypedDataEncoder.hash(
    makeUsdcDomain(payload.evmChainId, usdcAddress),
    RECEIVE_WITH_AUTHORIZATION_TYPES,
    {
      from: payload.from,
      to: payload.relayAddress,
      value: BigInt(payload.amount),
      validAfter: BigInt(payload.validAfter),
      validBefore: BigInt(payload.validBefore),
      nonce: payload.nonce,
    },
  );
}

/**
 * Off-chain (0-RPC) verification of an EIP-1271 wrapped sweep signature against
 * every allowlisted delegate adapter.
 */
export function verifyEip1271WrappedSweepSignature(
  eip3009Digest: string,
  signature: string,
  chainId: number,
  signerAddress: string,
): boolean {
  if (!isValidAdapterInputs(eip3009Digest, chainId, signerAddress)) return false;
  for (const adapter of EIP1271_SWEEP_ADAPTERS) {
    if (adapter.verify(eip3009Digest, signature, chainId, signerAddress)) {
      return true;
    }
  }
  return false;
}

/**
 * Off-chain (0-RPC) verification of a SweepRequest's `sig3009`: checks raw 65-byte
 * EIP-3009 ECDSA first, then allowlisted EIP-1271 wrapped formats.
 * Returns `'raw'`, `'eip1271'`, or `null` if invalid.
 */
export function verifyAnySweepSignature(
  payload: SweepRequestPayload,
  usdcAddress: string,
): SweepSignatureKind | null {
  try {
    const eip3009Digest = hashSweepEip3009Digest(payload, usdcAddress);
    if (ECDSA_65_RE.test(payload.sig3009) && verifyCanonicalEcdsa65(eip3009Digest, payload.sig3009, payload.from)) {
      return 'raw';
    }
    if (verifyEip1271WrappedSweepSignature(eip3009Digest, payload.sig3009, payload.evmChainId, payload.from)) {
      return 'eip1271';
    }
    return null;
  } catch {
    return null;
  }
}
