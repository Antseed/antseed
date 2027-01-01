import { AsyncLocalStorage } from 'node:async_hooks'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { keccak256 } from 'ethers'
import {
  ANTSEED_FAULT_ATTRIBUTION_HEADER,
  RECEIPT_STORE_FAILED,
  VerificationStorage,
  describeReceiptStoreFailure,
  isReceiptStoreBusy,
  encodeResponseAuthSigningPayload,
  type StoredResponseAuth,
} from '@antseed/node'
import { BUYER_ERROR_HEADER } from '../proxy/telemetry.js'
import { sameModelService } from './service-discovery.js'
import { normalized, sleep } from './utils.js'

export const DEFAULT_RESPONSE_AUTH_WAIT_TIMEOUT_MS = 35_000
export const RESPONSE_AUTH_POLL_INTERVAL_MS = 100

export interface ResponseAuthLookup {
  getResponseAuth(requestId: string): StoredResponseAuth | null
}

export interface ResponseAuthEvidenceStatus {
  requestId: string | null
  status: 'verified' | 'missing' | 'invalid'
  responseAuth: StoredResponseAuth | null
  signedPreimages: SignedResponseAuthPreimages | null
  failureReason: string | null
}

export interface SignedResponseAuthPreimages {
  encoding: 'antseed-http-codec-v1'
  signatureEncoding: 'antseed-response-auth-signing-v1'
  requestBase64: string
  responseBase64: string
  responseAuthSigningBase64: string
  requestHash: string
  responseHash: string
}

export interface ResponseAuthReader {
  waitForVerified(input: {
    requestId: string
    sellerPeerId: string
    advertisedService: string
    serviceAliases?: readonly string[]
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<ResponseAuthEvidenceStatus>
  /**
   * Aborts, with the error that says so, once receipts can't be kept or read at all: no seller is to blame, and nobody is
   * asked any more. One seller that sends no receipt is `missing`.
   */
  failed?: AbortSignal
  /** Told every error the buyer proxy answers an audit request with: it may be the buyer's own (receipts, deposit). */
  noteProxyError?(response: Pick<Response, 'status' | 'headers'>, body: string): void
  close(): void
}

const currentAudit = new AsyncLocalStorage<AbortController>()

/**
 * Runs one seller's audit with a reader whose `failed` also ends this audit alone: once the buyer refuses one of its
 * requests for lack of free deposit, whichever test sent it and to whichever seller. That says nothing about the seller.
 */
export function withAuditReader<T>(reader: ResponseAuthReader, audit: (reader: ResponseAuthReader) => Promise<T>): Promise<T> {
  const stopped = new AbortController()
  const failed = AbortSignal.any([stopped.signal, ...(reader.failed ? [reader.failed] : [])])
  return currentAudit.run(stopped, () => audit({ ...reader, failed }))
}

export async function openResponseAuthReader(input: {
  dataDir: string
  timeoutMs?: number
  sleepFn?: (delayMs: number) => Promise<void>
}): Promise<ResponseAuthReader> {
  const path = join(input.dataDir, 'verification.db')
  try {
    await access(path)
  } catch {
    throw new Error(`buyer verification database not found at ${path}; start antseed buyer first`)
  }
  let storage: VerificationStorage | null = null
  try {
    storage = new VerificationStorage(path)
    storage.check()
  } catch (error) {
    if (!storage || !isReceiptStoreBusy(error)) {
      storage?.close()
      throw new Error(`no seller is asked: ${describeReceiptStoreFailure(error)}`)
    }
  }
  return createResponseAuthReader(storage, input.timeoutMs, input.sleepFn)
}

export function createResponseAuthReader(
  storage: ResponseAuthLookup & { close?: () => void },
  defaultTimeoutMs = DEFAULT_RESPONSE_AUTH_WAIT_TIMEOUT_MS,
  sleepFn: (delayMs: number) => Promise<void> = sleep,
): ResponseAuthReader {
  const failure = new AbortController()
  const fail = (message: string) => failure.abort(new Error(`the audit was stopped: ${message}`))
  /** The receipt, or null while there is none; a damaged database ends every audit. */
  const read = (requestId: string): StoredResponseAuth | null => {
    try {
      return storage.getResponseAuth(requestId)
    } catch (error) {
      if (!isReceiptStoreBusy(error)) fail(describeReceiptStoreFailure(error))
      return null
    }
  }
  return {
    failed: failure.signal,
    noteProxyError({ status, headers }, body) {
      // The buyer sets this header itself; a seller's own is dropped.
      if (status === 402 && headers.get(ANTSEED_FAULT_ATTRIBUTION_HEADER) === 'buyer') {
        currentAudit.getStore()?.abort(new Error('the audit was stopped: too little of the buyer deposit is free for a request (HTTP 402); '
          + 'the rest is locked in payment channels until their sellers settle'))
      }
      // Only the buyer sets this header; a seller could send the same body, and would end the audits of all with it.
      if (headers.get(BUYER_ERROR_HEADER) !== RECEIPT_STORE_FAILED) return
      let message: string | undefined
      try {
        message = (JSON.parse(body) as { error?: { message?: string } }).error?.message
      } catch {
        // The header says enough.
      }
      fail(message ?? describeReceiptStoreFailure('it takes no receipts'))
    },
    async waitForVerified(input) {
      const timeoutMs = input.timeoutMs ?? defaultTimeoutMs
      const deadline = Date.now() + timeoutMs
      for (;;) {
        if (input.signal?.aborted) {
          return {
            requestId: input.requestId,
            status: 'missing',
            responseAuth: null,
            signedPreimages: null,
            failureReason: 'seller audit deadline exceeded while waiting for ResponseAuth',
          }
        }
        const record = read(input.requestId)
        if (record) return validateStoredResponseAuth(record, input)
        if (failure.signal.aborted) {
          return {
            requestId: input.requestId,
            status: 'missing',
            responseAuth: null,
            signedPreimages: null,
            failureReason: (failure.signal.reason as Error).message,
          }
        }
        if (Date.now() >= deadline) {
          return {
            requestId: input.requestId,
            status: 'missing',
            responseAuth: null,
            signedPreimages: null,
            failureReason: `ResponseAuth was not persisted within ${timeoutMs}ms`,
          }
        }
        await sleepFn(Math.min(RESPONSE_AUTH_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())))
      }
    },
    close() {
      storage.close?.()
    },
  }
}

/**
 * Whether a seller signed for the service asked: any spelling of it by the rule sellers are admitted with
 * (`sameModelService`), or another enrolled name of the model. The buyer proxy may send another spelling the seller
 * lists (`gpt-6-2-sol` for `gpt-6.2-sol`), and the seller signs the name it was sent.
 */
export function matchesEnrolledService(requested: string, signed: string, serviceAliases: readonly string[] = []): boolean {
  const aliases = serviceAliases.map(normalized)
  return sameModelService(requested, signed)
    || (aliases.includes(normalized(requested)) && aliases.includes(normalized(signed)))
}

export function validateStoredResponseAuth(
  record: StoredResponseAuth,
  expected: { requestId: string; sellerPeerId: string; advertisedService: string; serviceAliases?: readonly string[] },
): ResponseAuthEvidenceStatus {
  const signedPreimages = responseAuthPreimages(record)
  const mismatch = record.requestId !== expected.requestId
    ? `request ID mismatch (${record.requestId} != ${expected.requestId})`
    : normalized(record.sellerPeerId) !== normalized(expected.sellerPeerId)
      ? `seller peer ID mismatch (${record.sellerPeerId} != ${expected.sellerPeerId})`
      : !matchesEnrolledService(expected.advertisedService, record.advertisedService, expected.serviceAliases)
        ? `advertised service mismatch (${record.advertisedService} != ${expected.advertisedService})`
        : record.verified !== true
          ? record.verificationError ?? 'ResponseAuth is not verified'
          : !signedPreimages
            ? 'verified ResponseAuth is missing exact signed request/response preimages; restart the rebuilt buyer proxy'
          : null
  return {
    requestId: expected.requestId,
    status: mismatch ? 'invalid' : 'verified',
    responseAuth: record,
    signedPreimages,
    failureReason: mismatch,
  }
}

function responseAuthPreimages(record: StoredResponseAuth): SignedResponseAuthPreimages | null {
  if (!record.requestPreimage || !record.responsePreimage) return null
  const requestHash = keccak256(record.requestPreimage)
  const responseHash = keccak256(record.responsePreimage)
  if (requestHash !== record.requestHash || responseHash !== record.responseHash) return null
  const { signature: _signature, receivedAt: _receivedAt, verified: _verified,
    verificationError: _verificationError, requestPreimage: _requestPreimage,
    responsePreimage: _responsePreimage, ...unsigned } = record
  return {
    encoding: 'antseed-http-codec-v1',
    signatureEncoding: 'antseed-response-auth-signing-v1',
    requestBase64: Buffer.from(record.requestPreimage).toString('base64'),
    responseBase64: Buffer.from(record.responsePreimage).toString('base64'),
    responseAuthSigningBase64: Buffer.from(encodeResponseAuthSigningPayload(unsigned)).toString('base64'),
    requestHash,
    responseHash,
  }
}
