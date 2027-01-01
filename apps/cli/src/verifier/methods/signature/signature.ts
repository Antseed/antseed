import { randomInt } from 'node:crypto'
import { detectRequestServiceApiProtocol } from '@antseed/api-adapter'
import { sha256Hex } from '@antseed/fingerprints'
import type { PaidRequest } from '../../proxy-evidence.js'
import type { ResponseAuthReader } from '../../response-auth-reader.js'
import { assertRequestIdentities, askSellerSigned, signedExchange, type SignedSellerRequestInput, type SignedSellerRequestV1 } from '../shared/signed-seller-request.js'

/**
 * The signature check: a lab signs (Anthropic) or encrypts (OpenAI) the reasoning of its own answers, and only it can
 * read that value back. The audit takes the value from the bytes the seller signed and replays it to the lab with the
 * auditor's own key, together with a copy with one character changed. A value the lab rejects, while it also rejects the
 * changed copy, was not made by the lab. An accepted one shows only that the lab once made it: not which of its models,
 * not for which answer, so a value can be reused and the visible text is not checked.
 *
 * Anthropic accepts values made on Amazon Bedrock, Google Vertex AI and Azure as well. OpenAI does not: it rejects a
 * genuine value made on Azure or Bedrock like a forged one, so its rejection decides nothing, and GPT is never flagged.
 *
 * Google has two APIs that each verify only their own thought signatures. Vertex AI checks the value: an accepted one
 * with a rejected changed copy passes. AI Studio also accepts a forged value behind a real header, so its acceptance
 * decides nothing. Only a value both reject counts against the seller.
 */
export type SignatureLab = 'anthropic' | 'openai' | 'google'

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
  /** The API path the seller was asked on; the signed request has to carry the same one. */
  path: string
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
  if (name.startsWith('gemini-')) return { lab: 'google', labModel: name }
  return null
}

/** A question that makes a model think, with numbers drawn anew for every ask; Gemini is asked to use the tool. */
export function signaturePrompt(lab: SignatureLab = 'anthropic', random: (max: number) => number = randomInt): string {
  if (lab === 'google') return `What is the weather in Lisbon right now? Use the tool. (request ${1_000_000 + random(9_000_000)})`
  // Three remainders: on an easier question Claude Sonnet answers without thinking, and then there is no signature.
  const primes = [7, 11, 13, 17, 19, 23, 29, 31]
  const [a, b, c] = [0, 0, 0].map(() => primes.splice(random(primes.length), 1)[0]!) as [number, number, number]
  const [x, y, z] = [a, b, c].map((prime) => 1 + random(prime - 1))
  return `Find the smallest positive integer that leaves remainder ${x} when divided by ${a}, remainder ${y} when divided by ${b} and remainder ${z} when divided by ${c}. Reply with only the number.`
}

/** Gemini is asked for a tool call: its signature sits on the call, where an OpenAI-compatible answer keeps it. */
const WEATHER = { name: 'get_weather', description: 'Get the weather for a city' }
const WEATHER_PARAMETERS = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }

/** The path and body a seller is asked with; null when its offer has no API that carries the lab's value untouched. */
export function signatureRequest(lab: SignatureLab, service: string, prompt: string, protocols: readonly string[] | undefined, rule = SIGNATURE_RULE) {
  const messages = [{ role: 'user', content: prompt }]
  if (lab === 'google') {
    if (!protocols?.includes('openai-chat-completions')) return null
    return { path: '/v1/chat/completions' as const, body: { model: service, max_tokens: rule.maxTokens, reasoning_effort: 'low', tools: [{ type: 'function', function: { ...WEATHER, parameters: WEATHER_PARAMETERS } }], messages } }
  }
  if (lab === 'openai') {
    if (!protocols?.includes('openai-responses')) return null
    return { path: '/v1/responses' as const, body: { model: service, input: messages, store: false, include: ['reasoning.encrypted_content'], reasoning: { effort: 'medium' }, max_output_tokens: rule.maxTokens } }
  }
  if (protocols?.includes('anthropic-messages')) return { path: '/v1/messages' as const, body: { model: service, max_tokens: rule.maxTokens, thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, messages } }
  if (!protocols?.includes('openai-chat-completions')) return null
  return { path: '/v1/chat/completions' as const, body: { model: service, max_tokens: rule.maxTokens, reasoning_effort: 'high', messages } }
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
 * appends after the value (`.<base64>`) is not part of it. Our own adapter's tag is not a lab value.
 */
export function labSignature(lab: SignatureLab, body: Uint8Array): string | null {
  const events = answerObjects(body).map(object)
  if (lab === 'google') return googleSignature(events)
  const field = lab === 'openai' ? 'encrypted_content' : 'signature'
  const whole = events.flatMap((event) => reasoningBlocks(lab, event)).map((block) => text(block[field])).find((value) => value !== '')
  // A streamed answer can hold several thinking blocks, each with a signature of its own: the first one is read.
  const deltas = lab === 'openai' ? [] : events.filter((event) => object(event['delta'])['type'] === 'signature_delta')
  const streamed = deltas.filter((event) => event['index'] === deltas[0]!['index']).map((event) => text(object(event['delta'])['signature'])).join('')
  return labValue(whole ?? streamed)
}

/** The longest value taken to a lab; real ones have a few thousand characters. */
const MAX_VALUE_CHARS = 256 * 1024

/** A value without a relay's routing tag; null for none, for our own adapter's tag, and for one too long to replay. */
function labValue(value: string | undefined): string | null {
  if (!value || value.startsWith('antseed.') || value.length > MAX_VALUE_CHARS) return null
  return value.split('.')[0] || null
}

/**
 * Google documents these as values that skip the check of a thought signature, so Vertex AI accepts them from anyone, as
 * they are or in base64. Compared as the bytes they decode to: both base64 alphabets, with or without padding, are one value.
 */
const GOOGLE_PLACEHOLDERS = new Set(['skip_thought_signature_validator', 'context_engineering_is_the_way_to_go']
  .flatMap((value) => [Buffer.from(value, 'base64').toString('base64'), Buffer.from(value).toString('base64')]))

/** The thought signature of a Chat answer, in any of the three places an OpenAI-compatible Gemini API puts it. */
function googleSignature(events: Json[]): string | null {
  const messages = events.flatMap((event) => list(event['choices']).flatMap((choice) => [object(choice['message']), object(choice['delta'])]))
  const extra = (value: Json): string => text(object(object(value['extra_content'])['google'])['thought_signature'])
  const value = messages.flatMap((message) => [
    ...list(message['tool_calls']).map(extra),
    extra(message),
    ...list(message['reasoning_details']).filter((detail) => detail['type'] === 'reasoning.encrypted').map((detail) => text(detail['data'])),
  ]).find((candidate) => candidate !== '')
  const signature = labValue(value)
  return signature && GOOGLE_PLACEHOLDERS.has(Buffer.from(signature, 'base64').toString('base64')) ? null : signature
}

/** The value with one character changed in its middle. */
export function changedSignature(signature: string): string {
  const at = signature.length >> 1
  return signature.slice(0, at) + (signature[at] === 'A' ? 'B' : 'A') + signature.slice(at + 1)
}

export interface LabAccess {
  lab: SignatureLab
  /** The lab's official API; for Google, the Vertex AI `publishers/google` base of the auditor's project. */
  baseUrl: string
  /** The lab's key; for Google, a Vertex access token, read at each request because it expires. */
  apiKey: string | ((signal?: AbortSignal) => Promise<string>)
  /** Google only: the auditor's AI Studio key, the second side a value has to be rejected on. */
  studio?: { baseUrl: string; apiKey: string }
  fetchFn?: typeof fetch
}

interface Replay { url: string; headers: Record<string, string>; body: Record<string, unknown> }

/** The request that replays a value to its lab, in a conversation of the audit's own. */
export function replayRequest(access: LabAccess, labModel: string, prompt: string, signature: string, key: string): Replay {
  const base = access.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
  const user = { role: 'user', content: prompt }
  const next = { role: 'user', content: 'Reply with only OK.' }
  if (access.lab === 'google') {
    return {
      url: `${access.baseUrl.replace(/\/+$/, '')}/models/${labModel}:generateContent`,
      headers: { authorization: `Bearer ${key}` },
      body: {
        tools: [{ functionDeclarations: [{ ...WEATHER, parameters: WEATHER_PARAMETERS }] }],
        contents: [
          { role: 'user', parts: [{ text: prompt }] },
          { role: 'model', parts: [{ functionCall: { name: WEATHER.name, args: { city: 'Lisbon' } }, thoughtSignature: signature }] },
          { role: 'user', parts: [{ functionResponse: { name: WEATHER.name, response: { temp_c: 17 } } }] },
        ],
        generationConfig: { maxOutputTokens: 1024 },
      },
    }
  }
  if (access.lab === 'openai') {
    return {
      url: `${base}/v1/responses`,
      headers: { authorization: `Bearer ${key}` },
      // No item id: OpenAI rejects a value under another id, so one a relay renamed would read as forged.
      body: { model: labModel, store: false, max_output_tokens: 256, input: [user, { type: 'reasoning', summary: [], encrypted_content: signature }, { role: 'assistant', content: 'OK' }, next] },
    }
  }
  return {
    url: `${base}/v1/messages`,
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: { model: labModel, max_tokens: 1024, output_config: { effort: 'low' }, messages: [user, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature }, { type: 'text', text: 'OK' }] }, next] },
  }
}

/** The same Gemini conversation on AI Studio. */
export function studioRequest(studio: NonNullable<LabAccess['studio']>, vertex: Replay, labModel: string): Replay {
  return { url: `${studio.baseUrl.replace(/\/+$/, '')}/v1beta/models/${labModel}:generateContent`, headers: { 'x-goog-api-key': studio.apiKey }, body: vertex.body }
}

const REJECTION: Record<SignatureLab, RegExp> = {
  anthropic: /Invalid `signature` in `thinking` block/,
  openai: /invalid_encrypted_content/,
  google: /(Invalid|Corrupted) thought signature/i,
}

/** Only the lab's own word about the value rejects it: any other error decides nothing. */
export function readLabAnswer(lab: SignatureLab, status: number, text: string): LabAnswer {
  if (status === 200) return { status, verdict: 'accepted', detail: null }
  const rejected = status === 400 && REJECTION[lab].test(text)
  return { status, verdict: rejected ? 'rejected' : 'other', detail: rejected ? null : `the lab answered HTTP ${status}` }
}

async function send(access: LabAccess, request: Replay, signal: AbortSignal | undefined): Promise<LabAnswer> {
  const answer = await (access.fetchFn ?? fetch)(request.url, {
    method: 'POST', headers: { ...request.headers, 'content-type': 'application/json' }, body: JSON.stringify(request.body),
    signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]),
  })
  return readLabAnswer(access.lab, answer.status, await answer.text())
}

export async function replayToLab(access: LabAccess, labModel: string, prompt: string, signature: string, signal?: AbortSignal): Promise<LabAnswer> {
  try {
    signal?.throwIfAborted()
    const key = typeof access.apiKey === 'string' ? access.apiKey : await access.apiKey(signal)
    return await send(access, replayRequest(access, labModel, prompt, signature, key), signal)
  } catch {
    return { status: null, verdict: 'other', detail: 'the lab did not answer' }
  }
}

/** Both replays of one value. For Google, a value Vertex rejects is then taken to AI Studio; OpenAI's rejection decides nothing. */
export async function replaySignature(access: LabAccess, labModel: string, prompt: string, signature: string, signal?: AbortSignal): Promise<NonNullable<SignatureAskV1['replay']>> {
  let intact = await replayToLab(access, labModel, prompt, signature, signal)
  const changed = await replayToLab(access, labModel, prompt, changedSignature(signature), signal)
  if (access.lab === 'openai' && intact.verdict === 'rejected') {
    intact = { status: intact.status, verdict: 'other', detail: 'OpenAI rejected it, but it rejects genuine values made on Azure or Amazon Bedrock too' }
  }
  if (access.lab === 'google' && intact.verdict === 'rejected') {
    const studio = access.studio
    const other = studio
      ? await send(access, studioRequest(studio, replayRequest(access, labModel, prompt, signature, ''), labModel), signal).catch(() => null)
      : null
    if (other?.verdict === 'accepted') intact = { status: other.status, verdict: 'other', detail: 'only AI Studio accepted it, and it accepts forged values too' }
    else if (other?.verdict !== 'rejected') intact = { status: other?.status ?? null, verdict: 'other', detail: 'AI Studio gave no answer on the value' }
  }
  return { intact, changed }
}

/** A lab that does not reject the changed copy is not checking the value, so its answer on the value decides nothing. */
export function classifySignature(signatureHash: string | null, replay: SignatureAskV1['replay']): SignatureClass {
  if (signatureHash === null) return 'unsigned'
  if (!replay || replay.changed.verdict !== 'rejected' || replay.intact.verdict === 'other') return 'unchecked'
  return replay.intact.verdict
}

export function judgeSignature(asks: readonly (Pick<SignatureAskV1, 'class'> & { replay?: SignatureAskV1['replay'] })[], rule = SIGNATURE_RULE): Pick<SignatureV1, 'outcome' | 'reason'> {
  const rejected = asks.filter((ask) => ask.class === 'rejected').length
  if (rejected >= rule.rejectionsToFlag && rejected === asks.length) return { outcome: 'flag', reason: `the lab rejected the seller's signature on ${rejected} fresh questions` }
  const last = asks.at(-1)?.class
  if (last === 'accepted') return { outcome: 'pass', reason: 'the lab accepted the seller\'s signature' }
  if (last === 'unsigned') return { outcome: 'inconclusive', reason: 'the seller\'s answer carries no signature of the lab' }
  if (rejected > 0) return { outcome: 'inconclusive', reason: 'the lab rejected a signature once and the repeat did not confirm it' }
  if (last === 'unchecked' && asks.at(-1)?.replay === null) return { outcome: 'inconclusive', reason: 'the seller gave no signed answer' }
  return { outcome: 'inconclusive', reason: asks.at(-1)?.replay?.intact.detail ?? 'the lab\'s answer decides nothing' }
}

/** The value of a signed answer to the request the audit posted: a translated request carries another API's answer. */
function signedSignature(lab: SignatureLab, exchange: ReturnType<typeof signedExchange>, path: string): string | null {
  return exchange && exchange.requestPath === path && exchange.response.statusCode === 200 ? labSignature(lab, exchange.response.body) : null
}

export async function runSignature(input: SignedSellerRequestInput & {
  lab: LabAccess
  labModel: string
  /** The seller's provider for each API it speaks natively; the probe is pinned to it, so it is never translated. */
  nativeProviders?: Readonly<Record<string, string>>
  rule?: SignatureRule
}): Promise<SignatureV1 | null> {
  const rule = input.rule ?? SIGNATURE_RULE
  const { lab } = input.lab
  const asks: SignatureAskV1[] = []
  // The audit is decided by now: a buyer out of deposit ends this check undecided, and never stops the audit as it would elsewhere.
  const responseAuthReader: ResponseAuthReader = { waitForVerified: (request) => input.responseAuthReader.waitForVerified(request), close() {} }
  while (asks.length < rule.rejectionsToFlag) {
    let prompt = signaturePrompt(lab)
    while (asks.some((ask) => ask.prompt === prompt)) prompt = signaturePrompt(lab)
    const sent = signatureRequest(lab, input.service, prompt, Object.keys(input.nativeProviders ?? {}), rule)
    if (!sent) return null
    // `signatureRequest` returns only the text API paths the detector knows, on a protocol the seller has a provider for.
    const provider = input.nativeProviders![detectRequestServiceApiProtocol({ path: sent.path, headers: {} })!]!
    const request = await askSellerSigned({
      ...input,
      responseAuthReader,
      path: sent.path,
      extraHeaders: { 'x-antseed-provider': provider, ...(sent.path === '/v1/messages' ? { 'anthropic-version': '2023-06-01' } : {}) },
    }, sent.body)
    const exchange = signedExchange(request)
    const signature = signedSignature(lab, exchange, sent.path)
    // The audit's deadline and a failed buyer stop the lab requests too.
    const stops = [input.signal, input.clock?.signal].filter((signal) => signal !== undefined)
    const stop = stops.length > 0 ? AbortSignal.any(stops) : undefined
    const replay = signature === null ? null : await replaySignature(input.lab, input.labModel, prompt, signature, stop)
    const signatureHash = signature === null ? null : sha256Hex(signature)
    const ask: SignatureAskV1 = { path: sent.path, prompt, request, signatureHash, replay, class: exchange ? classifySignature(signatureHash, replay) : 'unchecked' }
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
    const signature = signedSignature(record.lab, exchange, ask.path)
    if ((signature === null ? null : sha256Hex(signature)) !== ask.signatureHash) throw new Error('a signature check signature differs from the signed bytes')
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
    request: (['anthropic', 'openai', 'google'] as const).map((lab) => signatureRequest(lab, 'm', 'q', ['anthropic-messages', 'openai-responses', 'openai-chat-completions'])),
    judged: [['accepted'], ['unsigned'], ['rejected'], ['rejected', 'rejected'], ['rejected', 'accepted']]
      .map((classes) => judgeSignature(classes.map((value) => ({ class: value as SignatureClass }))).outcome),
  }
}
