import { Contract, TypedDataEncoder, getAddress, isError, isHexString, recoverAddress, type ContractRunner } from 'ethers'
import { MAX_TRANSFER_SIGNATURE_BYTES } from '@antseed/node'
import { errorMessage } from './errors.js'

/**
 * x402 v2 over HTTP, `exact` scheme with EIP-3009 USDC transfers: the
 * gateway names a payee and amount in `PAYMENT-REQUIRED`, the client signs a
 * `transferWithAuthorization` and sends it as `PAYMENT-SIGNATURE`, and a
 * facilitator settles it on-chain. See https://github.com/coinbase/x402.
 * Requests sold on Canton (`x402-requests.ts`) share the headers and the facilitator client.
 */
export const X402_VERSION = 2
export const PAYMENT_REQUIRED_HEADER = 'payment-required'
export const PAYMENT_SIGNATURE_HEADER = 'payment-signature'
export const PAYMENT_RESPONSE_HEADER = 'payment-response'

/** The 402's `maxTimeoutSeconds`: how long a payment may stay valid, which x402 clients sign for. */
export const DEFAULT_MAX_TIMEOUT_SECONDS = 300
/** The least validity a payment must have left for a facilitator to land it. */
export const MIN_REMAINING_VALIDITY_SECS = 6
/** Failures of a settlement that leave open whether the payment settled. */
const UNKNOWN_OUTCOMES = new Set(['settlement_pending', 'unexpected_settle_error', 'unexpected_canton_ledger_error'])

export interface X402Asset {
  /** CAIP-2 network id, e.g. `eip155:8453` for Base. */
  network: string
  chainId: number
  /** USDC contract address. */
  address: string
  /** EIP-712 domain of the token, as `transferWithAuthorization` checks it. */
  name: string
  version: string
}

type Eip3009Extra = { assetTransferMethod: 'eip3009'; name: string; version: string }

export interface PaymentRequirements<Extra = Record<string, unknown>> {
  scheme: 'exact'
  network: string
  amount: string
  asset: string
  payTo: string
  maxTimeoutSeconds: number
  extra: Extra
}

export interface PaymentRequired {
  x402Version: number
  error?: string
  resource: { url: string; description: string; mimeType: string }
  accepts: PaymentRequirements[]
}

export interface Eip3009Authorization {
  from: string
  to: string
  value: string
  validAfter: string
  validBefore: string
  nonce: string
}

export interface PaymentPayload<T = { signature: string; authorization: Eip3009Authorization }> {
  x402Version: number
  resource?: PaymentRequired['resource']
  accepted: PaymentRequirements
  payload: T
}

export interface SettlementResponse {
  success: boolean
  transaction: string
  network: string
  payer: string
  errorReason?: string
}

/**
 * Whether decoded JSON has the shape of an x402 `exact` payment: every field the gateway reads, of
 * the type it reads it as. The values themselves are checked by {@link checkPaymentPayload}.
 */
export function isPaymentPayload(value: unknown): value is PaymentPayload {
  if (!isObject(value) || typeof value.x402Version !== 'number' || !isObject(value.accepted) || !isObject(value.payload)) return false
  const { accepted, payload } = value
  if (!['scheme', 'network', 'asset', 'payTo'].every((field) => typeof accepted[field] === 'string')) return false
  const authorization = payload.authorization
  return typeof payload.signature === 'string'
    && isObject(authorization)
    && ['from', 'to', 'value', 'nonce'].every((field) => typeof authorization[field] === 'string')
    && ['validAfter', 'validBefore'].every((field) => typeof authorization[field] === 'string' || typeof authorization[field] === 'number')
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function encodeHeaderJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64')
}

export function decodeHeaderJson<T>(value: string): T | null {
  try {
    return JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as T
  } catch {
    return null
  }
}

export function buildPaymentRequirements(asset: X402Asset, payTo: string, amountUsdc: number): PaymentRequirements<Eip3009Extra> {
  return {
    scheme: 'exact',
    network: asset.network,
    amount: String(amountUsdc),
    asset: asset.address,
    payTo: getAddress(payTo),
    maxTimeoutSeconds: DEFAULT_MAX_TIMEOUT_SECONDS,
    extra: { assetTransferMethod: 'eip3009', name: asset.name, version: asset.version },
  }
}

const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
}

/**
 * Asks the contract at `account` whether it approves `signature` over
 * `digest` (ERC-1271). Throws when the chain cannot be read.
 */
export type ContractSignatureCheck = (account: string, digest: string, signature: string) => Promise<boolean>

const ERC1271_MAGIC_VALUE = '0x1626ba7e'
const ERC1271_ABI = ['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']

/** ERC-1271 through `runner`. A revert, or an address without code, is a refusal. */
export function erc1271SignatureCheck(runner: ContractRunner): ContractSignatureCheck {
  return async (account, digest, signature) => {
    try {
      const result = await new Contract(account, ERC1271_ABI, runner).getFunction('isValidSignature')(digest, signature) as string
      return result.toLowerCase() === ERC1271_MAGIC_VALUE
    } catch (error) {
      if (isError(error, 'CALL_EXCEPTION') || isError(error, 'BAD_DATA')) return false
      throw error
    }
  }
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/**
 * Checks the gateway can make before settling: the payment pays exactly what
 * was asked, to the key's wallet, has opened, and is signed by the payer it
 * names. How much validity it has left is {@link checkRemainingValidity}'s, so
 * a payment already handed on can be recognized after it expired. Balance and
 * nonce use are left to the settlement. Returns an x402 error reason, or null.
 *
 * The signature is accepted as USDC accepts it: an ECDSA signature by the
 * payer, or, through `checkContractSignature`, one the contract at the payer's
 * address approves (ERC-1271: smart accounts and EIP-7702 wallets). That check
 * throws when the chain cannot be read.
 */
export async function checkPaymentPayload(
  payment: PaymentPayload,
  required: PaymentRequirements,
  asset: X402Asset,
  nowSeconds: number,
  checkContractSignature?: ContractSignatureCheck,
): Promise<string | null> {
  if (!isPaymentPayload(payment)) return 'invalid_payload'
  if (payment.x402Version !== X402_VERSION) return 'invalid_x402_version'
  const { accepted, payload: { authorization, signature } } = payment
  if (accepted.scheme !== 'exact') return 'unsupported_scheme'
  if (accepted.network !== required.network) return 'invalid_network'
  if (!sameAddress(accepted.asset, required.asset) || !sameAddress(accepted.payTo, required.payTo)) {
    return 'invalid_payment_requirements'
  }
  // Bytes USDC can check: ECDSA, or a smart account's, up to the size a relayed transfer carries.
  if (!isHexString(signature, true) || signature.length < 4 || (signature.length - 2) / 2 > MAX_TRANSFER_SIGNATURE_BYTES) {
    return 'invalid_exact_evm_payload_signature'
  }
  if (!sameAddress(authorization.to, required.payTo)) return 'invalid_exact_evm_payload_recipient_mismatch'
  if (authorization.value !== required.amount) return 'invalid_exact_evm_payload_authorization_value_mismatch'
  if (!/^\d+$/.test(String(authorization.validAfter)) || !/^\d+$/.test(String(authorization.validBefore))) {
    return 'invalid_payload'
  }
  if (Number(authorization.validAfter) > nowSeconds) return 'invalid_exact_evm_payload_authorization_valid_after'
  let digest: string
  try {
    digest = TypedDataEncoder.hash(
      { name: asset.name, version: asset.version, chainId: asset.chainId, verifyingContract: asset.address },
      TRANSFER_WITH_AUTHORIZATION_TYPES,
      authorization,
    )
  } catch {
    return 'invalid_exact_evm_payload_signature'
  }
  if (recoversTo(digest, signature, authorization.from)) return null
  if (!checkContractSignature) return 'invalid_exact_evm_payload_signature'
  return await checkContractSignature(authorization.from, digest, signature) ? null : 'invalid_exact_evm_payload_signature'
}

/**
 * Whether a payment not yet settled has enough validity left for the settlement to land it (at least
 * `minSecs`), and no more than the settlement waits for (`maxSecs`). An x402 error reason, or null.
 */
export function checkRemainingValidity(
  authorization: { validBefore: string | number },
  nowSeconds: number,
  { minSecs = MIN_REMAINING_VALIDITY_SECS, maxSecs = Number.POSITIVE_INFINITY }: { minSecs?: number; maxSecs?: number } = {},
): string | null {
  const remainingSecs = Number(authorization.validBefore) - nowSeconds
  return remainingSecs < minSecs || remainingSecs > maxSecs ? 'invalid_exact_evm_payload_authorization_valid_before' : null
}

function recoversTo(digest: string, signature: string, address: string): boolean {
  try {
    return sameAddress(recoverAddress(digest, signature), address)
  } catch {
    return false
  }
}

export interface FacilitatorOptions {
  url: string
  /** Authorization header for a call to `endpointUrl`, for facilitators that need one. */
  authorize?: (endpointUrl: string) => string
  fetchImpl?: typeof fetch
}

type FacilitatorAnswer = { status: number; body: object }

/** Client for the standard facilitator `/verify`, `/settle` and `/supported` endpoints. */
export class X402Facilitator {
  constructor(private readonly _options: FacilitatorOptions) {}

  async verify(payment: PaymentPayload<unknown>, requirements: PaymentRequirements): Promise<{ isValid: boolean; invalidReason?: string }> {
    return (await this._post('verify', payment, requirements)).body as { isValid: boolean; invalidReason?: string }
  }

  /** Like `verify`, but throws when the answer leaves open whether the payment is valid. */
  async verifyOrThrow(payment: PaymentPayload<unknown>, requirements: PaymentRequirements): Promise<{ isValid: boolean; invalidReason?: string; payer?: string }> {
    const { status, body } = await this._post('verify', payment, requirements)
    const answer = body as { isValid: boolean; invalidReason?: string; payer?: string }
    if (typeof answer.isValid === 'boolean' && status !== 429 && status < 500) return answer
    // A payment that the facilitator cannot read is no better the next time.
    if (status === 400) return { isValid: false, invalidReason: 'invalid_payload' }
    throw new Error(`Facilitator /verify answered ${status}: no outcome`)
  }

  async settle(payment: PaymentPayload<unknown>, requirements: PaymentRequirements): Promise<SettlementResponse> {
    return (await this._post('settle', payment, requirements)).body as SettlementResponse
  }

  /** Like `settle`, but throws when the answer leaves open whether the payment settled. */
  async settleOrThrow(payment: PaymentPayload<unknown>, requirements: PaymentRequirements): Promise<SettlementResponse> {
    const { status, body } = await this._post('settle', payment, requirements)
    const answer = body as SettlementResponse
    const { success, transaction, errorReason } = answer
    const settled = success === true && transaction
    const refused = success === false && errorReason && !UNKNOWN_OUTCOMES.has(errorReason)
    if (status === 429 || status >= 500 || !(settled || refused)) throw new Error(`Facilitator /settle answered ${status}: ${errorReason || 'no outcome'}`)
    return answer
  }

  /** What the facilitator adds to `exact` payment requirements on `network`. */
  async supportedExtra(network: string): Promise<Record<string, unknown>> {
    const { status, body } = await this._get('supported')
    const { kinds } = body as { kinds?: Array<{ scheme: string; network: string; extra?: Record<string, unknown> }> }
    const kind = kinds?.find((entry) => entry.scheme === 'exact' && entry.network === network)
    if (status !== 200 || !kind) throw new Error(`Facilitator /supported answered ${status}: no exact payments on ${network}`)
    return kind.extra ?? {}
  }

  private _get(path: 'supported'): Promise<FacilitatorAnswer> {
    return this._request(path, { method: 'GET' })
  }

  private _post(path: 'verify' | 'settle', payment: PaymentPayload<unknown>, requirements: PaymentRequirements): Promise<FacilitatorAnswer> {
    return this._request(path, { method: 'POST', body: JSON.stringify({ x402Version: X402_VERSION, paymentPayload: payment, paymentRequirements: requirements }) })
  }

  private async _request(path: string, init: { method: string; body?: string }): Promise<FacilitatorAnswer> {
    const fetchImpl = this._options.fetchImpl ?? fetch
    const endpointUrl = `${this._options.url.replace(/\/+$/, '')}/${path}`
    const response = await fetchImpl(endpointUrl, {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...(this._options.authorize ? { authorization: this._options.authorize(endpointUrl) } : {}),
      },
      signal: AbortSignal.timeout(path === 'settle' ? 90_000 : 15_000),
    }).catch((error: unknown) => { throw new Error(`Facilitator /${path} gave no answer: ${errorMessage(error)}`) })
    const body = await response.json().catch(() => null)
    if (!body || typeof body !== 'object') throw new Error(`Facilitator /${path} answered ${response.status} without a JSON body`)
    return { status: response.status, body }
  }
}
