import { getAddress, getBytes, keccak256, toUtf8Bytes, type AbstractSigner } from 'ethers'
import {
  ACTIVITY_VERDICT,
  PROBE_CHANNEL_SETTLED_STATUS,
  activityProbeMessageHash,
  encodeProbeProof,
} from '@antseed/node/payments'

/**
 * The activity canary: one auditor buys from a seller like any buyer would, through its own running
 * buyer and a buyer identity kept for probes (`x-antseed-buyer-identity`), then closes the channel
 * cooperatively.
 *
 * - The seller answered every request with a real answer and the channel closed on chain (`Settled`)
 *   with at least the contract's minimum probe spend in the epoch: GOOD, with a probe proof (the
 *   identity signs the contract's probe message for that channel).
 * - The seller answered with a stub (empty, a placeholder, or the question echoed back): BAD, with the
 *   transcript as evidence. A BAD counts only when a quorum of auditors report it.
 * - Anything else (the seller unreachable, an error status, a wrong result, a close that did not happen
 *   in time): inconclusive, and nothing is reported. An outage or a weak model is not a stub.
 *
 * The questions read like an ordinary user's, so a seller cannot tell a probe from a customer.
 */

export const DEFAULT_MAX_PROBE_REQUESTS = 8
const CLOSE_RETRY_LIMIT = 3
const DEFAULT_SETTLE_TIMEOUT_MS = 10 * 60_000
const SETTLE_POLL_MS = 5_000
const MAX_TRANSCRIPT_TEXT = 4_000
/** `AntseedChannels` status of a channel withdrawn after a timeout: final, never Settled. */
const CHANNEL_TIMED_OUT_STATUS = 3

export interface ProbeQuestion {
  prompt: string
  /** The number a correct answer must contain. */
  expected: string
}

const QUESTION_TEMPLATES: Array<(a: number, b: number, c: number) => ProbeQuestion> = [
  (a, b) => ({
    prompt: `We are ${b} friends splitting a dinner bill of $${a * b}. How much does each of us pay? Please show the calculation briefly.`,
    expected: String(a),
  }),
  (a, b) => ({
    prompt: `I bought ${a} boxes with ${b} pencils in each for my class. How many pencils is that in total? Keep it short.`,
    expected: String(a * b),
  }),
  (a, b, c) => ({
    prompt: `My recipe needs ${a} grams of flour per loaf and I want to bake ${b} loaves, plus ${c} grams extra for dusting. How much flour do I need in total?`,
    expected: String(a * b + c),
  }),
  (a, b) => ({
    prompt: `A train leaves at 9:00 and travels ${a * b} km at ${b} km per hour without stopping. How many hours does the trip take?`,
    expected: String(a),
  }),
]

/** One question with a single numeric answer, phrased like an everyday request. */
export function probeQuestion(random: () => number = Math.random): ProbeQuestion {
  const pick = (min: number, max: number) => min + Math.floor(random() * (max - min + 1))
  const template = QUESTION_TEMPLATES[pick(0, QUESTION_TEMPLATES.length - 1)]!
  return template(pick(12, 97), pick(3, 9), pick(10, 60))
}

/** The answer text of an OpenAI-style chat completion body, or null when it has none. */
export function completionText(body: unknown): string | null {
  const choices = (body as { choices?: Array<{ message?: { content?: unknown } }> } | null)?.choices
  const content = choices?.[0]?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const text = content.map((part) => (part as { text?: unknown })?.text).filter((part) => typeof part === 'string').join('')
    return text || null
  }
  return null
}

/** `stub`: no real answer at all (BAD). Not a stub but wrong: a real answer with the wrong result (inconclusive). */
export type AnswerCheck = { ok: true } | { ok: false; stub: boolean; reason: string }

/**
 * Whether an answer is a real answer to `question`. Stubs (BAD): empty, a placeholder, the question
 * echoed back, or a few characters without any number. An answer containing the expected number
 * (digits may be grouped, as in 1,234) is real however short; any other answer with a number in it is
 * a real but wrong answer (inconclusive), since a terse model may answer with the number alone.
 */
export function checkAnswer(question: ProbeQuestion, answer: string | null): AnswerCheck {
  const text = (answer ?? '').trim()
  if (!text) return { ok: false, stub: true, reason: 'empty answer' }
  if (/^(ok|okay|test|hello|hi|lorem ipsum|placeholder|n\/a|null|undefined)\b[.!]?$/i.test(text)) {
    return { ok: false, stub: true, reason: 'placeholder answer' }
  }
  if (text === question.prompt.trim()) return { ok: false, stub: true, reason: 'the question echoed back' }
  const digits = text.replace(/(\d),(?=\d{3}\b)/g, '$1')
  if (new RegExp(`(^|[^0-9])${question.expected}([^0-9]|$)`).test(digits)) return { ok: true }
  if (text.length < 8 && !/\d/.test(text)) return { ok: false, stub: true, reason: 'answer too short to be real' }
  return { ok: false, stub: false, reason: `answer does not contain the correct result (${question.expected})` }
}

export interface OnChainChannel {
  buyer: string
  seller: string
  settled: bigint
  settledAt: bigint
  status: number
}

export interface CanaryTarget {
  peerId: string
  /** The seller's payment address (the channel's seller). */
  seller: string
  agentId: bigint
  /** Advertised service name, sent as the request's `model`. */
  service: string
  /** Metadata service id (`keccak256(service.trim())`); what the observation reports. */
  serviceId: string
}

export interface CanaryContext {
  /** Base URL of the running buyer, e.g. http://127.0.0.1:8377. */
  buyerUrl: string
  /** Buyer identity name sent as `x-antseed-buyer-identity`. */
  identity: string
  /** That identity's key; signs the probe message. Never sent anywhere. */
  identitySigner: AbstractSigner
  epoch: bigint
  epochStartTime: bigint
  auditor: string
  chainId: bigint
  quorumAddress: string
  minProbeSpend: bigint
  maxRequests?: number
  settleTimeoutMs?: number
  fetchFn?: typeof fetch
  readChannel: (channelId: string) => Promise<OnChainChannel>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  random?: () => number
}

export interface CanaryExchange {
  at: string
  request: { model: string; prompt: string }
  status: number
  answer: string | null
  check: AnswerCheck | null
  error?: string
}

export interface CanaryTranscript {
  kind: 'antseed-activity-canary-transcript'
  version: 1
  epoch: string
  agentId: string
  peerId: string
  seller: string
  service: string
  serviceId: string
  exchanges: CanaryExchange[]
  channelId: string | null
  close: unknown
}

export type CanaryOutcome =
  | { verdict: typeof ACTIVITY_VERDICT.GOOD; channelId: string; probeProof: string; spent: bigint; transcript: CanaryTranscript }
  | { verdict: typeof ACTIVITY_VERDICT.BAD; reason: string; transcript: CanaryTranscript; evidence: { hash: string; bytes: Uint8Array } }
  | { verdict: 'inconclusive'; reason: string; transcript: CanaryTranscript }

function clip(text: string | null): string | null {
  if (text === null) return null
  return text.length > MAX_TRANSCRIPT_TEXT ? `${text.slice(0, MAX_TRANSCRIPT_TEXT)}…` : text
}

/** Canonical bytes of a transcript, and their keccak256: the BAD evidence hash. */
export function transcriptEvidence(transcript: CanaryTranscript): { hash: string; bytes: Uint8Array } {
  const bytes = toUtf8Bytes(`${JSON.stringify(transcript, null, 2)}\n`)
  return { hash: keccak256(bytes), bytes }
}

export async function runCanary(target: CanaryTarget, context: CanaryContext): Promise<CanaryOutcome> {
  const fetchFn = context.fetchFn ?? fetch
  const sleep = context.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = context.now ?? Date.now
  const base = context.buyerUrl.replace(/\/+$/, '')
  const identityQuery = `identity=${encodeURIComponent(context.identity)}`
  const transcript: CanaryTranscript = {
    kind: 'antseed-activity-canary-transcript',
    version: 1,
    epoch: context.epoch.toString(),
    agentId: target.agentId.toString(),
    peerId: target.peerId,
    seller: getAddress(target.seller),
    service: target.service,
    serviceId: target.serviceId,
    exchanges: [],
    channelId: null,
    close: null,
  }
  const inconclusive = (reason: string): CanaryOutcome => ({ verdict: 'inconclusive', reason, transcript })

  let channel: { channelId: string; spent: bigint } | null = null
  const maxRequests = context.maxRequests ?? DEFAULT_MAX_PROBE_REQUESTS
  for (let attempt = 0; attempt < maxRequests; attempt++) {
    const question = probeQuestion(context.random)
    const exchange: CanaryExchange = {
      at: new Date(now()).toISOString(),
      request: { model: target.service, prompt: question.prompt },
      status: 0,
      answer: null,
      check: null,
    }
    transcript.exchanges.push(exchange)
    let body: unknown
    try {
      const response = await fetchFn(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-antseed-pin-peer': target.peerId,
          'x-antseed-buyer-identity': context.identity,
        },
        body: JSON.stringify({ model: target.service, messages: [{ role: 'user', content: question.prompt }], stream: false }),
      })
      exchange.status = response.status
      const text = await response.text()
      if (!response.ok) {
        exchange.answer = clip(text)
        return inconclusive(`the seller answered HTTP ${response.status}`)
      }
      body = JSON.parse(text)
    } catch (error) {
      exchange.error = (error as Error).message
      return inconclusive(`the request failed: ${(error as Error).message}`)
    }
    const answer = completionText(body)
    exchange.answer = clip(answer)
    exchange.check = checkAnswer(question, answer)
    if (!exchange.check.ok) {
      if (!exchange.check.stub) return inconclusive(exchange.check.reason)
      const reason = `stub answer: ${exchange.check.reason}`
      return { verdict: ACTIVITY_VERDICT.BAD, reason, transcript, evidence: transcriptEvidence(transcript) }
    }
    channel = await liveChannel(fetchFn, base, identityQuery, target.peerId)
    if (channel && channel.spent >= context.minProbeSpend) break
  }
  if (!channel) return inconclusive('the buyer reports no channel with the seller')
  transcript.channelId = channel.channelId
  if (channel.spent < context.minProbeSpend) {
    return inconclusive(`spent ${channel.spent} after ${maxRequests} request(s), below the minimum probe spend ${context.minProbeSpend}`)
  }

  let closed = false
  for (let attempt = 0; attempt < CLOSE_RETRY_LIMIT && !closed; attempt++) {
    const response = await fetchFn(`${base}/_antseed/channels/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peerId: target.peerId, identity: context.identity, channelId: channel.channelId }),
    }).catch((error: Error) => ({ ok: false, status: 0, json: async () => ({ error: error.message }) }) as unknown as Response)
    const result = await response.json().catch(() => null) as { result?: { status?: string; retryAfterMs?: number } } | null
    transcript.close = result
    closed = response.ok && result?.result?.status === 'closed'
    if (!closed) await sleep(Math.min(result?.result?.retryAfterMs ?? SETTLE_POLL_MS, 60_000))
  }
  if (!closed) return inconclusive('the seller did not close the channel cooperatively')

  const deadline = now() + (context.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS)
  let onChain: OnChainChannel | null = null
  while (now() <= deadline) {
    onChain = await context.readChannel(channel.channelId).catch(() => null)
    // Settled is what a probe needs; TimedOut is final too, so waiting longer changes nothing.
    if (onChain?.status === PROBE_CHANNEL_SETTLED_STATUS || onChain?.status === CHANNEL_TIMED_OUT_STATUS) break
    await sleep(SETTLE_POLL_MS)
  }
  if (!onChain || onChain.status !== PROBE_CHANNEL_SETTLED_STATUS) return inconclusive('the close did not reach the chain in time')
  if (getAddress(onChain.seller) !== getAddress(target.seller)) return inconclusive('the channel belongs to another seller')
  if (onChain.settled < context.minProbeSpend) return inconclusive(`settled ${onChain.settled}, below the minimum probe spend`)
  if (onChain.settledAt < context.epochStartTime) return inconclusive('the channel settled before the epoch began')
  const buyer = getAddress(await context.identitySigner.getAddress())
  if (getAddress(onChain.buyer) !== buyer) return inconclusive('the channel was not paid by the probe identity')

  const message = activityProbeMessageHash({
    chainId: context.chainId,
    quorumAddress: context.quorumAddress,
    epoch: context.epoch,
    auditor: context.auditor,
    agentId: target.agentId,
    channelId: channel.channelId,
  })
  const signature = await context.identitySigner.signMessage(getBytes(message))
  return {
    verdict: ACTIVITY_VERDICT.GOOD,
    channelId: channel.channelId,
    probeProof: encodeProbeProof(channel.channelId, signature),
    spent: onChain.settled,
    transcript,
  }
}

async function liveChannel(
  fetchFn: typeof fetch,
  base: string,
  identityQuery: string,
  peerId: string,
): Promise<{ channelId: string; spent: bigint } | null> {
  const response = await fetchFn(`${base}/_antseed/channels?${identityQuery}`).catch(() => null)
  if (!response?.ok) return null
  const body = await response.json().catch(() => null) as { channels?: Array<{ channelId: string; peerId: string; live?: boolean; cumulativeSigned?: string }> } | null
  const wanted = normalizePeerId(peerId)
  const entry = body?.channels?.find((candidate) => normalizePeerId(candidate.peerId) === wanted && candidate.live !== false)
  if (!entry) return null
  return { channelId: entry.channelId, spent: BigInt(entry.cumulativeSigned ?? '0') }
}

/** A peer id as the buyer may print it: any case, with or without `0x`. */
export function normalizePeerId(peerId: string | null | undefined): string {
  return (peerId ?? '').trim().toLowerCase().replace(/^0x/, '')
}
