import type * as http from 'node:http'
import { parseJsonObject } from '@antseed/api-adapter'
import { GATEWAY_CONTROL_HEADER } from '../routing-policy/policy.js'
import type { RequestError } from './store.js'
import { PAYMENT_REQUIRED_HEADER, X402_VERSION, encodeHeaderJson, type PaymentRequired, type PaymentRequirements } from './x402.js'

/**
 * The gateway's own components (the console chat agent) call `/v1` as a key
 * by its id, without its secret: this header plus the control secret, from
 * loopback only. Stripped from everything forwarded to the buyer.
 */
export const GATEWAY_INTERNAL_KEY_HEADER = 'x-antseed-gateway-key'
/** Sent with it by `X402Requests`: the tag of the request that it sells. */
export const GATEWAY_SALE_HEADER = 'x-antseed-gateway-sale'

/** Headers that make a `/v1` call count as `keyId` (loopback only, with the control secret). */
export function internalKeyHeaders(keyId: string, controlSecret: string): Record<string, string> {
  return { [GATEWAY_INTERNAL_KEY_HEADER]: keyId, [GATEWAY_CONTROL_HEADER]: controlSecret }
}

/** Sold to clients without an API key, too (see x402-requests.ts). */
export const CHAT_COMPLETIONS_PATH = '/v1/chat/completions'

/**
 * Largest request body the gateway accepts, matching the buyer's default
 * upload limit. Every accepted body is parsed to read its model, the way the
 * buyer reads it: that model decides the preset, the allow list and the
 * accounting, so the two must never disagree about it.
 */
export const MAX_BODY_BYTES = 64 * 1024 * 1024
/** How much of a failed response is read for its error code and message. */
export const MAX_ERROR_BODY_BYTES = 16 * 1024
const MAX_ERROR_MESSAGE_CHARS = 500

export function firstHeader(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? ''
}

export function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

export function sendError(res: http.ServerResponse, status: number, type: string, code: string, message: string): void {
  sendJson(res, status, { error: { message, type, code } })
}

/** Asks for an x402 payment for `path`. */
export function sendPaymentRequired(req: http.IncomingMessage, res: http.ServerResponse, path: string, description: string, requirements: PaymentRequirements, error: string): void {
  const proto = firstHeader(req.headers['x-forwarded-proto']) || 'http'
  const resource = { url: `${proto}://${req.headers.host ?? 'localhost'}${path}`, description, mimeType: 'application/json' }
  const body: PaymentRequired = { x402Version: X402_VERSION, error, resource, accepts: [requirements] }
  res.setHeader(PAYMENT_REQUIRED_HEADER, encodeHeaderJson(body))
  sendJson(res, 402, body)
}

/** A whole body, or null once it exceeds `maxBytes` (the rest is drained, not kept). */
export async function readBody(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer | null> {
  if (Number(req.headers['content-length']) > maxBytes) {
    req.resume()
    return null
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size <= maxBytes) chunks.push(chunk as Buffer)
  }
  return size > maxBytes ? null : Buffer.concat(chunks)
}

/** A JSON object body, or null (empty, not JSON, not an object). */
export function parseJsonBody(body: Buffer, contentType: string | undefined): Record<string, unknown> | null {
  if (contentType && !contentType.includes('json')) return null
  return parseJsonObject(body.toString('utf8'))
}

export function jsonObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/**
 * Error code and message of a failed response: the OpenAI/Anthropic envelope
 * (`{ error: { code | type, message } }`, `{ error: "…" }`), a top-level
 * `{ code, message }`, or the start of a non-JSON body.
 */
export function parseErrorBody(body: Buffer, status: number): RequestError {
  const text = body.subarray(0, MAX_ERROR_BODY_BYTES).toString('utf8').trim()
  const fallback = `http_${status}`
  const clip = (value: string | null): string | null => value ? value.slice(0, MAX_ERROR_MESSAGE_CHARS) : null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { code: fallback, message: clip(text.replace(/\s+/g, ' ')) }
  }
  const pick = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null
  const root = jsonObject(parsed) ?? {}
  const envelope = root['error']
  if (typeof envelope === 'string') return { code: pick(root['code']) ?? fallback, message: clip(envelope) }
  const inner = jsonObject(envelope) ?? root
  return {
    code: (pick(inner['code']) ?? pick(inner['type']) ?? fallback).slice(0, 100),
    message: clip(pick(inner['message']) ?? pick(root['message']) ?? pick(root['detail'])),
  }
}
