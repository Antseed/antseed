import { getBytes, verifyTypedData, type TypedDataDomain, type TypedDataField } from 'ethers';

/** secp256k1's group order halved: OpenZeppelin's ECDSA, which the Antseed contracts recover with, refuses a larger `s`. */
const SECP256K1_HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * Whether the Antseed contracts would accept `signature` (65 bytes, r ‖ s ‖ v)
 * as it is: OpenZeppelin's ECDSA.recover takes only `v` 27 or 28 and a low
 * `s`. A signature it would revert on can never settle, so it pays for nothing.
 */
export function isContractSignature(signature: string): boolean {
  let bytes: Uint8Array;
  try {
    bytes = getBytes(signature);
  } catch {
    return false;
  }
  if (bytes.length !== 65) return false;
  const v = bytes[64]!;
  const s = BigInt(`0x${Buffer.from(bytes.subarray(32, 64)).toString('hex')}`);
  return (v === 27 || v === 28) && s <= SECP256K1_HALF_ORDER;
}

/**
 * The signer of an EIP-712 `value`, recovered the way the Antseed contracts
 * recover it, or null when they would refuse the signature. ethers'
 * verifyTypedData also takes a `v` of 0 or 1, which the contracts revert on:
 * a seller that took such a signature would count an amount it can never
 * settle. Every check of a buyer signature the seller later sends to a
 * contract goes through here. Throws, as verifyTypedData does, on a
 * signature that recovers no one.
 */
export function recoverContractSigner(
  domain: TypedDataDomain,
  types: Record<string, TypedDataField[]>,
  value: Record<string, unknown>,
  signature: string,
): string | null {
  if (!isContractSignature(signature)) return null;
  return verifyTypedData(domain, types, value, signature);
}
