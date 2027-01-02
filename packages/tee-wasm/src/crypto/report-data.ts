/**
 * `antseed-rd-v2`: the exact 64-byte `report_data` layout (SPEC section 3.4),
 * and the other preimages that prover and verifier must build identically:
 * `seller-bound` (3.5) and the execution receipt (7.2).
 */
import {
  QUOTE_PURPOSE,
  type AttestationBundleV1,
  type EnclaveSignAlgName,
  type Hex32,
  type PeerIdHex,
  type QuotePurpose,
  type TeeExecutionReceiptV1,
} from '../types.js';
import { canonicalJcs, concatBytes, hexToBytes, sha256Hex, sha512, u32be, u8, utf8Bytes } from './canonical.js';
import { enclaveSignAlgId, enclaveSignPubKeyLength } from './keys.js';

export interface ReportDataIngredients {
  peerId: PeerIdHex;
  enclaveEncPubKey: Hex32;
  enclaveSignAlg?: EnclaveSignAlgName;
  enclaveSignPubKey?: string;
  runtimeConfigHash?: Hex32;
  chainAnchorHash?: Hex32;
  tlsTrustBundleHash?: Hex32;
}

type OptionalField = Exclude<keyof ReportDataIngredients, 'peerId' | 'enclaveEncPubKey'>;
type Presence = 'required' | 'optional' | 'forbidden';

const FIELD_RULES: Readonly<Record<QuotePurpose, Readonly<Record<OptionalField, Presence>>>> = {
  [QUOTE_PURPOSE.INTERACTIVE]: {
    enclaveSignAlg: 'required',
    enclaveSignPubKey: 'required',
    runtimeConfigHash: 'required',
    chainAnchorHash: 'optional',
    tlsTrustBundleHash: 'forbidden',
  },
  [QUOTE_PURPOSE.DISCOVERY]: {
    enclaveSignAlg: 'required',
    enclaveSignPubKey: 'required',
    runtimeConfigHash: 'required',
    chainAnchorHash: 'required',
    tlsTrustBundleHash: 'forbidden',
  },
  [QUOTE_PURPOSE.PROVISION]: {
    enclaveSignAlg: 'forbidden',
    enclaveSignPubKey: 'forbidden',
    runtimeConfigHash: 'forbidden',
    chainAnchorHash: 'forbidden',
    tlsTrustBundleHash: 'required',
  },
};

function tlv(tag: number, value: Uint8Array): Buffer {
  return concatBytes(u8(tag), u32be(value.length), value);
}

export function buildAntseedRdV2(
  purpose: QuotePurpose,
  nonce32: Uint8Array,
  ingredients: ReportDataIngredients,
): Buffer {
  const rules = Object.hasOwn(FIELD_RULES, purpose) ? FIELD_RULES[purpose] : undefined;
  if (!rules) throw new TypeError(`antseed-rd-v2: unknown quote purpose ${String(purpose)}`);
  if (nonce32.length !== 32) throw new RangeError('antseed-rd-v2: nonce must be 32 bytes');

  for (const [field, presence] of Object.entries(rules) as Array<[OptionalField, Presence]>) {
    const present = ingredients[field] !== undefined;
    if (present && presence === 'forbidden') {
      throw new TypeError(`antseed-rd-v2: ${field} is forbidden for purpose ${purpose}`);
    }
    if (!present && presence === 'required') {
      throw new TypeError(`antseed-rd-v2: ${field} is required for purpose ${purpose}`);
    }
  }

  const parts: Uint8Array[] = [
    utf8Bytes('antseed-rd-v2'),
    u8(purpose),
    u32be(32),
    nonce32,
    tlv(0x01, hexToBytes(ingredients.peerId, 20)),
    tlv(0x02, hexToBytes(ingredients.enclaveEncPubKey, 32)),
  ];
  const { enclaveSignAlg, enclaveSignPubKey, runtimeConfigHash, chainAnchorHash, tlsTrustBundleHash } = ingredients;
  if (enclaveSignAlg !== undefined && enclaveSignPubKey !== undefined) {
    const algId = enclaveSignAlgId(enclaveSignAlg);
    const pubKey = hexToBytes(enclaveSignPubKey, enclaveSignPubKeyLength(algId));
    parts.push(tlv(0x03, concatBytes(u8(algId), pubKey)));
  }
  if (runtimeConfigHash !== undefined) parts.push(tlv(0x04, hexToBytes(runtimeConfigHash, 32)));
  if (chainAnchorHash !== undefined) parts.push(tlv(0x05, hexToBytes(chainAnchorHash, 32)));
  if (tlsTrustBundleHash !== undefined) parts.push(tlv(0x06, hexToBytes(tlsTrustBundleHash, 32)));
  return sha512(concatBytes(...parts));
}

/** `SHA-256(utf8(canonicalJcs({ quoteB64, configDoc, policyManifest })))` */
export function computeBundleDigest(
  { quoteB64, configDoc, policyManifest }: Pick<AttestationBundleV1, 'quoteB64' | 'configDoc' | 'policyManifest'>,
): Hex32 {
  return sha256Hex(utf8Bytes(canonicalJcs({ quoteB64, configDoc, policyManifest })));
}

/** Signed by the seller's `peerId` key; the signature primitive applies keccak256. */
export function sellerBoundSigningBytes(challengeNonce32: Uint8Array, bundleDigest: Hex32, peerId: PeerIdHex): Buffer {
  if (challengeNonce32.length !== 32) throw new RangeError('seller-bound: nonce must be 32 bytes');
  return concatBytes(
    utf8Bytes('antseed-seller-bound-v1'),
    challengeNonce32,
    hexToBytes(bundleDigest, 32),
    hexToBytes(peerId, 20),
  );
}

export function receiptSigningBytes(receipt: Omit<TeeExecutionReceiptV1, 'enclaveSignature'>): Buffer {
  const { enclaveSignature: _signature, ...unsigned } = receipt as TeeExecutionReceiptV1;
  return utf8Bytes(`antseed-tee-receipt-v1\0${canonicalJcs(unsigned)}`);
}

/** Identifies the signed content, so a re-signed identical receipt is not an equivocation. */
export function computeReceiptDigest(receipt: Omit<TeeExecutionReceiptV1, 'enclaveSignature'>): Hex32 {
  return sha256Hex(receiptSigningBytes(receipt));
}
