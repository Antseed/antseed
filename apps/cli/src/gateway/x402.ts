import { Contract, TypedDataEncoder, getAddress, isError, isHexString, recoverAddress, type ContractRunner } from 'ethers'
import { errorMessage } from './errors.js'

/**
 * x402 v2 over HTTP, `exact` scheme with EIP-3009 USDC transfers: the
 * gateway names a payee and amount in `PAYMENT-REQUIRED`, the client signs a
 * `transferWithAuthorization` and sends it as `PAYMENT-SIGNATURE`, and a
 * facilitator settles it on-chain. See https://github.com/coinbase/x402.
 */
export const X402_VERSION = 2
export const PAYMENT_REQUIRED_HEADER = 'payment-required'
export const PAYMENT_SIGNATURE_HEADER = 'payment-signature'
export const PAYMENT_RESPONSE_HEADER = 'payment-response'

const DEFAULT_MAX_TIMEOUT_SECONDS = 300
/** Failures of a settlement that leave open whether the payment settled. */
const UNKNOWN_OUTCOMES = new Set(['settlement_pending', 'unexpected_settle_error'])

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
 * Checks the gateway can make before asking a facilitator: the payment pays
 * exactly what was asked, to the key's wallet, inside its validity window,
 * and is signed by the payer it names. Balance and nonce use are left to the
 * facilitator's on-chain simulation. Returns an x402 error reason, or null.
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
  if (payment.x402Version !== X402_VERSION) return 'invalid_x402_version'
  const accepted = payment.accepted
  if (!accepted || accepted.scheme !== 'exact') return 'unsupported_scheme'
  if (accepted.network !== required.network) return 'invalid_network'
  if (!sameAddress(accepted.asset, required.asset) || !sameAddress(accepted.payTo, required.payTo)) {
    return 'invalid_payment_requirements'
  }
  const authorization = payment.payload?.authorization
  const signature = payment.payload?.signature
  if (!authorization || typeof signature !== 'string') return 'invalid_payload'
  if (!sameAddress(authorization.to, required.payTo)) return 'invalid_exact_evm_payload_recipient_mismatch'
  if (authorization.value !== required.amount) return 'invalid_exact_evm_payload_authorization_value_mismatch'
  if (!/^\d+$/.test(String(authorization.validAfter)) || !/^\d+$/.test(String(authorization.validBefore))) {
    return 'invalid_payload'
  }
  if (Number(authorization.validAfter) > nowSeconds) return 'invalid_exact_evm_payload_authorization_valid_after'
  // Leave the facilitator enough time to land the transaction.
  if (Number(authorization.validBefore) < nowSeconds + 6) return 'invalid_exact_evm_payload_authorization_valid_before'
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
  if (!checkContractSignature || !isHexString(signature, true)) return 'invalid_exact_evm_payload_signature'
  return await checkContractSignature(authorization.from, digest, signature) ? null : 'invalid_exact_evm_payload_signature'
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

type FacilitatorCall = [path: 'supported'] | [path: 'verify' | 'settle', payment: PaymentPayload<unknown>, requirements: PaymentRequirements]

/** Client for the standard facilitator `/verify`, `/settle` and `/supported` endpoints. */
export class X402Facilitator {
  constructor(private readonly _options: FacilitatorOptions) {}

  async verify(payment: PaymentPayload<unknown>, requirements: PaymentRequirements): Promise<{ isValid: boolean; invalidReason?: string }> {
    return (await this._call('verify', payment, requirements)).body as { isValid: boolean; invalidReason?: string }
  }

  /** Like `verify`, but throws when the answer leaves open whether the payment is valid. */
  async verifyOrThrow(payment: PaymentPayload<unknown>, requirements: PaymentRequirements): Promise<{ isValid: boolean; invalidReason?: string; payer?: string }> {
    const { status, body } = await this._call('verify', payment, requirements)
    const answer = body as { isValid: boolean; invalidReason?: string; payer?: string }
    if (typeof answer.isValid === 'boolean') return answer
    // A payment that the facilitator cannot read is no better the next time.
    if (status === 400) return { isValid: false, invalidReason: 'invalid_payload' }
    throw new Error(`Facilitator /verify answered ${status}: no outcome`)
  }

  async settle(payment: PaymentPayload<unknown>, requirements: PaymentRequirements): Promise<SettlementResponse> {
    return (await this._call('settle', payment, requirements)).body as SettlementResponse
  }

  /** Like `settle`, but throws when the answer leaves open whether the payment settled. */
  async settleOrThrow(payment: PaymentPayload<unknown>, requirements: PaymentRequirements): Promise<SettlementResponse> {
    const { status, body } = await this._call('settle', payment, requirements)
    const answer = body as SettlementResponse
    const { success, transaction, errorReason } = answer
    const settled = success === true && transaction
    const refused = success === false && errorReason && !UNKNOWN_OUTCOMES.has(errorReason)
    if (status === 429 || status >= 500 || !(settled || refused)) throw new Error(`Facilitator /settle answered ${status}: ${errorReason || 'no outcome'}`)
    return answer
  }

  /** What the facilitator adds to `exact` payment requirements on `network`. */
  async supportedExtra(network: string): Promise<Record<string, unknown>> {
    const { status, body } = await this._call('supported')
    const { kinds } = body as { kinds?: Array<{ scheme: string; network: string; extra?: Record<string, unknown> }> }
    const kind = kinds?.find((entry) => entry.scheme === 'exact' && entry.network === network)
    if (status !== 200 || !kind) throw new Error(`Facilitator /supported answered ${status}: no exact payments on ${network}`)
    return kind.extra ?? {}
  }

  private async _call(...[path, payment, requirements]: FacilitatorCall): Promise<{ status: number; body: object }> {
    const fetchImpl = this._options.fetchImpl ?? fetch
    const endpointUrl = `${this._options.url.replace(/\/+$/, '')}/${path}`
    const response = await fetchImpl(endpointUrl, {
      method: payment ? 'POST' : 'GET',
      headers: {
        'content-type': 'application/json',
        ...(this._options.authorize ? { authorization: this._options.authorize(endpointUrl) } : {}),
      },
      body: payment && JSON.stringify({ x402Version: X402_VERSION, paymentPayload: payment, paymentRequirements: requirements }),
      signal: AbortSignal.timeout(path === 'settle' ? 90_000 : 15_000),
    }).catch((error: unknown) => { throw new Error(`Facilitator /${path} gave no answer: ${errorMessage(error)}`) })
    const body = await response.json().catch(() => null)
    if (!body || typeof body !== 'object') throw new Error(`Facilitator /${path} answered ${response.status} without a JSON body`)
    return { status: response.status, body }
  }
}
