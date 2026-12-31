import { createHash, randomInt } from 'node:crypto'
import type { PaidRequest } from '../../proxy-evidence.js'
import { assertRequestIdentities, askSellerSigned, signedExchange, type SignedSellerRequestInput, type SignedSellerRequestV1 } from '../shared/signed-seller-request.js'

/**
 * The signature check: a lab signs (Anthropic) or encrypts (OpenAI) the reasoning of its own answers, and only it can
 * read that value back. The audit takes the value from the bytes the seller signed and replays it to the lab with the
 * auditor's own key, together with a copy with one character changed. A value the lab rejects, while it also rejects the
 * changed copy, was not made by the lab. An accepted one does not show which of the lab's models made it.
 */
export type SignatureLab = 'anthropic' | 'openai'

export interface SignatureRule {
  id: string
  /** Fresh questions the seller is asked while the lab keeps rejecting: a flag needs every one rejected. */
  rejectionsToFlag: number
  maxTokens: number
}

export const SIGNATURE_RULE: SignatureRule = Object.freeze({ id: 'signature-v1', rejectionsToFlag: 2, maxTokens: 4000 })

export type LabVerdict = 'accepted' | 'rejected' | 'other'
export interface LabAnswer {
  status: number | null
  verdict: LabVerdict
  detail: string | null
}

/** `unsigned`: the seller's answer held no lab value. `unchecked`: the lab's answers decide nothing. */
export type SignatureClass = 'accepted' | 'rejected' | 'unsigned' | 'unchecked'

export interface SignatureAskV1 {
  prompt: string
  request: SignedSellerRequestV1
  /** sha256 of the value replayed; null when the signed answer held none. */
  signatureHash: string | null
  replay: { intact: LabAnswer; changed: LabAnswer } | null
  class: SignatureClass
}

export interface SignatureV1 {
  rule: SignatureRule
  lab: SignatureLab
  labModel: string
  outcome: 'flag' | 'pass' | 'inconclusive'
  reason: string
  asks: SignatureAskV1[]
}

/** The lab whose values a model's answers carry, and the model's id there; null for any other model. */
export function signatureLabOf(model: string): { lab: SignatureLab; labModel: string } | null {
  const name = model.slice(model.lastIndexOf('/') + 1).toLowerCase()
  if (name.startsWith('claude-')) return { lab: 'anthropic', labModel: name.replaceAll('.', '-') }
  if (name.startsWith('gpt-') && !name.startsWith('gpt-oss')) return { lab: 'openai', labModel: name }
  return null
}

/** A question that makes a model think, with numbers drawn anew for every ask. */
export function signaturePrompt(random: (max: number) => number = randomInt): string {
  const [a, b, c] = [11 + random(80), 101 + random(800), 2 + random(7)]
  return `Find the smallest positive integer that leaves remainder ${c} when divided by ${a} and whose double exceeds ${b}. Check it, then reply with only the number.`
}

/** The path and body a seller is asked with; null when its offer has no API that carries the lab's value untouched. */
export function signatureRequest(lab: SignatureLab, service: string, prompt: string, protocols: readonly string[] | undefined, rule = SIGNATURE_RULE) {
  const messages = [{ role: 'user', content: prompt }]
  if (lab === 'openai') {
    if (!protocols?.includes('openai-responses')) return null
    return { path: '/v1/responses' as const, body: { model: service, input: messages, store: false, include: ['reasoning.encrypted_content'], reasoning: { effort: 'medium' }, max_output_tokens: rule.maxTokens } }
  }
  return protocols?.includes('anthropic-messages')
    ? { path: '/v1/messages' as const, body: { model: service, max_tokens: rule.maxTokens, thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, messages } }
    : { path: '/v1/chat/completions' as const, body: { model: service, max_tokens: rule.maxTokens, reasoning_effort: 'high', messages } }
}

/** Every JSON object of an answer: the body itself, or each event of a stream. */
function answerObjects(body: Uint8Array): unknown[] {
  const text = Buffer.from(body).toString('utf8')
  const parse = (value: string): unknown[] => { try { return [JSON.parse(value)] } catch { return [] } }
  const whole = parse(text)
  return whole.length > 0 ? whole : text.split('\n').filter((line) => line.startsWith('data:')).flatMap((line) => parse(line.slice(5)))
}

type Json = Record<string, unknown>
const object = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {})
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : [])
const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** The reasoning blocks of one answer or stream event, from the places each API puts them and nowhere else. */
function reasoningBlocks(lab: SignatureLab, event: Json): Json[] {
  if (lab === 'openai') {
    const outputs = [...list(event['output']), ...list(object(event['response'])['output']), object(event['item'])]
    return outputs.filter((item) => item['type'] === 'reasoning')
  }
  const chat = list(event['choices']).flatMap((choice) => [...list(object(choice['message'])['reasoning_details']), ...list(object(choice['delta'])['reasoning_details'])])
  return [
    ...[...list(event['content']), object(event['content_block'])].filter((block) => block['type'] === 'thinking'),
    ...chat.filter((detail) => detail['type'] === 'reasoning.text'),
  ]
}

/**
 * The lab value in a seller's answer: the Messages thinking `signature` (whole or streamed), the Chat
 * `reasoning_details[].signature` some sellers pass on, or the Responses `encrypted_content`. A routing tag a relay
 * appends after a Claude signature (`.<base64>`) is not part of it. Our own adapter's tag is not a lab value.
 */
export function labSignature(lab: SignatureLab, body: Uint8Array): string | null {
  const events = answerObjects(body).map(object)
  const field = lab === 'openai' ? 'encrypted_content' : 'signature'
  const whole = events.flatMap((event) => reasoningBlocks(lab, event)).map((block) => text(block[field])).find((value) => value !== '')
  const streamed = lab === 'openai' ? '' : events.map((event) => object(event['delta'])).filter((delta) => delta['type'] === 'signature_delta').map((delta) => text(delta['signature'])).join('')
  const value = whole ?? streamed
  if (value === '' || value.startsWith('antseed.')) return null
  return lab === 'anthropic' ? value.split('.')[0] || null : value
}

/** The value with one character changed in its middle. */
export function changedSignature(signature: string): string {
  const at = signature.length >> 1
  return signature.slice(0, at) + (signature[at] === 'A' ? 'B' : 'A') + signature.slice(at + 1)
}

export interface LabAccess {
  lab: SignatureLab
  baseUrl: string
  apiKey: string
  fetchFn?: typeof fetch
}

/** The request that replays a value to its lab, in a conversation of the audit's own. */
export function replayRequest(access: LabAccess, labModel: string, prompt: string, signature: string): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const base = access.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
  const user = { role: 'user', content: prompt }
  const next = { role: 'user', content: 'Reply with only OK.' }
  if (access.lab === 'openai') {
    return {
      url: `${base}/v1/responses`,
      headers: { authorization: `Bearer ${access.apiKey}` },
      body: { model: labModel, store: false, max_output_tokens: 256, input: [user, { type: 'reasoning', summary: [], encrypted_content: signature }, { role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }, next] },
    }
  }
  return {
    url: `${base}/v1/messages`,
    headers: { 'x-api-key': access.apiKey, 'anthropic-version': '2023-06-01' },
    body: { model: labModel, max_tokens: 1024, output_config: { effort: 'low' }, messages: [user, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature }, { type: 'text', text: 'OK' }] }, next] },
  }
}

/** Only the lab's own word about the value rejects it: any other error decides nothing. */
export function readLabAnswer(lab: SignatureLab, status: number, text: string): LabAnswer {
  if (status === 200) return { status, verdict: 'accepted', detail: null }
  const rejected = status === 400 && (lab === 'anthropic' ? /Invalid `signature` in `thinking` block/.test(text) : /invalid_encrypted_content/.test(text))
  return { status, verdict: rejected ? 'rejected' : 'other', detail: rejected ? null : `the lab answered HTTP ${status}` }
}

export async function replayToLab(access: LabAccess, labModel: string, prompt: string, signature: string, signal?: AbortSignal): Promise<LabAnswer> {
  const { url, headers, body } = replayRequest(access, labModel, prompt, signature)
  try {
    const answer = await (access.fetchFn ?? fetch)(url, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]),
    })
    return readLabAnswer(access.lab, answer.status, await answer.text())
  } catch {
    return { status: null, verdict: 'other', detail: 'the lab did not answer' }
  }
}

/** A lab that does not reject the changed copy is not checking the value, so its answer on the value decides nothing. */
export function classifySignature(signatureHash: string | null, replay: SignatureAskV1['replay']): SignatureClass {
  if (signatureHash === null) return 'unsigned'
  if (!replay || replay.changed.verdict !== 'rejected' || replay.intact.verdict === 'other') return 'unchecked'
  return replay.intact.verdict
}

export function judgeSignature(asks: readonly Pick<SignatureAskV1, 'class'>[], rule = SIGNATURE_RULE): Pick<SignatureV1, 'outcome' | 'reason'> {
  const rejected = asks.filter((ask) => ask.class === 'rejected').length
  if (rejected >= rule.rejectionsToFlag && rejected === asks.length) return { outcome: 'flag', reason: `the lab rejected the seller's signature on ${rejected} fresh questions` }
  const last = asks.at(-1)?.class
  if (last === 'accepted') return { outcome: 'pass', reason: 'the lab accepted the seller\'s signature' }
  if (last === 'unsigned') return { outcome: 'inconclusive', reason: 'the seller\'s answer carries no signature of the lab' }
  return { outcome: 'inconclusive', reason: rejected > 0 ? 'the lab rejected a signature once and the repeat did not confirm it' : 'the lab\'s answer decides nothing' }
}

const hashOf = (value: string): string => createHash('sha256').update(value).digest('hex')

function signedSignature(lab: SignatureLab, exchange: ReturnType<typeof signedExchange>): string | null {
  return exchange && exchange.response.statusCode === 200 ? labSignature(lab, exchange.response.body) : null
}

export async function runSignature(input: SignedSellerRequestInput & {
  lab: LabAccess
  labModel: string
  protocols?: readonly string[]
  rule?: SignatureRule
}): Promise<SignatureV1 | null> {
  const rule = input.rule ?? SIGNATURE_RULE
  const { lab } = input.lab
  const asks: SignatureAskV1[] = []
  while (asks.length < rule.rejectionsToFlag) {
    const prompt = signaturePrompt()
    const sent = signatureRequest(lab, input.service, prompt, input.protocols, rule)
    if (!sent) return null
    const request = await askSellerSigned({ ...input, path: sent.path }, sent.body)
    const exchange = signedExchange(request)
    const signature = signedSignature(lab, exchange)
    // The audit's deadline and a failed buyer stop the lab requests too.
    const stops = [input.signal, input.clock?.signal].filter((signal) => signal !== undefined)
    const stop = stops.length > 0 ? AbortSignal.any(stops) : undefined
    const replay = signature === null ? null : {
      intact: await replayToLab(input.lab, input.labModel, prompt, signature, stop),
      changed: await replayToLab(input.lab, input.labModel, prompt, changedSignature(signature), stop),
    }
    const signatureHash = signature === null ? null : hashOf(signature)
    const ask: SignatureAskV1 = { prompt, request, signatureHash, replay, class: exchange ? classifySignature(signatureHash, replay) : 'unchecked' }
    asks.push(ask)
    // Only a rejection is asked again.
    if (ask.class !== 'rejected') break
  }
  return { rule, lab, labModel: input.labModel, ...judgeSignature(asks, rule), asks }
}

/**
 * Recomputes a stored record from the bytes the seller signed. The lab's answers cannot be recomputed without its key:
 * a confirmer replays its own. Throws when anything else stored differs from what the bytes and the rule give.
 */
export function validateSignature(record: SignatureV1): void {
  if (record.rule?.id !== SIGNATURE_RULE.id || record.rule.rejectionsToFlag !== SIGNATURE_RULE.rejectionsToFlag || record.rule.maxTokens !== SIGNATURE_RULE.maxTokens) {
    throw new Error('the signature check rule differs from the one this CLI knows')
  }
  if (!Array.isArray(record.asks) || record.asks.length === 0 || record.asks.length > record.rule.rejectionsToFlag) throw new Error('the signature check has no asks, or too many')
  assertRequestIdentities(record.asks.map((ask) => ask.request), {
    duplicateAttempt: 'a signature check repeats a request ID',
    duplicateAuthenticated: 'a signature check repeats an authenticated request ID',
    authenticatedNotAttempt: 'a signature check\'s authenticated request is not one of its tries',
  })
  if (new Set(record.asks.map((ask) => ask.prompt)).size !== record.asks.length) throw new Error('a signature check asked the same question twice')
  if (record.asks.slice(0, -1).some((ask) => ask.class !== 'rejected')) throw new Error('a signature check asked again without a rejection')
  for (const ask of record.asks) {
    const exchange = signedExchange(ask.request)
    const signature = signedSignature(record.lab, exchange)
    if ((signature === null ? null : hashOf(signature)) !== ask.signatureHash) throw new Error('a signature check signature differs from the signed bytes')
    if (exchange && !Buffer.from(exchange.requestBody).toString('utf8').includes(JSON.stringify(ask.prompt).slice(1, -1))) {
      throw new Error('a signature check prompt is not the one the seller signed')
    }
    if ((exchange ? classifySignature(ask.signatureHash, ask.replay) : 'unchecked') !== ask.class) throw new Error('a signature check class differs from its lab answers')
  }
  if (judgeSignature(record.asks, record.rule).outcome !== record.outcome) throw new Error('the signature check outcome does not follow from its asks')
}

/** Every request the check paid a seller for, in order; the lab's answers are on the auditor's own key. */
export function signaturePaidRequests(record: SignatureV1): PaidRequest[] {
  return record.asks.map((ask) => ({ requestCount: ask.request.requestIds.length, attemptCosts: ask.request.attemptCosts }))
}

export interface SignatureSummary {
  rule: string
  lab: SignatureLab
  outcome: SignatureV1['outcome']
  reason: string
}

export const summarizeSignature = (record: SignatureV1): SignatureSummary => (
  { rule: record.rule.id, lab: record.lab, outcome: record.outcome, reason: record.reason }
)

export function signatureFingerprint(): Record<string, unknown> {
  return {
    rule: SIGNATURE_RULE,
    request: (['anthropic', 'openai'] as const).map((lab) => signatureRequest(lab, 'm', 'q', ['anthropic-messages', 'openai-responses'])),
    judged: [['accepted'], ['unsigned'], ['rejected'], ['rejected', 'rejected'], ['rejected', 'accepted']]
      .map((classes) => judgeSignature(classes.map((value) => ({ class: value as SignatureClass }))).outcome),
  }
}
