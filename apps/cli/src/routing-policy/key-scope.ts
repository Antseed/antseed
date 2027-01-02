import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Which of the gateway's API keys a request came with, so the buyer keeps the
 * chats of two keys apart when their clients picked the same session id. Only
 * the gateway can make a value the buyer takes: it is signed with the control
 * secret, and says nothing of the key itself. Never sent to a seller.
 */
export const GATEWAY_KEY_SCOPE_HEADER = 'x-antseed-gateway-key-scope'

const sign = (secret: string, purpose: string, value: string): string =>
  createHmac('sha256', secret).update(`${purpose}\0${value}`).digest('hex').slice(0, 32)

export function encodeKeyScope(secret: string, keyId: string): string {
  const scope = sign(secret, 'key-scope', keyId)
  return `${scope}.${sign(secret, 'key-scope-proof', scope)}`
}

/** The scope in a header value the gateway made with `secret`; null for any other value. */
export function readKeyScope(secret: string, value: string): string | null {
  const [scope, proof, ...rest] = value.split('.')
  if (!scope || !proof || rest.length > 0) return null
  const sent = Buffer.from(proof)
  const expected = Buffer.from(sign(secret, 'key-scope-proof', scope))
  return sent.length === expected.length && timingSafeEqual(sent, expected) ? scope : null
}
