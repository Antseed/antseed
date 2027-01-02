import type * as http from 'node:http'
import { firstHeader, sendJson } from './request-http.js'
import { PAYMENT_REQUIRED_HEADER, X402_VERSION, encodeHeaderJson, type PaymentRequired, type PaymentRequirements } from './x402.js'

/** Asks for an x402 payment for `path`. */
export function sendPaymentRequired(req: http.IncomingMessage, res: http.ServerResponse, path: string, description: string, requirements: PaymentRequirements, error: string): void {
  const proto = firstHeader(req.headers['x-forwarded-proto']) || 'http'
  const resource = { url: `${proto}://${req.headers.host ?? 'localhost'}${path}`, description, mimeType: 'application/json' }
  const body: PaymentRequired = { x402Version: X402_VERSION, error, resource, accepts: [requirements] }
  res.setHeader(PAYMENT_REQUIRED_HEADER, encodeHeaderJson(body))
  sendJson(res, 402, body)
}
