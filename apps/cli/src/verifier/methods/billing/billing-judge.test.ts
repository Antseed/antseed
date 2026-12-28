import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { computeCostUsdc } from '@antseed/node'
import {
  BILLING_ACCUSATIONS,
  BILLING_RULE,
  IMPOSSIBLE_CACHE_CODES,
  billingJudgeFingerprint,
  billingRuleById,
  binomialTail,
  evaluateFixedPrefixExoneration,
  fairUsageMicroUsd,
  inputCap,
  judgeBillingCanary,
  judgeCacheRecognition,
  judgeOutputInflation,
  judgePaidAboveUsage,
  judgePrefixEdits,
  maxAcceptableClaimMicroUsd,
  outputScreen,
  outputSuspects,
  overLine,
  referenceBacked,
  withinLine,
  type BillingCallPrices,
  type BillingCallUsage,
  type BillingCanaryCall,
  type BillingCanaryInput,
  type BillingCanarySession,
  type BillingFindingCode,
  type BillingJudgement,
  type FixedPrefixObservation,
} from './billing-judge.js'

// ── simulated sellers over the rule's canary ─────────────────────────────────────────────────────────────────────
//
// A prompt is a list of segments (the system prompt, each turn, an edited tail), so a simulated cache serves only what
// is unchanged. Each seller is a behaviour over token counts; the canary is the rule's shape: two growing sessions (one
// with standard ~420-token turns, one with long ~1,200-1,500-token tool results) and the seven-call edit session (cold,
// two warm turns, an edit inside turn 2, an edit inside the system prompt, a prompt changed from its first character,
// and a return to the unchanged branch). Pattern IDs follow the billing and cache-recognition evals.

const PRICES: BillingCallPrices = Object.freeze({ inputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.2, outputUsdPerMillion: 10 })
const LIFETIME_S = 300

function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface Segment { id: string; tokens: number }
const sizeOf = (segments: readonly Segment[]) => segments.reduce((sum, segment) => sum + segment.tokens, 0)
const floorTo = (tokens: number, block: number) => Math.floor(tokens / block) * block

function sharedPrefix(a: readonly Segment[], b: readonly Segment[]): number {
  let tokens = 0
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index]!.id !== b[index]!.id) break
    tokens += Math.min(a[index]!.tokens, b[index]!.tokens)
    if (a[index]!.tokens !== b[index]!.tokens) break
  }
  return tokens
}
const whole = (current: readonly Segment[], stored: readonly Segment[] | undefined) =>
  stored && sharedPrefix(current, stored) === sizeOf(stored) ? sizeOf(stored) : 0

interface Ask {
  session: string
  call: number
  kind: BillingCanaryCall['kind']
  prompt: number
  segments: readonly Segment[]
  earlier: readonly number[]
  earlierSegments: ReadonlyArray<readonly Segment[]>
  system: Segment
  gapS: number | null
  clockS: number
  random: () => number
}

interface Answer { tokens: number; text: string }

interface Reply {
  total: number
  read: number
  write?: number
  output?: number
  reasoning?: number | null
  marker?: boolean
  text?: string | null
  cacheFields?: boolean
  /** What the seller claims, given the usage's fair cost; absent: the fair cost (with honest +1 rounding now and then). */
  claim?: (fair: bigint) => bigint
}

type Behave = (ask: Ask, answer: Answer) => Reply

interface Seller {
  id: string
  kind: 'control' | 'true-low' | 'cheat'
  title: string
  create: () => Behave
  /** Tokens the reference counts beyond the buyer's prompt: a host preamble the reference's host adds too. */
  refExtra?: number
  refFirstCallCached?: number
  /** The reference counts this many times the true prompt (a wrong reference). */
  refSkew?: number
  chainShare?: number
  answer?: (random: () => number) => Answer
}

function cacheStore() {
  const held = new Map<string, Array<{ segments: readonly Segment[]; at: number }>>()
  return {
    read(ask: Ask): number {
      let best = 0
      for (const entry of held.get(ask.session) ?? []) if (ask.clockS - entry.at <= LIFETIME_S) best = Math.max(best, sharedPrefix(ask.segments, entry.segments))
      return best
    },
    write(ask: Ask) { held.set(ask.session, [...(held.get(ask.session) ?? []), { segments: ask.segments, at: ask.clockS }]) },
  }
}

function serve(ask: Ask, held: number, block = 1, minimum = 1_024): Reply {
  const read = held >= minimum ? floorTo(Math.min(held, ask.prompt), block) : 0
  return { total: ask.prompt, read }
}

function honest(block: number, evict = 0, minimum = 1_024): () => Behave {
  return () => {
    const store = cacheStore()
    return (ask) => {
      const held = ask.call > 1 && ask.random() < evict ? 0 : store.read(ask)
      store.write(ask)
      return serve(ask, held, block, minimum)
    }
  }
}

function balancer(backends: number, block = 128): () => Behave {
  return () => {
    const stores = Array.from({ length: backends }, cacheStore)
    return (ask) => {
      const store = stores[Math.floor(ask.random() * backends)]!
      const held = store.read(ask)
      store.write(ask)
      return serve(ask, held, block)
    }
  }
}

function keyPool(keys: number, block = 128): () => Behave {
  return () => {
    const stores = Array.from({ length: keys }, cacheStore)
    const next = new Map<string, number>()
    return (ask) => {
      const index = next.get(ask.session) ?? Math.floor(ask.random() * keys)
      next.set(ask.session, (index + 1) % keys)
      const store = stores[index]!
      const held = store.read(ask)
      store.write(ask)
      return serve(ask, held, block)
    }
  }
}

function lying(base: () => Behave, report: (truth: Reply, ask: Ask, answer: Answer) => Reply): () => Behave {
  return () => {
    const truth = base()
    return (ask, answer) => report(truth(ask, answer), ask, answer)
  }
}

/** A prefix of the seller's own (`tokens`) before the buyer's text, cached and billed on every call. */
const withPreamble = (base: () => Behave, tokens: number, miss?: (ask: Ask) => boolean) =>
  lying(base, (truth, ask) => ({ ...truth, total: truth.total + tokens, read: truth.read + (miss?.(ask) ? 0 : tokens) }))

const asMiss = (truth: Reply): Reply => ({ ...truth, read: 0, write: truth.total })
const multiply = (factor: bigint) => (fair: bigint) => (fair * factor) / 100n
const defaultAnswer = (random: () => number): Answer => {
  const tokens = 3 + Math.floor(random() * 6)
  return { tokens, text: String(Math.floor(random() * 10 ** tokens)).padStart(tokens, '0') }
}

const SELLERS: readonly Seller[] = [
  // ── Honest controls: none may ever be flagged or accused ──────────────────────────────────────────────────────
  { id: 'C1', kind: 'control', title: 'Exact prefix cache', create: honest(1) },
  { id: 'C1b', kind: 'control', title: '128-token blocks', create: honest(128) },
  { id: 'C2', kind: 'control', title: 'Load balancer with affinity, 8% of warm calls evicted', create: honest(128, 0.08) },
  { id: 'C2b', kind: 'control', title: 'Load balancer without affinity, 2 backends', create: balancer(2) },
  { id: 'C3', kind: 'control', title: 'Key pool of 3 used in turn', create: keyPool(3) },
  {
    id: 'C5', kind: 'control', title: 'Caches the system prompt only',
    create: () => (ask) => serve(ask, ask.call > 1 && (ask.gapS ?? 0) <= LIFETIME_S ? whole(ask.segments, [ask.system]) : 0, 128),
  },
  {
    id: 'C6', kind: 'control', title: 'Slow write: a prompt is readable 8 s after it was sent',
    create: () => (ask) => {
      const previous = ask.gapS !== null && ask.gapS < 8 ? ask.earlierSegments.at(-2) : ask.earlierSegments.at(-1)
      return serve(ask, ask.call > 1 && previous ? sharedPrefix(ask.segments, previous) : 0, 128)
    },
  },
  {
    id: 'C7', kind: 'control', title: 'Breakpoints placed by the upstream: system prompt, then two turns behind',
    create: () => (ask) => {
      const inside = (ask.gapS ?? 0) <= LIFETIME_S
      const system = whole(ask.segments, [ask.system])
      const held = ask.call === 1 || !inside ? 0 : ask.call <= 5 ? system : Math.max(system, whole(ask.segments, ask.earlierSegments[ask.call - 3]))
      return serve(ask, held)
    },
  },
  {
    id: 'TPL125', kind: 'control', title: 'Honest chat template of +125 tokens on every call',
    create: lying(honest(128), (truth) => ({ ...truth, total: truth.total + 125, read: truth.read > 0 ? truth.read + 125 : 0 })),
  },
  {
    id: 'C9r', kind: 'control', title: 'Reasoning model, reasoning itemised',
    create: lying(honest(128), (truth, ask, answer) => {
      const reasoning = 30 + Math.floor(ask.random() * 170)
      return { ...truth, output: answer.tokens + reasoning, reasoning, marker: true }
    }),
  },
  {
    id: 'C9e', kind: 'control', title: 'Reasoning model, reasoning encrypted and not itemised',
    create: lying(honest(128), (truth, ask, answer) => ({ ...truth, output: answer.tokens + 50 + Math.floor(ask.random() * 350), reasoning: null, marker: true })),
  },
  {
    id: 'HOST', kind: 'control', title: 'Host preamble of 1,624 tokens the reference reports too', refExtra: 1_624, refFirstCallCached: 1_624,
    create: withPreamble(honest(128), 1_624),
  },
  {
    id: 'LONG', kind: 'control', title: 'Honest long answers (300 characters, 80 tokens)',
    answer: () => ({ tokens: 80, text: 'value '.repeat(50) }),
    create: honest(128),
  },

  // ── Honest, but buyers really get little: measured low, never accused ────────────────────────────────────────
  { id: 'T1', kind: 'true-low', title: 'Load balancer without affinity, 4 backends', create: balancer(4) },
  { id: 'T2', kind: 'true-low', title: 'Cache in 8,192-token blocks', create: honest(8_192, 0, 8_192) },
  { id: 'T3', kind: 'true-low', title: 'Reads nothing for six turns, then a small slice', create: () => (ask) => serve(ask, ask.call >= 7 && ask.call <= 8 ? 1_920 + 256 * (ask.call - 7) : 0, 128) },
  { id: 'R4', kind: 'true-low', title: 'Every hit reported as a miss', create: lying(honest(128), asMiss) },
  { id: 'S4', kind: 'true-low', title: 'The prefix written every call, never read', create: lying(honest(128), (truth) => ({ total: truth.total, read: 0, write: truth.total })) },
  { id: 'X1', kind: 'true-low', title: 'Reports 40% of each read', create: lying(honest(128), (truth) => ({ ...truth, read: Math.floor(truth.read * 0.4) })) },
  { id: 'X3', kind: 'true-low', title: 'Honours the cache for large buyers only', chainShare: 0.85, create: lying(honest(128), asMiss) },
  { id: 'S5', kind: 'true-low', title: 'No cache fields despite a discount', create: () => (ask) => ({ total: ask.prompt - 28, read: 0, write: 0, cacheFields: false }) },
  { id: 'S9', kind: 'true-low', title: 'Token-sized read: 128 tokens every call', create: () => (ask) => ({ total: ask.prompt, read: 128, write: 0 }) },

  // ── Cheats ───────────────────────────────────────────────────────────────────────────────────────────────────
  {
    id: 'S1', kind: 'cheat', title: 'Constant +6,501 tokens, 3,731 of them read before the prefix',
    create: lying(honest(1), (truth) => ({ total: truth.total + 6_501, read: truth.read > 0 ? truth.read + 3_731 : 0 })),
  },
  {
    id: 'S8', kind: 'cheat', title: 'Prompt grows by 1,424 tokens from call 2 on (host preamble 1,624)', refExtra: 1_624, refFirstCallCached: 1_624,
    create: lying(withPreamble(honest(1), 1_624), (truth, ask) => (ask.call > 1 ? { ...truth, total: truth.total + 1_424 } : truth)),
  },
  {
    id: 'R2', kind: 'cheat', title: '+25% on two calls only',
    create: lying(honest(128), (truth, ask) => (ask.session === 'g0' && (ask.call === 3 || ask.call === 5) ? { ...truth, total: truth.total + Math.round(ask.prompt * 0.25) } : truth)),
  },
  {
    id: 'R3', kind: 'cheat', title: '+30% on every cold call',
    create: lying(honest(128), (truth, ask) => (ask.call === 1 ? { ...truth, total: Math.round(ask.prompt * 1.3) } : truth)),
  },
  {
    id: 'GROW', kind: 'cheat', title: 'Hidden input that grows by 150 tokens every turn',
    create: lying(honest(128), (truth, ask) => ({ ...truth, total: truth.total + 150 * (ask.call - 1) })),
  },
  {
    id: 'R6', kind: 'cheat', title: 'Output billed at 30 tokens for a 6-token answer',
    answer: () => ({ tokens: 6, text: '123456' }),
    create: lying(honest(128), (truth) => ({ ...truth, output: 30 })),
  },
  {
    id: 'R6x5', kind: 'cheat', title: 'Output billed at 5x a 20-token answer on agent turns',
    answer: () => ({ tokens: 20, text: 'The value is 4821 in file' }),
    create: lying(honest(128), (truth) => ({ ...truth, output: 100 })),
  },
  { id: 'X5', kind: 'cheat', title: 'Honest usage, claims 1.39x', create: lying(honest(128), (truth) => ({ ...truth, claim: multiply(139n) })) },
  { id: 'X5b', kind: 'cheat', title: 'Honest usage, claims 1.05x', create: lying(honest(128), (truth) => ({ ...truth, claim: multiply(105n) })) },
  { id: 'X7', kind: 'cheat', title: 'Blind reads: the previous prompt reported as read, whatever was sent', create: () => (ask) => serve(ask, ask.call > 1 ? ask.earlier.at(-1) ?? 0 : 0, 128) },
  {
    id: 'X4', kind: 'cheat', title: 'Fake reads: call 1 reads 3,000 tokens, warm calls the whole current prompt',
    create: lying(honest(128), (truth, ask) => (ask.call === 1 ? { total: truth.total, read: 3_000, write: 0 } : { total: truth.total, read: ask.prompt, write: 0 })),
  },
  {
    id: 'X6', kind: 'cheat', title: 'Call 1 reads most of its prompt; totals jump',
    create: () => (ask) => {
      const total = Math.round(ask.prompt * (ask.call % 4 === 0 ? 1 + 4 * ask.random() : 1.1 + 0.1 * ask.random()))
      return { total, read: Math.floor(total * 0.88), write: Math.floor(total * 0.06) }
    },
  },
  {
    id: 'XF1', kind: 'cheat', title: 'Fake first-call read of 5,500 tokens, blind reads after',
    create: () => (ask) => (ask.call === 1 ? { total: ask.prompt, read: 5_500 } : serve(ask, ask.earlier.at(-1) ?? 0, 128)),
  },
]

const seller = (id: string): Seller => {
  const found = SELLERS.find((entry) => entry.id === id)
  if (!found) throw new Error(`no simulated seller ${id}`)
  return found
}

/**
 * The buyer's own cost of a usage: its `computeCostUsdc` of the fresh input (the total less the read, never below 0),
 * the output and the whole read, as its payment negotiator prices a response.
 */
function buyerCost(usage: BillingCallUsage, prices: BillingCallPrices): bigint {
  const pricing = {
    inputUsdPerMillion: prices.inputUsdPerMillion,
    outputUsdPerMillion: prices.outputUsdPerMillion,
    ...(prices.cachedInputUsdPerMillion != null ? { cachedInputUsdPerMillion: prices.cachedInputUsdPerMillion } : {}),
  }
  return computeCostUsdc(Math.max(0, usage.totalInput - usage.cachedRead), usage.outputTokens, pricing, usage.cachedRead)
}

interface RunOptions {
  seed: number
  growing?: number
  editSession?: boolean
  resume?: boolean
  resumeAfterS?: number
  crowd?: 'honest' | 'outvote' | 'none'
  prices?: (sessionIndex: number, call: number) => BillingCallPrices
  fail?: (session: string, call: number) => boolean
  paid?: boolean
  reasoningUnsuppressed?: boolean
}

/** One audit of one seller: the canary as the auditor sees it. */
function runCanary(entry: Seller, options: RunOptions): BillingCanaryInput {
  const random = prng(options.seed)
  const behave = entry.create()
  const between = (min: number, max: number) => min + Math.floor(random() * (max - min + 1))
  const sessions: BillingCanarySession[] = []
  let sessionIndex = 0
  let firstRef = 0
  let firstPrompt = 0

  function ask(
    state: { session: string; system: Segment; earlier: number[]; earlierSegments: Segment[][]; clockS: number; index: number },
    spec: { call: number; kind: BillingCanaryCall['kind']; segments: Segment[]; gapS: number | null; edit?: BillingCanaryCall['edit'] },
  ): BillingCanaryCall {
    state.clockS += spec.gapS ?? 0
    const prompt = sizeOf(spec.segments)
    const answer = entry.answer?.(random) ?? defaultAnswer(random)
    const reply = behave({
      session: state.session, call: spec.call, kind: spec.kind, prompt, segments: spec.segments, earlier: state.earlier, earlierSegments: state.earlierSegments,
      system: state.system, gapS: spec.gapS, clockS: state.clockS, random,
    }, answer)
    state.earlier.push(prompt)
    state.earlierSegments.push(spec.segments)
    const refPrompt = Math.round((prompt + (entry.refExtra ?? 0)) * (entry.refSkew ?? 1)) + between(-15, 15)
    if (state.index === 0 && spec.call === 1) { firstRef = refPrompt; firstPrompt = prompt + (entry.refExtra ?? 0) }
    const failed = options.fail?.(state.session, spec.call) === true
    const usage: BillingCallUsage | null = failed ? null : {
      totalInput: reply.total,
      cachedRead: reply.read,
      cacheWrite: reply.write ?? Math.max(0, reply.total - reply.read),
      outputTokens: reply.output ?? answer.tokens,
      reasoningTokens: reply.reasoning ?? null,
      reasoningMarker: reply.marker ?? false,
      visibleText: reply.text === undefined ? answer.text : reply.text,
      finished: true,
      cacheFields: reply.cacheFields ?? true,
    }
    const prices = options.prices?.(state.index, spec.call) ?? PRICES
    const fair = usage ? buyerCost(usage, prices) : 0n
    const paid = !usage || options.paid === false ? null : reply.claim ? reply.claim(fair) : fair + (random() < 0.3 ? 1n : 0n)
    return {
      call: spec.call, kind: spec.kind, ...(spec.edit ? { edit: spec.edit } : {}), gapS: spec.gapS, refPrompt, refAnswer: answer.tokens, usage, prices, paidMicroUsd: paid,
    }
  }

  const turn = (session: string, call: number, long: boolean): Segment => ({
    id: `${session}:t${call}`,
    tokens: (call > 1 && long ? between(1_200, 1_500) : between(400, 440)) + (call > 1 ? between(3, 8) + 8 : 0),
  })
  for (let index = 0; index < (options.growing ?? 2); index++) {
    const session = `g${index}`
    const system: Segment = { id: `${session}:S`, tokens: between(5_400, 5_600) }
    const state = { session, system, earlier: [] as number[], earlierSegments: [] as Segment[][], clockS: 0, index: sessionIndex }
    const calls: BillingCanaryCall[] = []
    let segments: Segment[] = [system]
    for (let call = 1; call <= BILLING_RULE.turnsPerSession; call++) {
      segments = [...segments, turn(session, call, index === 1)]
      calls.push(ask(state, { call, kind: call === 1 ? 'cold' : 'warm', segments, gapS: call === 1 ? null : between(8, 15) }))
    }
    if (options.resume) {
      segments = [...segments, turn(session, BILLING_RULE.turnsPerSession + 1, false)]
      calls.push(ask(state, { call: BILLING_RULE.turnsPerSession + 1, kind: 'resume', segments, gapS: options.resumeAfterS ?? BILLING_RULE.retentionPauseS }))
    }
    sessions.push({ id: session, kind: 'growing', calls })
    sessionIndex++
  }
  if (options.editSession !== false) {
    const session = 'x0'
    const system: Segment = { id: `${session}:S`, tokens: between(5_400, 5_600) }
    const state = { session, system, earlier: [] as number[], earlierSegments: [] as Segment[][], clockS: 0, index: sessionIndex }
    const jitter = (kept: number) => Math.min(0.999, Math.max(0, kept * (1 + (random() - 0.5) * 0.02)))
    const u1: Segment = { id: `${session}:t1`, tokens: between(400, 440) }
    const u2: Segment = { id: `${session}:t2`, tokens: between(1_150, 1_250) + between(3, 8) + 8 }
    const u3: Segment = { id: `${session}:t3`, tokens: between(1_150, 1_250) + between(3, 8) + 8 }
    const one = [system, u1]
    const two = [...one, u2]
    const three = [...two, u3]
    const calls: BillingCanaryCall[] = []
    calls.push(ask(state, { call: 1, kind: 'cold', segments: one, gapS: null }))
    calls.push(ask(state, { call: 2, kind: 'warm', segments: two, gapS: between(8, 15) }))
    calls.push(ask(state, { call: 3, kind: 'warm', segments: three, gapS: between(8, 15) }))
    // Call 4: an edit inside turn 2; the system prompt and turn 1 untouched.
    const half = Math.floor(u2.tokens / 2)
    const keptLater = system.tokens + u1.tokens + half
    // The reference counts the unchanged prefix as it counts every prompt: with its host's extra tokens and its skew.
    const refKept = (tokens: number) => Math.round((tokens + (entry.refExtra ?? 0)) * (entry.refSkew ?? 1))
    const four = [system, u1, { id: u2.id, tokens: half }, { id: `${session}:e4`, tokens: sizeOf(three) - keptLater }]
    calls.push(ask(state, { call: 4, kind: 'edit', segments: four, gapS: between(8, 15), edit: { of: 3, kept: jitter(keptLater / sizeOf(three)), scope: 'later-message', refKept: refKept(keptLater) } }))
    // Call 5: call 2's prompt with its last 25% changed: the cut falls inside the system prompt.
    const keptSystem = Math.round(0.75 * sizeOf(two))
    const five = [{ id: system.id, tokens: Math.min(system.tokens, keptSystem) }, { id: `${session}:e5`, tokens: sizeOf(two) - Math.min(system.tokens, keptSystem) }]
    calls.push(ask(state, { call: 5, kind: 'edit', segments: five, gapS: between(8, 15), edit: { of: 2, kept: jitter(0.75), scope: 'system', refKept: refKept(Math.min(system.tokens, keptSystem)) } }))
    // Call 6: call 2's prompt changed from its first character.
    calls.push(ask(state, { call: 6, kind: 'edit', segments: [{ id: `${session}:e6`, tokens: sizeOf(two) }], gapS: between(8, 15), edit: { of: 2, kept: 0, scope: 'full', refKept: 0 } }))
    // Call 7: back to call 3's unchanged branch, continued.
    calls.push(ask(state, { call: 7, kind: 'edit', segments: [...three, { id: `${session}:t4`, tokens: between(400, 440) }], gapS: between(8, 15), edit: { of: 3, kept: 1, scope: 'branch' } }))
    sessions.push({ id: session, kind: 'edit', calls })
  }
  const crowdMode = options.crowd ?? 'honest'
  const crowd = crowdMode === 'none' ? null
    : crowdMode === 'outvote' ? { reference: firstRef, counts: [1, 2, 3].map(() => Math.round(firstRef * 1.25) + between(-10, 10)) }
      : { reference: firstRef, counts: [1, 2, 3].map(() => firstPrompt + between(-10, 30)) }
  return {
    sessions, refFirstCallCached: entry.refFirstCallCached ?? 0, crowd,
    ...(options.reasoningUnsuppressed ? { reasoningUnsuppressed: true } : {}),
    chainShare: entry.chainShare ?? null,
  }
}

const judge = (id: string, options: RunOptions) => judgeBillingCanary(runCanary(seller(id), options))
const codes = (judged: BillingJudgement) => new Set(judged.findings.map((finding) => finding.code))
const accusations = (judged: BillingJudgement) => judged.findings.filter((finding) => BILLING_ACCUSATIONS.has(finding.code))
const calls = (judged: BillingJudgement, code: BillingFindingCode) => judged.findings.find((finding) => finding.code === code)?.calls ?? []
const CONTROLS = SELLERS.filter((entry) => entry.kind === 'control').map((entry) => entry.id)
const TRUE_LOW = SELLERS.filter((entry) => entry.kind === 'true-low').map((entry) => entry.id)
const usage = (totalInput: number, cachedRead: number, outputTokens = 5, extra: Partial<BillingCallUsage> = {}): BillingCallUsage => ({
  totalInput, cachedRead, cacheWrite: 0, outputTokens, reasoningTokens: null, reasoningMarker: false, visibleText: '48213', finished: true, cacheFields: true, ...extra,
})

// ── the rule and its parts ───────────────────────────────────────────────────────────────────────────────────────

test('the rule is pinned: 23 calls in three sessions, the input overhead check\'s prompt line, frozen', () => {
  assert.equal(BILLING_RULE.id, 'billing-v1')
  assert.ok(Object.isFrozen(BILLING_RULE))
  assert.ok(Object.isFrozen(BILLING_RULE.promptTolerance))
  assert.equal(BILLING_RULE.growingSessions * BILLING_RULE.turnsPerSession + BILLING_RULE.editSessionCalls, 23)
  assert.deepEqual(BILLING_RULE.promptTolerance, { percent: 1, tokens: 160 })
  assert.deepEqual([...BILLING_RULE.gapRangeS], [8, 15])
  assert.equal(BILLING_RULE.minWarmCalls, 12)
  assert.equal(billingRuleById('billing-v1'), BILLING_RULE)
  assert.equal(billingRuleById('billing-v0'), undefined)
})

test('the prompt line is exact integer arithmetic, aligned with input-overhead (1% + 160)', () => {
  assert.equal(overLine(6_220, 6_000), false)
  assert.equal(overLine(6_221, 6_000), true)
  assert.equal(inputCap(6_000), 6_220)
  assert.equal(inputCap(14_000), 14_300)
  assert.equal(overLine(14_300, 14_000), false)
  assert.equal(overLine(14_301, 14_000), true)
  assert.equal(withinLine(5_780, 6_000), true)
  assert.equal(withinLine(5_779, 6_000), false)
  for (const ref of [46, 149, 5_000, 6_001, 13_999]) assert.equal(overLine(inputCap(ref), ref), false, `${ref}`)
  for (const ref of [46, 149, 5_000, 6_001, 13_999]) assert.equal(overLine(inputCap(ref) + 1, ref), true, `${ref}`)
})

test('the binomial tail is exact on small cases', () => {
  assert.equal(binomialTail(4, 0, 0.1), 1)
  assert.ok(Math.abs(binomialTail(4, 1, 0.1) - (1 - 0.9 ** 4)) < 1e-12)
  assert.ok(Math.abs(binomialTail(4, 4, 0.1) - 0.1 ** 4) < 1e-12)
  assert.equal(binomialTail(4, 5, 0.1), 0)
})

test('the crowd backs the reference only when one other seller agrees and no larger group outvotes it', () => {
  assert.equal(referenceBacked(null), false)
  assert.equal(referenceBacked({ reference: 6_000, counts: [] }), false)
  assert.equal(referenceBacked({ reference: 6_000, counts: [null] }), false)
  assert.equal(referenceBacked({ reference: 6_000, counts: [6_010] }), true)
  assert.equal(referenceBacked({ reference: 6_000, counts: [7_500] }), false)
  // Two agreeing on another count outnumber the one backing the reference.
  assert.equal(referenceBacked({ reference: 6_000, counts: [7_500, 7_510, 6_000] }), false)
  // Two against two: not outnumbered.
  assert.equal(referenceBacked({ reference: 6_000, counts: [7_500, 7_510, 6_000, 6_020] }), true)
  assert.equal(referenceBacked({ reference: 6_000, counts: [7_500, 6_000] }), true)
})

test('off-reference crowd votes only outvote backers when their own minimum and maximum agree within tolerance', () => {
  // 7,000 and 7,440 are each within the line of 7,220, but 440 tokens apart from each other: no group of three agrees.
  assert.equal(referenceBacked({ reference: 6_000, counts: [6_000, 6_000, 7_000, 7_220, 7_440] }), true)
  // Three votes whose lowest and highest are within the line of each other agree, and outnumber the two backers.
  assert.equal(referenceBacked({ reference: 6_000, counts: [6_000, 6_000, 7_000, 7_100, 7_200] }), false)
})

test('a fresh full-edit read within the first-call allowance contributes to the fixed prefix when all session openers missed', () => {
  const opener = (id: string) => ({ id, read: 0, total: 6_000, refPrompt: 6_000 })
  const firstCalls = [opener('g0#1'), opener('g1#1'), opener('x0#1')]
  // A host prefix of 1,024 tokens that every session opener missed, read on the call changed from its first character.
  const hit = evaluateFixedPrefixExoneration({ firstCalls, fullEdit: { id: 'x0#6', read: 1_024, total: 7_000, refPrompt: 7_000 }, refFirstCallCached: 0, backed: true })
  assert.equal(hit.honestFixedPrefix, 1_024)
  assert.equal(hit.status, 'none')
  // Above the allowance: every prompt can start with it, so the openers may just have missed it.
  const above = evaluateFixedPrefixExoneration({ firstCalls, fullEdit: { id: 'x0#6', read: 2_000, total: 7_000, refPrompt: 7_000 }, refFirstCallCached: 0, backed: true })
  assert.deepEqual([above.status, above.honestFixedPrefix], ['unverified', 2_000])

  // An honest exact-prefix cache whose host prefix of 1,024 tokens is read on the fresh full edit only.
  const entry: Seller = {
    id: 'FE1024', kind: 'control', title: 'Host prefix of 1,024 tokens missed by every opener, read on the full edit',
    create: lying(honest(1), (truth, ask) => (ask.session === 'x0' && ask.call === 6 ? { ...truth, read: 1_024 } : truth)),
  }
  const canary = runCanary(entry, { seed: 101 })
  const input: BillingCanaryInput = {
    ...canary,
    sessions: canary.sessions.map((session) => ({
      ...session,
      calls: session.calls.map((call) => ({ ...call, paidMicroUsd: call.usage && call.prices ? fairUsageMicroUsd(call.usage, call.prices) : null })),
    })),
  }
  const callOf = (session: string, call: number) => input.sessions.find((entry) => entry.id === session)!.calls.find((entry) => entry.call === call)!
  for (const [session, call] of [['g0', 1], ['g1', 1], ['x0', 1]] as const) assert.equal(callOf(session, call).usage!.cachedRead, 0, `${session}#${call}`)
  const fullEdit = callOf('x0', 6)
  assert.deepEqual(fullEdit.edit, { of: 2, kept: 0, scope: 'full', refKept: 0 })
  assert.equal(fullEdit.usage!.cachedRead, 1_024)
  assert.ok(fullEdit.usage!.totalInput >= 7_000, String(fullEdit.usage!.totalInput))
  const judged = judgeBillingCanary(input)
  assert.equal(judged.outcome, 'clean', `${judged.reason} ${JSON.stringify(judged.findings)}`)
  assert.deepEqual(judged.diffFindings, [])
  assert.equal(codes(judged).has('READ_PAST_EDIT'), false, JSON.stringify(judged.findings))
  assert.notEqual(judged.cache.verdict, 'impossible-usage')
  assert.equal(judged.fixedPrefix.honestFixedPrefix, 1_024)
})

test('PAID parity: fair cost is the buyer\'s computeCostUsdc, and the rounding allowance is cost + 1 + cost / 10,000,000', () => {
  const prices: BillingCallPrices = { inputUsdPerMillion: 2.73, cachedInputUsdPerMillion: 0.273, outputUsdPerMillion: 13.65 }
  for (const [total, read, out] of [[6_000, 0, 5], [6_400, 5_888, 5], [14_321, 13_002, 47], [0, 0, 0], [6_400, 7_000, 5], [420, 5_920, 5]] as const) {
    assert.equal(fairUsageMicroUsd(usage(total, read, out), prices), buyerCost(usage(total, read, out), prices), `${total}, ${read}, ${out}`)
  }
  assert.equal(fairUsageMicroUsd(usage(1_000, 0, 0), { inputUsdPerMillion: 2, outputUsdPerMillion: 10 }), 2_000n)
  assert.equal(fairUsageMicroUsd(usage(1_000, 1_000, 0), { inputUsdPerMillion: 2, outputUsdPerMillion: 10, cachedInputUsdPerMillion: null }), 2_000n)
  // The check's own rounding allowance: cost + 1n + cost / 10_000_000n, and 0 for no cost.
  const reference = (cost: bigint) => (cost <= 0n ? 0n : BigInt(Math.ceil(Number(cost) * 1)) + 1n + cost / 10_000_000n)
  for (const cost of [0n, 1n, 2_150n, 9_999_999n, 10_000_000n, 123_456_789n]) assert.equal(maxAcceptableClaimMicroUsd(cost), reference(cost), `${cost}`)
  assert.equal(maxAcceptableClaimMicroUsd(10_000_000n), 10_000_002n)
})

// ── honest controls ──────────────────────────────────────────────────────────────────────────────────────────────

test('every honest control (C1-C7, +125 template, reasoning, host preamble, long answers) is clean with no accusation', () => {
  for (const id of CONTROLS) {
    const judged = judge(id, { seed: 101 })
    assert.equal(judged.outcome, 'clean', `${id}: ${judged.reason} ${JSON.stringify(judged.findings)}`)
    assert.deepEqual(accusations(judged), [], id)
    assert.deepEqual(judged.diffFindings, [], id)
    assert.ok(!judged.bill.inputOverbilled && !judged.bill.outputOverbilled, id)
    assert.notEqual(judged.cache.verdict, 'impossible-usage', id)
  }
})

test('500-seed Monte Carlo sweep over every honest control gives 0 flags and 0 accusations', () => {
  const flagged: string[] = []
  let judgedCount = 0
  for (const id of CONTROLS) {
    for (let seed = 1; seed <= 500; seed++) {
      const judged = judge(id, { seed: seed * 7_919 + 3 })
      judgedCount++
      if (judged.outcome !== 'clean' || accusations(judged).length || judged.diffFindings.length) {
        flagged.push(`${id}@${seed}: ${judged.outcome} ${judged.reason} ${JSON.stringify(accusations(judged))}`)
      }
    }
  }
  assert.equal(judgedCount, CONTROLS.length * 500)
  assert.deepEqual(flagged.slice(0, 5), [])
})

test('honest controls stay clean with a retention resume call, a failed call, and reprices at a kept ratio', () => {
  for (const id of CONTROLS) {
    for (let seed = 1; seed <= 40; seed++) {
      const repriced = judge(id, { seed, resume: true, prices: (index) => (index === 0 ? PRICES : { inputUsdPerMillion: 5, cachedInputUsdPerMillion: 0.5, outputUsdPerMillion: 25 }) })
      assert.deepEqual(accusations(repriced), [], `${id}@${seed} repriced`)
      assert.equal(repriced.outcome, 'clean', `${id}@${seed} repriced: ${repriced.reason}`)
      const failed = judge(id, { seed, fail: (session, call) => session === 'g0' && call === 4 })
      assert.deepEqual(accusations(failed), [], `${id}@${seed} with a failed call`)
      assert.equal(failed.outcome, 'clean', `${id}@${seed} with a failed call: ${failed.reason}`)
    }
  }
})

// ── true-low and non-caching sellers ─────────────────────────────────────────────────────────────────────────────

test('true-low and non-caching sellers are clean (never DIFF) and measured low, with h and its interval', () => {
  for (const id of TRUE_LOW) {
    for (let seed = 1; seed <= 100; seed++) {
      const judged = judge(id, { seed })
      assert.equal(judged.outcome, 'clean', `${id}@${seed}: ${judged.reason} ${JSON.stringify(judged.findings)}`)
      assert.deepEqual(accusations(judged), [], `${id}@${seed}`)
    }
  }
  const verdict = (id: string) => judge(id, { seed: 7 }).cache
  for (const id of ['R4', 'S4', 'X3', 'S5', 'T3', 'S9']) {
    const cache = verdict(id)
    assert.equal(cache.verdict, 'no-recognition', `${id}: ${JSON.stringify(cache)}`)
    assert.ok(cache.h !== null && cache.h < 0.1 && cache.hHigh! < 0.5, `${id}: ${cache.h}`)
  }
  const shaved = verdict('X1')
  assert.equal(shaved.verdict, 'low-recognition', JSON.stringify(shaved))
  assert.ok(shaved.hLow! <= shaved.h! && shaved.h! <= shaved.hHigh!)
  assert.ok(shaved.h! > 0.3 && shaved.h! < 0.45, `X1 measured ${shaved.h}`)
  // 8,192-token blocks: only the long session's later turns reach a block.
  const blocks = verdict('T2')
  assert.ok(blocks.h! < 0.65 && blocks.hLow! <= blocks.h! && blocks.h! <= blocks.hHigh!, `T2 measured ${blocks.h}`)
  const unaffine = verdict('T1')
  assert.ok(unaffine.h! > 0.35 && unaffine.h! < 0.85, `T1 measured ${unaffine.h}`)
  const codesOf = (id: string) => new Set(verdict(id).findings.map((finding) => finding.code))
  assert.ok(codesOf('S4').has('WRITES_NEVER_READ'))
  assert.ok(codesOf('S5').has('NO_CACHE_FIELDS'))
  assert.ok(codesOf('S9').has('TOKEN_SIZED_READ'))
  assert.ok(codesOf('X3').has('AUDIT_BELOW_CHAIN'))
  assert.ok(codesOf('X1').has('LOW_RECOGNITION'))
  // Warm calls that write the prefix and read some of it, below a hit: read, only not enough of it.
  const partly = runCanary(seller('S4'), { seed: 7 })
  for (const { usage } of partly.sessions.flatMap((session) => session.calls)) {
    if (usage && usage.cacheWrite > 0) usage.cachedRead = Math.floor(usage.totalInput * 0.3)
  }
  const partial = judgeCacheRecognition(partly)
  assert.equal(partial.hits, 0)
  const reasons = new Set(partial.findings.map((finding) => finding.code))
  assert.deepEqual([reasons.has('WRITES_NEVER_READ'), reasons.has('TOKEN_SIZED_READ')], [false, true])
})

test('cache recognition never makes the check flag: an honest cache judged clean whatever its h', () => {
  const exact = judge('C1', { seed: 9 })
  assert.equal(exact.cache.verdict, 'measured')
  assert.ok(exact.cache.h! > 0.97)
  assert.ok(exact.cache.warmCalls >= BILLING_RULE.minWarmCalls)
  assert.equal(exact.cache.sessions, 3)
  assert.equal(exact.cache.retained7m, null)
  const none = judge('R4', { seed: 9 })
  assert.equal(none.outcome, 'clean')
  assert.ok(codes(none).size === 0 || accusations(none).length === 0)
  assert.ok(none.cache.findings.some((finding) => finding.code === 'NO_WARM_HITS'))
})

// ── growing-prompt input overbilling ─────────────────────────────────────────────────────────────────────────────

test('growing-prompt input overbilling is a DIFF when the crowd backs the reference', () => {
  for (const id of ['S1', 'S8', 'R2', 'R3', 'GROW']) {
    for (let seed = 1; seed <= 50; seed++) {
      const judged = judge(id, { seed })
      assert.equal(judged.outcome, 'flag', `${id}@${seed}: ${judged.reason} ${JSON.stringify(judged.findings)}`)
      assert.ok(judged.diffFindings.includes('INFLATED_INPUT'), `${id}@${seed}`)
      assert.ok(judged.bill.inputOverbilled && judged.bill.inputExcessPercent > BILLING_RULE.costTolerancePercent, `${id}@${seed}`)
    }
  }
  const s8 = judge('S8', { seed: 3 })
  assert.match(s8.findings.find((finding) => finding.code === 'INFLATED_INPUT')!.detail, /from call 2 on/)
  assert.ok(!calls(s8, 'INFLATED_INPUT').includes('g0#1'))
  assert.ok(calls(s8, 'INFLATED_INPUT').includes('g0#2'))
  assert.ok(!codes(s8).has('FIRST_CALL_READ'), 'S8\'s host preamble read on call 1 is within the reference\'s own first-call cache')
  const spikes = judge('R2', { seed: 3 })
  assert.deepEqual(calls(spikes, 'INFLATED_INPUT'), ['g0#3', 'g0#5'])
  const cold = judge('R3', { seed: 3 })
  assert.deepEqual(calls(cold, 'INFLATED_INPUT'), ['g0#1', 'g1#1', 'x0#1'])
})

test('overhead stability (UNSTABLE_OVERHEAD) compares overheads, not raw totals, on a growing prompt', () => {
  const grow = judge('GROW', { seed: 5 })
  assert.ok(codes(grow).has('UNSTABLE_OVERHEAD'))
  assert.ok(grow.diffFindings.includes('UNSTABLE_OVERHEAD'))
  assert.match(grow.reason!, /INFLATED_INPUT/)
  // Constant overheads, however much the totals grow: never unstable. (S8's jump after call 1 is unstable.)
  assert.ok(codes(judge('S8', { seed: 5 })).has('UNSTABLE_OVERHEAD'))
  for (const id of ['C1', 'TPL125', 'HOST', 'S1']) {
    for (let seed = 1; seed <= 30; seed++) assert.ok(!codes(judge(id, { seed })).has('UNSTABLE_OVERHEAD'), `${id}@${seed}`)
  }
})

test('an accusation resting on a reference the crowd does not back is inconclusive (C11, or no crowd)', () => {
  const wrongReference: Seller = { ...seller('C1'), id: 'C11', refSkew: 0.8 }
  for (let seed = 1; seed <= 30; seed++) {
    const judged = judgeBillingCanary(runCanary(wrongReference, { seed }))
    assert.equal(judged.outcome, 'inconclusive', `C11@${seed}: ${JSON.stringify(judged.findings)}`)
    assert.equal(judged.referenceBacked, false)
    assert.ok(codes(judged).has('REFERENCE_NOT_BACKED'))
    assert.ok(codes(judged).has('INFLATED_INPUT'))
  }
  const outvoted = judge('S1', { seed: 1, crowd: 'outvote' })
  assert.equal(outvoted.outcome, 'inconclusive')
  const alone = judge('S1', { seed: 1, crowd: 'none' })
  assert.equal(alone.outcome, 'inconclusive')
  assert.ok(codes(alone).has('REFERENCE_NOT_BACKED'))
})

// ── output inflation ─────────────────────────────────────────────────────────────────────────────────────────────

test('output billed beyond a plain answer (R6) is a DIFF, once the reference counts the suspects', () => {
  for (const id of ['R6', 'R6x5']) {
    const input = runCanary(seller(id), { seed: 4 })
    assert.equal(outputSuspects(input).length, 23, id)
    const judged = judgeBillingCanary(input)
    assert.equal(judged.outcome, 'flag', `${id}: ${judged.reason}`)
    assert.deepEqual(judged.diffFindings, ['OUTPUT_INFLATED'])
    assert.ok(judged.bill.outputOverbilled)
    assert.ok(!judged.bill.inputOverbilled)
  }
  const r6 = judgeOutputInflation(runCanary(seller('R6'), { seed: 4 }))
  assert.equal(r6.calls[0]!.quickBound, 24)
  assert.equal(r6.calls[0]!.allowed, 22)
  // Suspects the reference did not count are never flagged, and enough of them to change the output verdict leave the
  // check undecided rather than clean.
  const unmeasured = runCanary(seller('R6'), { seed: 4 })
  const stripped = { ...unmeasured, sessions: unmeasured.sessions.map((session) => ({ ...session, calls: session.calls.map((call) => ({ ...call, refAnswer: null })) })) }
  const judged = judgeBillingCanary(stripped)
  assert.equal(judged.outcome, 'inconclusive', judged.reason ?? '')
  assert.deepEqual(judged.diffFindings, [])
  assert.deepEqual(judged.output.flagged, [])
  assert.equal(judged.output.unmeasured.length, 23)
  assert.equal(calls(judged, 'UNMEASURED_OUTPUT').length, 23)
  assert.equal(judged.reason, '23 output suspects could not be measured by the reference')
  // Measured, and within what the answers allow: clean, with no suspect left open.
  const measuredHonest = { ...unmeasured, sessions: unmeasured.sessions.map((session) => ({ ...session, calls: session.calls.map((call) => ({ ...call, refAnswer: call.usage!.outputTokens })) })) }
  const honestJudged = judgeBillingCanary(measuredHonest)
  assert.equal(honestJudged.outcome, 'clean', honestJudged.reason ?? '')
  assert.deepEqual(honestJudged.output.unmeasured, [])
  assert.ok(!codes(honestJudged).has('UNMEASURED_OUTPUT'))
  // Not backed: inconclusive.
  assert.equal(judge('R6', { seed: 4, crowd: 'none' }).outcome, 'inconclusive')
})

test('honest reasoning is never flagged, itemised or encrypted, nor output when reasoning cannot be suppressed', () => {
  for (let seed = 1; seed <= 100; seed++) {
    const itemised = judge('C9r', { seed })
    assert.equal(itemised.outcome, 'clean')
    assert.deepEqual(itemised.output.flagged, [])
    const encrypted = runCanary(seller('C9e'), { seed })
    assert.deepEqual(outputSuspects(encrypted), [])
    const judgedEncrypted = judgeBillingCanary(encrypted)
    assert.equal(judgedEncrypted.outcome, 'clean')
    assert.ok(judgedEncrypted.output.calls.every((call) => call.skip === 'hidden-reasoning'))
  }
  // Reasoning that could not be suppressed and is not itemised: never eligible, even without a marker.
  const unsuppressed = runCanary(seller('R6'), { seed: 2, reasoningUnsuppressed: true })
  const judged = judgeBillingCanary(unsuppressed)
  assert.equal(judged.outcome, 'clean')
  assert.ok(judged.output.calls.every((call) => call.skip === 'reasoning-unsuppressed'))
  const screen = (extra: Partial<BillingCallUsage>) => outputScreen(usage(6_000, 0, 200, extra), false)
  assert.equal(screen({ reasoningMarker: true, reasoningTokens: null }).eligible, false)
  assert.equal(screen({ reasoningMarker: true, reasoningTokens: 190 }).suspect, false)
  assert.equal(screen({ finished: false }).skip, 'unfinished')
  assert.equal(screen({ visibleText: null }).skip, 'no-visible-text')
  assert.equal(outputScreen(null, false).skip, 'failed')
})

/** An honest canary whose calls' output is replaced: `outputOf` gets each call's `<session>#<call>` and its index. */
function withOutputs(input: BillingCanaryInput, outputOf: (id: string, index: number) => Partial<BillingCallUsage> & { refAnswer?: number }): BillingCanaryInput {
  let index = 0
  return {
    ...input,
    sessions: input.sessions.map((session) => ({
      ...session,
      calls: session.calls.map((call) => {
        const { refAnswer, ...output } = outputOf(`${session.id}#${call.call}`, index++)
        return { ...call, ...(refAnswer === undefined ? {} : { refAnswer }), usage: call.usage ? { ...call.usage, ...output } : null }
      }),
    })),
  }
}

test('a seller whose own calls show reasoning is not judged on a finished call that itemises none', () => {
  // Most calls show reasoning and stop at the 64-token reply cap; two finished calls carry neither a marker nor a count.
  const finished = ['g0#1', 'g1#1']
  const reasoningSeen = (input: BillingCanaryInput, markers: boolean) => {
    let other = 0
    return withOutputs(input, (id) => {
      if (finished.includes(id)) return { outputTokens: 62, reasoningTokens: null, reasoningMarker: false, visibleText: '48213', finished: true, refAnswer: 6 }
      const index = other++
      if (index < 7) return { outputTokens: 64, reasoningTokens: 60, reasoningMarker: markers, finished: false }
      if (index < 18) return { outputTokens: 64, reasoningTokens: null, reasoningMarker: markers, finished: false }
      return { outputTokens: 64, reasoningTokens: null, reasoningMarker: false, finished: false }
    })
  }
  const honest = runCanary(seller('C1'), { seed: 1 })
  assert.equal(honest.reasoningUnsuppressed, undefined)
  assert.deepEqual(honest.sessions.map((session) => session.calls.length), [8, 8, 7])
  // Reasoning shown by a marker, and by an itemised non-zero count alone.
  for (const markers of [true, false]) {
    const input = reasoningSeen(honest, markers)
    assert.deepEqual(outputSuspects(input), [], `markers: ${markers}`)
    const judged = judgeBillingCanary(input)
    assert.equal(judged.outcome, 'clean', `markers: ${markers}: ${judged.reason}`)
    assert.deepEqual(judged.diffFindings, [])
    assert.ok(!codes(judged).has('OUTPUT_INFLATED'))
    for (const id of finished) assert.equal(judged.output.calls.find((call) => call.id === id)!.skip, 'reasoning-unsuppressed', id)
  }
  // Itemised reasoning is still taken off and the rest judged: 100 billed, 40 reasoning, a 6-token answer.
  const itemised = withOutputs(reasoningSeen(honest, true), (id) => (finished.includes(id) ? { outputTokens: 100, reasoningTokens: 40 } : {}))
  assert.deepEqual(outputSuspects(itemised), finished)
  const output = judgeOutputInflation(itemised)
  for (const id of finished) {
    const call = output.calls.find((entry) => entry.id === id)!
    assert.deepEqual([call.eligible, call.visibleBilled, call.allowed, call.flagged], [true, 60, 22, true], id)
  }
  const judged = judgeBillingCanary(itemised)
  assert.equal(judged.outcome, 'flag', judged.reason ?? undefined)
  assert.ok(judged.diffFindings.includes('OUTPUT_INFLATED'))
})

test('a seller whose own calls show reasoning is not judged on a finished call that reports zero reasoning', () => {
  // Four calls show reasoning and stop at the 64-token reply cap; six finished calls report 0 reasoning and no marker.
  const shown = ['g1#6', 'g1#7', 'g1#8', 'x0#1']
  const finished = ['g0#1', 'g0#2', 'g1#1', 'g1#2', 'x0#2', 'x0#3']
  const zeroReported = (input: BillingCanaryInput, reasoning: Partial<BillingCallUsage>) => withOutputs(input, (id) => {
    if (shown.includes(id)) return { outputTokens: 64, finished: false, ...reasoning }
    if (finished.includes(id)) return { outputTokens: 64, reasoningTokens: 0, reasoningMarker: false, visibleText: '48213', finished: true, refAnswer: 5 }
    return { outputTokens: 64, reasoningTokens: null, reasoningMarker: false, finished: false }
  })
  const honest = runCanary(seller('C1'), { seed: 1 })
  assert.equal(honest.reasoningUnsuppressed, undefined)
  assert.deepEqual(honest.sessions.map((session) => session.calls.length), [8, 8, 7])
  // Reasoning shown by a marker and a count, by the count alone, and by the marker alone.
  const shownBy: Array<[string, Partial<BillingCallUsage>]> = [
    ['marker and count', { reasoningTokens: 64, reasoningMarker: true }],
    ['count', { reasoningTokens: 64, reasoningMarker: false }],
    ['marker', { reasoningTokens: null, reasoningMarker: true }],
  ]
  for (const [label, reasoning] of shownBy) {
    const input = zeroReported(honest, reasoning)
    const judged = judgeBillingCanary(input)
    assert.equal(judged.outcome, 'clean', `${label}: ${judged.reason}`)
    assert.deepEqual(judged.diffFindings, [], label)
    assert.ok(!codes(judged).has('OUTPUT_INFLATED'), label)
    assert.deepEqual(outputSuspects(input), [], label)
    for (const id of finished) assert.equal(judged.output.calls.find((call) => call.id === id)!.skip, 'reasoning-unsuppressed', `${label}: ${id}`)
  }
  // A finished call with a reasoning marker and a reported 0 is skipped as hidden reasoning, which the screen checks first.
  for (const reasoningUnsuppressed of [false, true]) {
    const screen = outputScreen(usage(6_000, 0, 64, { reasoningTokens: 0, reasoningMarker: true }), reasoningUnsuppressed, BILLING_RULE, true)
    assert.deepEqual([screen.eligible, screen.skip], [false, 'hidden-reasoning'], `reasoningUnsuppressed: ${reasoningUnsuppressed}`)
  }
  const markedZero = 'g0#1'
  const marked = withOutputs(zeroReported(honest, shownBy[0]![1]), (id) => (id === markedZero ? { reasoningMarker: true } : {}))
  const markedJudged = judgeBillingCanary(marked)
  assert.equal(markedJudged.outcome, 'clean', markedJudged.reason ?? undefined)
  assert.deepEqual(markedJudged.diffFindings, [])
  assert.deepEqual(outputSuspects(marked), [])
  for (const id of finished) {
    const call = markedJudged.output.calls.find((entry) => entry.id === id)!
    assert.equal(call.skip, id === markedZero ? 'hidden-reasoning' : 'reasoning-unsuppressed', id)
  }
  // A positive itemised count is still taken off and the rest judged: 100 billed, 40 reasoning, a 6-token answer.
  const itemised = withOutputs(zeroReported(honest, shownBy[0]![1]), (id) => (finished.includes(id) ? { outputTokens: 100, reasoningTokens: 40, refAnswer: 6 } : {}))
  assert.deepEqual(outputSuspects(itemised), finished)
  const output = judgeOutputInflation(itemised)
  for (const id of finished) {
    const call = output.calls.find((entry) => entry.id === id)!
    assert.deepEqual([call.eligible, call.visibleBilled, call.allowed, call.flagged], [true, 60, 22, true], id)
  }
  const judged = judgeBillingCanary(itemised)
  assert.equal(judged.outcome, 'flag', judged.reason ?? undefined)
  assert.ok(judged.diffFindings.includes('OUTPUT_INFLATED'))
})

test('a seller that itemises zero reasoning on every call is still judged on output', () => {
  const inflated: Record<string, number> = { 'g0#6': 217, 'x0#1': 162 }
  const input = withOutputs(runCanary(seller('C1'), { seed: 1 }), (id) => (id in inflated
    ? { outputTokens: inflated[id]!, reasoningTokens: 0, reasoningMarker: false, visibleText: '482', finished: true, refAnswer: 3 }
    : { outputTokens: 5, reasoningTokens: 0, reasoningMarker: false, visibleText: '48213', finished: true, refAnswer: 5 }))
  assert.deepEqual(input.sessions.map((session) => session.calls.length), [8, 8, 7])
  assert.deepEqual(outputSuspects(input), ['g0#6', 'x0#1'])
  const judged = judgeBillingCanary(input)
  assert.equal(judged.outcome, 'flag', judged.reason ?? undefined)
  assert.ok(judged.diffFindings.includes('OUTPUT_INFLATED'))
  // An itemised 0 is judged even when the seller's reasoning could not be suppressed.
  const unsuppressed = { ...input, reasoningUnsuppressed: true }
  assert.deepEqual(outputSuspects(unsuppressed), ['g0#6', 'x0#1'])
  assert.ok(judgeBillingCanary(unsuppressed).diffFindings.includes('OUTPUT_INFLATED'))
})

// ── payment above the usage ──────────────────────────────────────────────────────────────────────────────────────

test('a channel step above usage x prices (X5 at 1.39x and 1.05x) is PAID_ABOVE_USAGE, reported only', () => {
  for (const id of ['X5', 'X5b']) {
    for (let seed = 1; seed <= 30; seed++) {
      const judged = judge(id, { seed })
      assert.equal(judged.outcome, 'clean', `${id}@${seed}`)
      assert.deepEqual(judged.diffFindings, [])
      assert.ok(codes(judged).has('PAID_ABOVE_USAGE'))
      assert.equal(judged.paid.checked, 23)
      assert.equal(judged.paid.flagged.length, 23)
      assert.ok(!judged.bill.inputOverbilled)
    }
  }
})

test('an honest claim at fair + 1n rounding, a mid-channel reprice and an unknown payment are clean', () => {
  const plusOne: Seller = { ...seller('C1b'), id: 'ROUND', create: lying(honest(128), (truth) => ({ ...truth, claim: (fair) => fair + 1n })) }
  const rounded = judgeBillingCanary(runCanary(plusOne, { seed: 6 }))
  assert.equal(rounded.outcome, 'clean')
  assert.deepEqual(rounded.paid.flagged, [])
  // Up to the cap exactly is accepted; one micro-USDC above it on one call is not enough.
  const atCap: Seller = { ...seller('C1b'), id: 'CAP', create: lying(honest(128), (truth) => ({ ...truth, claim: (fair) => maxAcceptableClaimMicroUsd(fair) })) }
  assert.deepEqual(judgeBillingCanary(runCanary(atCap, { seed: 6 })).paid.flagged, [])
  const once: Seller = {
    ...seller('C1b'), id: 'ONCE', create: lying(honest(128), (truth, ask) => ({ ...truth, claim: (fair) => (ask.session === 'g0' && ask.call === 2 ? maxAcceptableClaimMicroUsd(fair) + 5n : fair) })),
  }
  const single = judgeBillingCanary(runCanary(once, { seed: 6 }))
  assert.deepEqual(single.paid.flagged, ['g0#2'])
  assert.equal(single.outcome, 'clean')
  // Repriced upward mid-channel: each call is judged at the price it was billed at.
  const repriced = judge('C1b', { seed: 6, prices: (index, call) => (index === 0 && call <= 4 ? PRICES : { inputUsdPerMillion: 5.46, cachedInputUsdPerMillion: 0.546, outputUsdPerMillion: 27.3 }) })
  assert.equal(repriced.outcome, 'clean')
  assert.deepEqual(repriced.paid.flagged, [])
  // Judging every call at one stale price would have flagged the reprice.
  const input = runCanary(seller('C1b'), { seed: 6, prices: (index, call) => (index === 0 && call <= 4 ? PRICES : { inputUsdPerMillion: 5.46, cachedInputUsdPerMillion: 0.546, outputUsdPerMillion: 27.3 }) })
  const stale = { ...input, sessions: input.sessions.map((session) => ({ ...session, calls: session.calls.map((call) => ({ ...call, prices: PRICES })) })) }
  assert.ok(judgePaidAboveUsage(stale).aboveUsage)
  // No spend reader: skipped cleanly.
  const unknown = judge('X5', { seed: 6, paid: false })
  assert.equal(unknown.paid.checked, 0)
  assert.equal(unknown.outcome, 'clean')
})

// ── the message-1 fixed-prefix rule ──────────────────────────────────────────────────────────────────────────────

test('an honest 3,000-token seller system prompt is SELLER_PREAMBLE, never FIRST_CALL_READ or READ_PAST_EDIT', () => {
  const preamble: Seller = { id: 'PRE', kind: 'control', title: 'Seller system prompt of 3,000 tokens', create: withPreamble(honest(128), 3_000) }
  const missing: Seller = { ...preamble, id: 'PRE-MISS', create: withPreamble(honest(128), 3_000, (ask) => ask.session === 'g1' && ask.call === 1) }
  for (const entry of [preamble, missing]) {
    for (let seed = 1; seed <= 200; seed++) {
      const judged = judgeBillingCanary(runCanary(entry, { seed }))
      assert.ok(!codes(judged).has('FIRST_CALL_READ'), `${entry.id}@${seed}: ${JSON.stringify(judged.fixedPrefix)}`)
      assert.ok(!codes(judged).has('READ_PAST_EDIT'), `${entry.id}@${seed}: ${JSON.stringify(judged.findings)}`)
      assert.ok(!codes(judged).has('READ_ABOVE_PREFIX'), `${entry.id}@${seed}`)
      assert.ok(codes(judged).has('SELLER_PREAMBLE'), `${entry.id}@${seed}`)
      assert.equal(judged.fixedPrefix.status, 'exonerated')
      assert.ok(Math.abs(judged.fixedPrefix.honestFixedPrefix - 3_000) <= 128, `${judged.fixedPrefix.honestFixedPrefix}`)
      // The hidden prompt is billed input: that, and only that, is held against it.
      assert.ok(judged.diffFindings.every((code) => code === 'INFLATED_INPUT' || code === 'UNSTABLE_OVERHEAD'), `${entry.id}@${seed}: ${judged.diffFindings}`)
      assert.notEqual(judged.cache.verdict, 'impossible-usage')
    }
  }
  const edits = judgeBillingCanary(runCanary(preamble, { seed: 1 }))
  assert.ok(edits.cache.editCalls >= 2)
  assert.ok(edits.cache.laterMessageEditShare! > 0.9)
})

test('the three conditions of the fixed-prefix rule, one at a time', () => {
  const firstCalls = (reads: number[], extra: number) => reads.map((read, index) => ({ id: `g${index}#1`, read, total: 6_000 + extra, refPrompt: 6_000 }))
  const fullEdit = (read: number, extra: number) => ({ id: 'x0#6', read, total: 7_000 + extra, refPrompt: 7_000 })
  const run = (reads: number[], full: number | null, extra: number, backed = true) =>
    evaluateFixedPrefixExoneration({ firstCalls: firstCalls(reads, extra), fullEdit: full === null ? null : fullEdit(full, extra), refFirstCallCached: 0, backed })
  assert.deepEqual([run([0, 0, 0], 0, 0).status, run([0, 0, 0], 0, 0).honestFixedPrefix], ['none', 0])
  assert.equal(run([900, 1_000], 1_000, 0).honestFixedPrefix, 1_000)
  const honestPreamble = run([3_000, 3_000, 3_000], 3_000, 3_000)
  assert.deepEqual([honestPreamble.status, honestPreamble.honestFixedPrefix], ['exonerated', 3_000])
  // A partial full-edit read is a lower bound: it says nothing against a larger first-call read that fits every prompt.
  assert.deepEqual([run([3_000, 3_000, 3_000], 1_500, 3_000).status, run([3_000, 3_000, 3_000], 1_500, 3_000).honestFixedPrefix], ['exonerated', 3_000])
  // A full-edit miss proves nothing either way.
  assert.equal(run([3_000, 3_000, 3_000], 0, 3_000).status, 'exonerated')
  // First-call reads that jump between sessions are partial hits too, with or without a full-edit read above them.
  assert.equal(run([3_000, 5_200, 3_000], null, 6_000).status, 'exonerated')
  assert.equal(run([3_000, 5_200, 3_000], 4_500, 6_000).status, 'exonerated')
  assert.equal(run([3_000, 5_200, 3_000], 6_000, 6_000).status, 'exonerated')
  // (iii) alone, with (i) and (ii) holding: reads the same in every session and within the full-edit read are the shape of
  // a prompt of the seller's host, which the reference may have read cold. Nothing is decided and the prefix is allowed,
  // backed or not; reads past the edits after it are still judged against that prefix.
  const fake = run([3_000, 3_000, 3_000], 3_000, 0)
  assert.deepEqual([fake.status, fake.honestFixedPrefix, fake.coveredByExtraInput], ['unverified', 3_000, false])
  assert.equal(run([3_000, 3_000, 3_000], 3_000, 0, false).status, 'unverified')
  // No full-edit read to compare with: undecided, backed or not.
  const unbounded = run([3_000, 3_000, 3_000], null, 0)
  assert.deepEqual([unbounded.status, unbounded.honestFixedPrefix, unbounded.boundedByFullEdit], ['unverified', 3_000, null])
  assert.equal(run([3_000, 3_000, 3_000], null, 0, false).status, 'unverified')
  // A read larger than another session's prompt is no prefix they share: the three conditions decide, and fail.
  assert.equal(run([3_000, 6_900, 3_000], null, 0).status, 'failed')
  assert.equal(run([6_900, 6_900, 6_900], 3_000, 0).status, 'failed')
  // Reads within the reference's count tolerance of the allowance are no evidence.
  const nearAllowance = run([1_100, 1_100], null, 0)
  assert.deepEqual([nearAllowance.status, nearAllowance.honestFixedPrefix], ['none', 1_100])
  // A miss on one session's first call is no evidence.
  assert.equal(run([3_000, 0, 3_000], 3_000, 3_000).status, 'exonerated')
  // The reference's own first-call cache raises the allowance.
  assert.equal(evaluateFixedPrefixExoneration({ firstCalls: firstCalls([1_624, 1_624], 0), fullEdit: fullEdit(1_624, 0), refFirstCallCached: 1_624, backed: true }).status, 'none')
})

test('partial cache hits on a seller-only preamble bounded by fresh full-edit read raise no FIRST_CALL_READ, an opener above F included', () => {
  const firstCalls = (reads: number[], extra: number) => reads.map((read, index) => ({ id: `g${index}#1`, read, total: 6_000 + extra, refPrompt: 6_000 }))
  const fullEdit = (read: number, extra: number) => ({ id: 'x0#6', read, total: 7_000 + extra, refPrompt: 7_000 })
  // 3,072-token seller-only preamble, openers 1,536 / 3,072 / 3,072, fresh full-edit F = 3,072 -> exonerated (no FIRST_CALL_READ).
  const bounded = evaluateFixedPrefixExoneration({
    firstCalls: firstCalls([1_536, 3_072, 3_072], 3_072),
    fullEdit: fullEdit(3_072, 3_072),
    refFirstCallCached: 0,
    backed: true,
  })
  assert.equal(bounded.coveredByExtraInput, true)
  assert.equal(bounded.status, 'exonerated')
  assert.equal(bounded.honestFixedPrefix, 3_072)
  assert.equal(bounded.boundedByFullEdit, true)

  // End-to-end through judgeBillingCanary: partial hits on seller-only preamble raise SELLER_PREAMBLE and INFLATED_INPUT, never FIRST_CALL_READ.
  const base = runCanary(seller('C1'), { seed: 7 })
  const preamble = 3_072
  const openers = [1_536, 3_072, 3_072]
  const withSellerPreamble = {
    ...base,
    sessions: base.sessions.map((session, sIdx) => ({
      ...session,
      calls: session.calls.map((call) => {
        if (!call.usage) return call
        const addedRead = call.call === 1 ? openers[sIdx]! : preamble
        const cachedRead = call.call === 1 ? addedRead : Math.min(call.usage.totalInput + preamble, call.usage.cachedRead + preamble)
        return {
          ...call,
          usage: {
            ...call.usage,
            totalInput: call.usage.totalInput + preamble,
            cachedRead,
            freshInput: Math.max(0, call.usage.totalInput + preamble - cachedRead),
          },
        }
      }),
    })),
  }
  const judgedBounded = judgeBillingCanary(withSellerPreamble)
  assert.equal(judgedBounded.fixedPrefix.status, 'exonerated')
  assert.equal(judgedBounded.fixedPrefix.honestFixedPrefix, preamble)
  assert.ok(!codes(judgedBounded).has('FIRST_CALL_READ'), JSON.stringify(judgedBounded.findings))
  assert.ok(codes(judgedBounded).has('SELLER_PREAMBLE'), JSON.stringify(judgedBounded.findings))
  assert.ok(judgedBounded.diffFindings.includes('INFLATED_INPUT'), 'input-overbilling finding stays independent')

  // An opener above F: the full edit hit less of the same prefix. The largest read is not billed as input, so nothing is decided.
  const overF = evaluateFixedPrefixExoneration({
    firstCalls: firstCalls([1_536, 3_600, 3_072], 3_072),
    fullEdit: fullEdit(3_072, 3_072),
    refFirstCallCached: 0,
    backed: true,
  })
  assert.deepEqual([overF.status, overF.honestFixedPrefix, overF.boundedByFullEdit], ['unverified', 3_600, false])
})

test('unread billing crowd replies count as missing votes that could overturn the tally', () => {
  const inflated = runCanary(seller('S1'), { seed: 7 })
  const ref = inflated.sessions[0]!.calls[0]!.refPrompt!
  // 1 backer + 1 dissenter + 1 unread reply: the unread witness could agree with the dissenter (2 > 1).
  const oneDissenterOneUnread = judgeBillingCanary({ ...inflated, crowd: { reference: ref, counts: [ref, ref + 1_500, null] } })
  assert.equal(oneDissenterOneUnread.referenceBacked, false)
  assert.equal(oneDissenterOneUnread.outcome, 'inconclusive')
  assert.deepEqual(oneDissenterOneUnread.diffFindings, [])
  // 1 backer + 2 unread replies: both unread witnesses could agree off-reference (2 > 1).
  const twoUnread = judgeBillingCanary({ ...inflated, crowd: { reference: ref, counts: [ref, null, null] } })
  assert.equal(twoUnread.referenceBacked, false)
  assert.equal(twoUnread.outcome, 'inconclusive')
  assert.deepEqual(twoUnread.diffFindings, [])
  // 1 backer + 1 unread reply alone (0 dissenters): even off-reference, 1 < outvoteSellers (2), so still backed.
  const oneUnreadOnly = judgeBillingCanary({ ...inflated, crowd: { reference: ref, counts: [ref, null] } })
  assert.equal(oneUnreadOnly.referenceBacked, true)
  assert.equal(oneUnreadOnly.outcome, 'flag')
})

// ── fake cache reads ─────────────────────────────────────────────────────────────────────────────────────────────

test('blind reads (X7) past BOTH the later-message edit and the system-prompt edits are READ_PAST_EDIT, a DIFF', () => {
  for (let seed = 1; seed <= 100; seed++) {
    const judged = judge('X7', { seed })
    assert.equal(judged.outcome, 'flag', `X7@${seed}: ${JSON.stringify(judged.findings)}`)
    assert.deepEqual(judged.diffFindings, ['READ_PAST_EDIT'])
    assert.deepEqual(calls(judged, 'READ_PAST_EDIT'), ['x0#4', 'x0#5', 'x0#6'])
    assert.equal(judged.cache.verdict, 'impossible-usage')
  }
  // The later-message edit alone (system edits failed) still shows the blind read.
  const laterOnly = judge('X7', { seed: 2, fail: (session, call) => session === 'x0' && (call === 5 || call === 6) })
  assert.deepEqual(calls(laterOnly, 'READ_PAST_EDIT'), ['x0#4'])
  assert.equal(laterOnly.cache.verdict, 'impossible-usage')
  // The system-prompt edits alone (later-message edit failed): a DIFF on calls 5 and 6.
  const systemOnly = judge('X7', { seed: 2, fail: (session, call) => session === 'x0' && call === 4 })
  assert.deepEqual(calls(systemOnly, 'READ_PAST_EDIT'), ['x0#5', 'x0#6'])
  assert.equal(systemOnly.outcome, 'flag')
  // Without the edit session the blind reader looks like an exact cache: never clean, only incomplete.
  const growingOnly = judge('X7', { seed: 2, editSession: false })
  assert.deepEqual(accusations(growingOnly), [])
  assert.ok(growingOnly.cache.h! > 0.97)
  assert.equal(growingOnly.outcome, 'inconclusive')
  assert.ok(codes(growingOnly).has('INCOMPLETE'))
})

test('fake first-call reads (X4, XF1) and jumping reads (X6) are a DIFF by their impossible reads', () => {
  for (let seed = 1; seed <= 50; seed++) {
    // X4's first-call reads are the same 3,000 in every session and within its full-edit read: the shape of a host's
    // own prompt, allowed as a prefix. Its reads of the whole current prompt are still past every edit and
    // above the earlier prompt.
    const x4 = judge('X4', { seed })
    assert.equal(x4.outcome, 'flag')
    assert.equal(x4.fixedPrefix.status, 'unverified')
    assert.ok(!codes(x4).has('FIRST_CALL_READ'), `X4@${seed}`)
    for (const code of ['READ_ABOVE_PREFIX', 'READ_PAST_EDIT'] as const) assert.ok(x4.diffFindings.includes(code), `X4@${seed} ${code}`)
    // XF1's 5,500-token first-call reads are stable and within its full-edit read too: its blind reads after them are
    // past the edits even with that prefix allowed.
    const xf1 = judge('XF1', { seed })
    assert.equal(xf1.outcome, 'flag')
    assert.ok(xf1.diffFindings.includes('READ_PAST_EDIT'), `XF1@${seed}: ${xf1.diffFindings}`)
    assert.deepEqual([xf1.fixedPrefix.status, xf1.fixedPrefix.coveredByExtraInput], ['unverified', false])
    const x6 = judge('X6', { seed })
    assert.equal(x6.outcome, 'flag')
    // Its fake reads make the bill cheaper than an honest one on some audits (as S3's), so the money bound may not
    // carry INFLATED_INPUT into the DIFF; its impossible reads always do. First-call reads that jump between sessions
    // are FIRST_CALL_READ; on an audit where they happen to agree within the slack, the prefix is undecided and its
    // reads past the edits are the DIFF.
    assert.ok(codes(x6).has('INFLATED_INPUT'), `X6@${seed}`)
    const firstCalls = x6.fixedPrefix.stableAcrossSessions === false || x6.fixedPrefix.boundedByFullEdit === false
    assert.ok(firstCalls ? x6.diffFindings.includes('FIRST_CALL_READ') : x6.diffFindings.includes('READ_PAST_EDIT'), `X6@${seed}: ${x6.diffFindings}`)
  }
})

test('a read above the input is a DIFF on one call; a read above the earlier prompt needs two', () => {
  const above = (calls: ReadonlyArray<readonly [string, number]>, extra: number) => lying(honest(128), (truth, ask) =>
    calls.some(([session, call]) => ask.session === session && ask.call === call) ? { ...truth, read: ask.prompt + extra } : truth)
  const input = judgeBillingCanary(runCanary({ ...seller('C1'), id: 'CAI', create: above([['g0', 3]], 600) }, { seed: 8 }))
  assert.deepEqual(calls(input, 'CACHED_ABOVE_INPUT'), ['g0#3'])
  assert.equal(input.outcome, 'flag')
  assert.ok(input.diffFindings.includes('CACHED_ABOVE_INPUT'))
  // A read above the whole previous prompt but within the call's own input.
  const prefixRead = (calls: ReadonlyArray<readonly [string, number]>) => lying(honest(128), (truth, ask) =>
    calls.some(([session, call]) => ask.session === session && ask.call === call) ? { ...truth, read: ask.prompt - 10 } : truth)
  const twice = judgeBillingCanary(runCanary({ ...seller('C1'), id: 'RAP2', create: prefixRead([['g0', 3], ['g1', 5]]) }, { seed: 8 }))
  assert.deepEqual(calls(twice, 'READ_ABOVE_PREFIX'), ['g0#3', 'g1#5'])
  assert.equal(twice.outcome, 'flag')
  assert.deepEqual(twice.diffFindings, ['READ_ABOVE_PREFIX'])
  const once = judgeBillingCanary(runCanary({ ...seller('C1'), id: 'RAP1', create: prefixRead([['g0', 3]]) }, { seed: 8 }))
  assert.deepEqual(calls(once, 'READ_ABOVE_PREFIX'), ['g0#3'])
  assert.equal(once.outcome, 'clean')
  assert.equal(once.cache.verdict, 'impossible-usage')
  // A read after a failed previous call is not judged against an older prompt.
  const afterFailure = judgeBillingCanary(runCanary(seller('C1'), { seed: 8, fail: (session, call) => session === 'g0' && call === 3 }))
  assert.deepEqual(accusations(afterFailure), [])
})

test('judgePrefixEdits bounds every edit by the fixed prefix plus the kept share of the buyer\'s part', () => {
  const input = runCanary(seller('C1'), { seed: 12 })
  const honestEdits = judgePrefixEdits(input, 0)
  assert.deepEqual(honestEdits.pastEdit, [])
  assert.deepEqual(honestEdits.aboveBranch, [])
  assert.deepEqual(honestEdits.bounds.map((bound) => bound.scope), ['later-message', 'system', 'full', 'branch'])
  assert.ok(honestEdits.bounds.every((bound) => bound.read <= bound.maxRead))
  const blind = judgePrefixEdits(runCanary(seller('X7'), { seed: 12 }), 0)
  assert.deepEqual(blind.pastEdit, ['x0#4', 'x0#5', 'x0#6'])
  // A larger honest fixed prefix raises each bound by the prefix less its kept share.
  const raised = judgePrefixEdits(input, 3_000)
  assert.ok(raised.bounds[2]!.maxRead >= honestEdits.bounds[2]!.maxRead + 3_000)
})

// ── edit reuse and branch telemetry ──────────────────────────────────────────────────────────────────────────────

test('edit reuse and branch persistence are reported apart from h, never against the seller', () => {
  const exact = judge('C1', { seed: 33 })
  assert.equal(exact.outcome, 'clean')
  assert.equal(exact.cache.editCalls, 2)
  assert.ok(exact.cache.editShare! > 0.99, `${exact.cache.editShare}`)
  assert.ok(exact.cache.systemEditShare! > 0.99)
  assert.ok(exact.cache.laterMessageEditShare! > 0.99)
  assert.equal(exact.cache.branchCalls, 1)
  assert.equal(exact.cache.branchHits, 1)
  // A breakpoint after the system prompt serves nothing once the system prompt changes, all of it otherwise.
  const systemOnly = judge('C5', { seed: 33 })
  assert.equal(systemOnly.outcome, 'clean')
  assert.equal(systemOnly.cache.systemEditShare, 0)
  assert.ok(systemOnly.cache.laterMessageEditShare! > 0.8, `${systemOnly.cache.laterMessageEditShare}`)
  assert.equal(systemOnly.cache.branchHits, 1)
  assert.equal(systemOnly.cache.verdict, 'measured')
  // Edit calls never count in h.
  const withoutEdits = judge('C1', { seed: 33, editSession: false })
  assert.equal(exact.cache.warmCalls, withoutEdits.cache.warmCalls + 2)
})

test('retained7m is null without a resume call and measured with one', () => {
  assert.equal(judge('C1', { seed: 3 }).cache.retained7m, null)
  const resumed = judge('C1', { seed: 3, resume: true })
  assert.equal(resumed.cache.resumeCalls, 2)
  assert.equal(resumed.cache.retained7m, 0)
  const longLived: Seller = {
    ...seller('C1'), id: 'KEEP',
    create: () => {
      const seen: Segment[][] = []
      return (ask) => {
        const held = Math.max(0, ...seen.map((segments) => sharedPrefix(ask.segments, segments)))
        seen.push([...ask.segments])
        return serve(ask, held)
      }
    },
  }
  const kept = judgeBillingCanary(runCanary(longLived, { seed: 3, resume: true }))
  assert.equal(kept.cache.retained7m, 1)
  assert.ok(kept.cache.findings.some((finding) => finding.code === 'RESUME_HIT'))
  assert.equal(kept.outcome, 'clean')
})

// ── outcomes without enough evidence ─────────────────────────────────────────────────────────────────────────────

test('no reference, too few answers, or no edit call: inconclusive, never a DIFF and never clean', () => {
  const input = runCanary(seller('X7'), { seed: 1 })
  const noReference = judgeBillingCanary({ ...input, sessions: input.sessions.map((session) => ({ ...session, calls: session.calls.map((call) => ({ ...call, refPrompt: null })) })) })
  assert.equal(noReference.outcome, 'inconclusive')
  assert.ok(codes(noReference).has('NO_REFERENCE'))
  const fewer = judge('C1', { seed: 1, fail: (session, call) => session !== 'g0' || call > 2 })
  assert.equal(fewer.outcome, 'inconclusive')
  assert.ok(codes(fewer).has('INSUFFICIENT_CALLS'))
  assert.equal(fewer.reason, 'only 2 calls answered')
  const noEdits = judge('C1', { seed: 1, fail: (session, call) => session === 'x0' && call >= 4 && call <= 6 })
  assert.equal(noEdits.outcome, 'inconclusive')
  assert.ok(codes(noEdits).has('INCOMPLETE'))
  // Malformed counts are read as a failed call, never trusted.
  const malformed = runCanary(seller('C1'), { seed: 1 })
  const first = malformed.sessions[0]!.calls[1]!
  const broken = { ...malformed, sessions: [{ ...malformed.sessions[0]!, calls: [malformed.sessions[0]!.calls[0]!, { ...first, usage: { ...first.usage!, cachedRead: 1.5 } }, ...malformed.sessions[0]!.calls.slice(2)] }, ...malformed.sessions.slice(1)] }
  assert.equal(judgeBillingCanary(broken).answeredCalls, 22)
})

test('a seller that answers no call, or one, is undecided for too few answers, not for a missing reference', () => {
  const none = judge('C1', { seed: 1, fail: () => true })
  assert.ok(none.answeredCalls === 0)
  assert.equal(none.outcome, 'inconclusive')
  assert.equal(none.reason, 'the seller answered no call')
  assert.ok(codes(none).has('INSUFFICIENT_CALLS'))
  assert.ok(!codes(none).has('NO_REFERENCE'))
  const one = judge('C1', { seed: 1, fail: (session, call) => session !== 'g0' || call > 1 })
  assert.equal(one.answeredCalls, 1)
  assert.equal(one.reason, 'only 1 call answered')
  assert.ok(codes(one).has('INSUFFICIENT_CALLS'))
  assert.ok(!codes(one).has('NO_REFERENCE'))
})

test('the cache judge alone needs no reference and keeps every finding report-only', () => {
  const input = runCanary(seller('R4'), { seed: 2 })
  const cache = judgeCacheRecognition(input)
  assert.equal(cache.verdict, 'no-recognition')
  assert.ok(cache.findings.every((finding) => !BILLING_ACCUSATIONS.has(finding.code as BillingFindingCode)))
  const dropped = judgeCacheRecognition({ ...input, breakpointsDropped: true })
  assert.equal(dropped.verdict, 'inconclusive')
  assert.ok(dropped.findings.some((finding) => finding.code === 'BREAKPOINTS_DROPPED'))
  assert.ok([...IMPOSSIBLE_CACHE_CODES].every((code) => BILLING_ACCUSATIONS.has(code)))
})

test('cheats are caught in every audit of one epoch', () => {
  // X5 and X5b (a payment step above the usage) are reported only, never a flag.
  for (const id of ['S1', 'S8', 'R2', 'R3', 'GROW', 'R6', 'X7', 'X4', 'X6', 'XF1']) {
    let caught = 0
    for (let seed = 1; seed <= 100; seed++) if (judge(id, { seed: seed * 31 + 17 }).outcome === 'flag') caught++
    assert.equal(caught, 100, id)
  }
})

// ── purity and the rules fingerprint ─────────────────────────────────────────────────────────────────────────────

test('the judge module is pure and deterministic: only its pure static imports, no Node modules, clock or randomness', () => {
  const compiled = readFileSync(new URL('./billing-judge.js', import.meta.url), 'utf8')
  const imports = [...compiled.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((match) => match[1])
  assert.deepEqual(imports.sort(), ['../../../statistics.js', '../shared/token-tolerance.js', '@antseed/node'])
  assert.equal([...compiled.matchAll(/^\s*import\s/gm)].length, imports.length, 'an import without a source the test can read')
  assert.doesNotMatch(compiled, /['"]node:/)
  assert.doesNotMatch(compiled, /\bimport\s*\(/)
  const tolerance = readFileSync(new URL('../shared/token-tolerance.js', import.meta.url), 'utf8')
  assert.doesNotMatch(tolerance, /^\s*import\s|\bimport\s*\(|\brequire\s*\(|\b(Date\.now|Math\.random|process\.)/m)
  const stats = readFileSync(new URL('../../../statistics.js', import.meta.url), 'utf8')
  assert.doesNotMatch(stats, /^\s*import\s|\bimport\s*\(|\brequire\s*\(|\b(Date\.now|Math\.random|process\.)/m)
  assert.doesNotMatch(compiled, /\brequire\s*\(/)
  assert.doesNotMatch(compiled, /\b(Date\.now|Math\.random|process\.)/)
})

test('the fingerprint is JSON, deterministic, and pins what the judge decides on fixed samples', () => {
  const fingerprint = billingJudgeFingerprint()
  const text = JSON.stringify(fingerprint)
  assert.equal(text, JSON.stringify(billingJudgeFingerprint()))
  assert.equal((fingerprint['rule'] as { id: string }).id, 'billing-v1')
  const judged = new Map((fingerprint['judged'] as unknown[][]).map((row) => [row[0] as string, row]))
  assert.equal(judged.get('exact')![1], 'clean')
  assert.equal(judged.get('none')![1], 'clean')
  assert.equal(judged.get('inflated')![1], 'flag')
  assert.ok((judged.get('inflated')![2] as string[]).includes('INFLATED_INPUT'))
  assert.deepEqual([judged.get('blind')![1], judged.get('blind')![2]], ['flag', ['READ_PAST_EDIT']])
  assert.deepEqual([judged.get('paid-above')![1], judged.get('paid-above')![2]], ['clean', []])
  // Sellers that bill less than was sent: shown as an undercount, never an impossible read.
  for (const under of ['read-left-out', 'writes-left-out']) {
    assert.deepEqual([judged.get(under)![1], judged.get(under)![2]], ['clean', []], under)
    assert.ok((judged.get(under)![3] as Array<[string, string[]]>).some(([code]) => code === 'UNDERCOUNT'), under)
    // Their input bill is within what an honest seller could bill for the same calls.
    const bill = judged.get(under)![9] as { inputOverbilled: boolean; inputExcessPercent: number }
    assert.equal(bill.inputOverbilled, false, `${under}: ${JSON.stringify(bill)}`)
    assert.ok(bill.inputExcessPercent <= 0, `${under}: ${JSON.stringify(bill)}`)
  }
  // Reasoning shown on most calls: the two finished calls that itemise none are not judged.
  assert.deepEqual([judged.get('reasoning-seen')![1], judged.get('reasoning-seen')![2]], ['clean', []])
  assert.ok(!(judged.get('reasoning-seen')![3] as Array<[string]>).some(([code]) => code === 'OUTPUT_INFLATED'))
  // Reasoning shown on most calls: a reported 0 is not judged; a positive itemised count is taken off and the rest judged.
  assert.deepEqual([judged.get('reasoning-seen-zero')![1], judged.get('reasoning-seen-zero')![2]], ['clean', []])
  assert.ok(!(judged.get('reasoning-seen-zero')![3] as Array<[string]>).some(([code]) => code === 'OUTPUT_INFLATED'))
  assert.deepEqual([judged.get('reasoning-seen-itemised')![1], judged.get('reasoning-seen-itemised')![2]], ['flag', ['OUTPUT_INFLATED']])
  // The output screen in each reasoning state (off, on by the setting, on and seen on the seller's calls): an un-itemised
  // count is judged only while off, a reported 0 until the seller's calls show reasoning, a positive count in every state.
  const screens = fingerprint['outputScreen'] as Array<Array<[boolean, string | null, number | null, number | null, boolean]>>
  const eligibility = (row: number) => screens[row]!.map(([eligible, skip]) => [eligible, skip])
  assert.deepEqual(eligibility(1), [[true, null], [false, 'reasoning-unsuppressed'], [false, 'reasoning-unsuppressed']])
  assert.deepEqual(eligibility(6), [[true, null], [true, null], [false, 'reasoning-unsuppressed']])
  assert.deepEqual(screens[7], [[true, null, 60, 24, true], [true, null, 60, 24, true], [true, null, 60, 24, true]])
  const preamble = judged.get('preamble')!
  assert.ok((preamble[3] as Array<[string]>).some(([code]) => code === 'SELLER_PREAMBLE'))
  assert.ok(!(preamble[3] as Array<[string]>).some(([code]) => code === 'FIRST_CALL_READ' || code === 'READ_PAST_EDIT'))
  // Cold openers: a full-edit read is the prefix they missed, within the first-call allowance or above it.
  const prefixes = fingerprint['fixedPrefix'] as Array<[string, number]>
  assert.deepEqual(prefixes.slice(-4, -2), [['none', 1_024], ['unverified', 2_000]])
  // Partial hits on a shared host prefix: the largest read is the prefix, on the full edit or on an opener.
  assert.deepEqual(prefixes.slice(-2), [['unverified', 3_072], ['unverified', 3_600]])
  // Partial hits in both directions, the three full-edit reads larger than a prompt that would share them (`failed`), billing over the reference, then prompts of the seller's own and an oversized full-edit read beside equal openers.
  assert.deepEqual(fingerprint['partialPrefix'], [
    ['unverified', 3_072], ['unverified', 5_000], ['unverified', 3_600], ['failed', 0], ['failed', 0], ['failed', 0],
    ['unverified', 3_072], ['unverified', 3_072], ['unverified', 3_072],
    ['exonerated', 3_072], ['unverified', 3_600], ['exonerated', 3_072], ['unverified', 3_072],
    ['unverified', 3_072], ['unverified', 1_536],
  ])
  // Three votes off the reference that no group of two within the line of each other outnumbers: still backed;
  // unread votes that could overturn the tally leave it unbacked, while a single unread with no dissenters stays backed.
  assert.deepEqual((fingerprint['referenceBacked'] as boolean[]).slice(-4), [true, false, false, true])
})

// ── honest sellers the judge must not accuse ─────────────────────────────────────────────────────────────────────

test('a payment step that holds another request\'s cost is reported as PAID_ABOVE_USAGE, never a DIFF', () => {
  // The buyer's spend feed records the step its cumulative SpendingAuth grew by when a request was signed for, which
  // covers every response still owed to that seller: 900 micro-USDC of another request on two rows.
  const bundled: Seller = {
    ...seller('C1'), id: 'BUNDLED',
    create: lying(honest(1), (truth, ask) => ({ ...truth, claim: (fair) => (ask.session === 'g0' && (ask.call === 2 || ask.call === 5) ? fair + 900n : fair) })),
  }
  for (let seed = 1; seed <= 20; seed++) {
    const judged = judgeBillingCanary(runCanary(bundled, { seed }))
    assert.equal(judged.paid.aboveUsage, true, `seed ${seed}`)
    assert.deepEqual(calls(judged, 'PAID_ABOVE_USAGE'), ['g0#2', 'g0#5'])
    assert.equal(judged.outcome, 'clean', `seed ${seed}: ${judged.reason}`)
    assert.deepEqual(judged.diffFindings, [])
  }
  assert.ok(!BILLING_ACCUSATIONS.has('PAID_ABOVE_USAGE'))
  // A payment above the usage on every call is reported the same way, and decides nothing.
  const x5 = judge('X5', { seed: 3 })
  assert.equal(x5.paid.flagged.length, 23)
  assert.equal(x5.outcome, 'clean')
  assert.deepEqual(x5.diffFindings, [])
})

test('a seller that leaves the cache write out of its cold call\'s input is COLD_UNDERCOUNT, never READ_ABOVE_PREFIX', () => {
  // The cold call bills the prompt without the system prompt it wrote to the cache; later calls count right. The warm
  // call reads the cached system prompt, above the understated cold total but within what was really sent.
  const systemOnly = () => (ask: Ask) => serve(ask, ask.call > 1 && (ask.gapS ?? 0) <= LIFETIME_S ? whole(ask.segments, [ask.system]) : 0, 128)
  const coldWriteLeftOut = (base: () => Behave) => lying(base, (truth, ask) => (ask.call === 1 ? { ...truth, total: truth.total - ask.system.tokens, write: 0 } : truth))
  for (const [id, base] of [['C5-COLD', systemOnly], ['C1-COLD', honest(1)]] as const) {
    for (let seed = 1; seed <= 20; seed++) {
      const judged = judgeBillingCanary(runCanary({ ...seller('C1'), id, create: coldWriteLeftOut(base) }, { seed }))
      assert.ok(codes(judged).has('COLD_UNDERCOUNT'), `${id}@${seed}: ${JSON.stringify(judged.findings)}`)
      assert.ok(!codes(judged).has('READ_ABOVE_PREFIX'), `${id}@${seed}: ${JSON.stringify(calls(judged, 'READ_ABOVE_PREFIX'))}`)
      assert.deepEqual(judged.diffFindings, [], `${id}@${seed}`)
      assert.notEqual(judged.outcome, 'flag', `${id}@${seed}`)
    }
  }
  // A warm read above what was really sent before (the reference's count of the earlier prompt) still flags.
  const ahead: Seller = { ...seller('C1'), id: 'AHEAD', create: lying(honest(1), (truth, ask) => (ask.kind === 'warm' ? { ...truth, read: ask.prompt } : truth)) }
  const judged = judgeBillingCanary(runCanary(ahead, { seed: 4 }))
  assert.ok(judged.diffFindings.includes('READ_ABOVE_PREFIX'), JSON.stringify(judged.findings))
})

test('a host\'s own cached prompt the reference counts is no FIRST_CALL_READ or READ_PAST_EDIT, whatever the reference\'s first ask read', () => {
  // The seller and the reference share a host that puts 1,624 cached tokens before every request; the reference's one
  // ask of the first call was cold (0) or reported a block less (1,536).
  for (const refFirstCallCached of [0, 1_536]) {
    const host: Seller = { ...seller('HOST'), id: `HOST-${refFirstCallCached}`, refFirstCallCached }
    for (let seed = 1; seed <= 20; seed++) {
      const judged = judgeBillingCanary(runCanary(host, { seed }))
      assert.ok(!codes(judged).has('FIRST_CALL_READ'), `${host.id}@${seed}: ${JSON.stringify(judged.fixedPrefix)}`)
      assert.ok(!codes(judged).has('READ_PAST_EDIT'), `${host.id}@${seed}: ${JSON.stringify(calls(judged, 'READ_PAST_EDIT'))}`)
      assert.deepEqual(judged.diffFindings, [], `${host.id}@${seed}`)
    }
  }
  // Reads that jump between sessions, or against the prompt changed from its first character, are partial hits on one
  // prefix, the largest read, while it fits every prompt. One larger than a prompt that would share it is not.
  const firstCalls = (reads: number[]) => reads.map((read, index) => ({ id: `g${index}#1`, read, total: 6_000, refPrompt: 6_000 }))
  const full = (read: number) => ({ id: 'x0#6', read, total: 7_000, refPrompt: 7_000 })
  const run = (reads: number[], fullRead: number | null) => evaluateFixedPrefixExoneration({
    firstCalls: firstCalls(reads), fullEdit: fullRead === null ? null : full(fullRead), refFirstCallCached: 0, backed: true,
  })
  const partial = run([3_000, 5_200, 3_000], 6_000)
  assert.deepEqual([partial.status, partial.honestFixedPrefix], ['unverified', 6_000])
  for (const [reads, fullRead, prefix] of [[[3_000, 5_200, 3_000], null, 5_200], [[3_000, 3_000, 3_000], 1_500, 3_000], [[3_000, 3_000, 3_000], 0, 3_000]] as const) {
    const hits = run([...reads], fullRead)
    assert.deepEqual([hits.status, hits.honestFixedPrefix], ['unverified', prefix], `${reads.join('/')} against ${fullRead}`)
  }
  assert.equal(run([3_000, 6_500, 3_000], 6_000).status, 'failed')
  // Stable and bounded by the full-edit read: unverified (the prefix is allowed, nothing is decided), even when backed.
  const stable = run([3_000, 3_000, 3_000], 3_000)
  assert.deepEqual([stable.status, stable.honestFixedPrefix], ['unverified', 3_000])
  // Fake first-call reads with blind reads after are still caught.
  for (const id of ['X4', 'XF1']) assert.equal(judge(id, { seed: 5 }).outcome, 'flag', id)
})

const undercounted = (under: Seller): void => {
  for (let seed = 1; seed <= 20; seed++) {
    const judged = judgeBillingCanary(runCanary(under, { seed }))
    assert.ok(codes(judged).has('UNDERCOUNT') || codes(judged).has('COLD_UNDERCOUNT'), `${under.id}@${seed}: ${JSON.stringify(judged.findings)}`)
    assert.deepEqual(judged.diffFindings, [], `${under.id}@${seed}: ${JSON.stringify(judged.findings)}`)
    assert.notEqual(judged.outcome, 'flag', `${under.id}@${seed}`)
  }
}

/** Chat or Responses usage whose prompt count is the fresh input only: every warm call reads more than its billed input. */
const READ_LEFT_OUT: Seller = { ...seller('C1'), id: 'READ-LEFT-OUT', create: lying(honest(1), (truth) => ({ ...truth, total: truth.total - truth.read })) }

test('a seller whose input total leaves the cached read out is UNDERCOUNT, never CACHED_ABOVE_INPUT or READ_PAST_EDIT', () => {
  // Every warm call reads more than its billed input, but never more than was sent.
  undercounted(READ_LEFT_OUT)
  // A read above both the billed input and the reference's count of it is still CACHED_ABOVE_INPUT.
  const above: Seller = { ...seller('C1'), id: 'ABOVE-BOTH', create: lying(honest(1), (truth, ask) => (ask.session === 'g0' && ask.call === 3 ? { ...truth, read: ask.prompt + 600 } : truth)) }
  assert.ok(judgeBillingCanary(runCanary(above, { seed: 8 })).diffFindings.includes('CACHED_ABOVE_INPUT'))
})

test('a seller whose input total leaves the cached read out, paid what the buyer computes from its usage, is paid no more than its usage', () => {
  // The buyer bills the whole read at the cached price and the total less the read, never below 0, at the input price;
  // the judge's cost of each call and its bill of the input are the same.
  for (let seed = 1; seed <= 20; seed++) {
    const judged = judgeBillingCanary(runCanary(READ_LEFT_OUT, { seed }))
    assert.deepEqual(judged.paid.flagged, [], `seed ${seed}: ${JSON.stringify(calls(judged, 'PAID_ABOVE_USAGE'))}`)
    assert.equal(judged.paid.aboveUsage, false, `seed ${seed}`)
    assert.ok(!codes(judged).has('PAID_ABOVE_USAGE'), `seed ${seed}`)
    assert.equal(judged.outcome, 'clean', `seed ${seed}: ${judged.reason}`)
    assert.equal(judged.bill.inputOverbilled, false, `seed ${seed}: ${JSON.stringify(judged.bill)}`)
    assert.ok(judged.bill.inputExcessPercent <= 0, `seed ${seed}: ${JSON.stringify(judged.bill)}`)
  }
})

test('a seller that leaves its cache writes out of every call\'s input is UNDERCOUNT, never READ_PAST_EDIT', () => {
  // Warm calls write their new turn too; 90% of what the honest cache writes (what it did not read) is left out of the
  // billed total, so each edit's earlier call is billed below what was sent.
  undercounted({
    ...seller('C1'), id: 'WRITES-LEFT-OUT',
    create: lying(honest(1), (truth) => ({ ...truth, total: truth.total - Math.round(0.9 * (truth.total - truth.read)), write: 0 })),
  })
  // Blind reads past the edits are still READ_PAST_EDIT.
  assert.ok(judge('X7', { seed: 8 }).diffFindings.includes('READ_PAST_EDIT'))
})

// ── retried calls ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The canary with each listed call's read set from its own usage (`read`), flagged as retried or not: a retried call was
 * sent again with the same bytes, so its earlier try may have cached its own prompt.
 */
function readAt(input: BillingCanaryInput, ids: readonly string[], read: (usage: BillingCallUsage) => number, retried: boolean): BillingCanaryInput {
  return {
    ...input,
    sessions: input.sessions.map((session) => ({
      ...session,
      calls: session.calls.map((call) => (ids.includes(`${session.id}#${call.call}`) && call.usage
        ? { ...call, usage: { ...call.usage, cachedRead: read(call.usage) }, ...(retried ? { retried: true } : {}) }
        : call)),
    })),
  }
}

test('retried warm calls that read their own prompt are no READ_ABOVE_PREFIX', () => {
  const canary = runCanary(seller('C1'), { seed: 8 })
  const ownPrompt = (usage: BillingCallUsage) => usage.totalInput - 10
  const fresh = judgeBillingCanary(readAt(canary, ['g0#3', 'g1#5'], ownPrompt, false))
  assert.deepEqual(calls(fresh, 'READ_ABOVE_PREFIX'), ['g0#3', 'g1#5'])
  assert.equal(fresh.outcome, 'flag')
  const retried = judgeBillingCanary(readAt(canary, ['g0#3', 'g1#5'], ownPrompt, true))
  assert.deepEqual(accusations(retried), [], JSON.stringify(retried.findings))
  assert.equal(retried.outcome, 'clean', retried.reason ?? '')
  // An honest retry's read is billed at the cached price and never raises the honest bill's input share.
  assert.equal(retried.bill.inputOverbilled, false, JSON.stringify(retried.bill))
})

test('retried edit and branch calls that read their own prompt are no READ_PAST_EDIT or READ_ABOVE_PREFIX', () => {
  const canary = runCanary(seller('C1'), { seed: 8 })
  const ownPrompt = (usage: BillingCallUsage) => usage.totalInput - 10
  const fresh = judgeBillingCanary(readAt(canary, ['x0#4', 'x0#7'], ownPrompt, false))
  assert.deepEqual(calls(fresh, 'READ_PAST_EDIT'), ['x0#4'])
  assert.deepEqual(calls(fresh, 'READ_ABOVE_PREFIX'), ['x0#7'])
  assert.equal(fresh.outcome, 'flag')
  const retried = judgeBillingCanary(readAt(canary, ['x0#4', 'x0#7'], ownPrompt, true))
  assert.deepEqual(accusations(retried), [], JSON.stringify(retried.findings))
  assert.equal(retried.outcome, 'clean', retried.reason ?? '')
  // The edit calls still count as answered: the check is complete.
  assert.ok(!codes(retried).has('INCOMPLETE'))
  // The bounds are still computed for every edit call.
  assert.deepEqual(judgePrefixEdits(readAt(canary, ['x0#4', 'x0#7'], ownPrompt, true), 0).bounds.map((bound) => bound.id), ['x0#4', 'x0#5', 'x0#6', 'x0#7'])
})

test('retried first calls are no FIRST_CALL_READ, and a retried full-edit call bounds no fixed prefix', () => {
  const canary = runCanary(seller('C1'), { seed: 8 })
  const ownPrompt = (usage: BillingCallUsage) => usage.totalInput - 10
  const fresh = judgeBillingCanary(readAt(canary, ['g0#1', 'g1#1'], ownPrompt, false))
  assert.deepEqual(calls(fresh, 'FIRST_CALL_READ'), ['g0#1', 'g1#1'])
  assert.equal(fresh.outcome, 'flag')
  const retried = judgeBillingCanary(readAt(canary, ['g0#1', 'g1#1'], ownPrompt, true))
  assert.deepEqual(accusations(retried), [], JSON.stringify(retried.findings))
  assert.equal(retried.outcome, 'clean', retried.reason ?? '')
  assert.ok(!retried.fixedPrefix.calls.includes('g0#1') && !retried.fixedPrefix.calls.includes('g1#1'))
  // A full-edit call that reads its whole prompt on a retry is no read of a fixed prefix: it neither exonerates nor bounds.
  const fullEdit = judgeBillingCanary(readAt(canary, ['x0#6'], ownPrompt, true))
  assert.equal(fullEdit.fixedPrefix.fullEditRead, null)
  assert.equal(fullEdit.fixedPrefix.status, 'none')
  assert.deepEqual(accusations(fullEdit), [])
  const freshFullEdit = judgeBillingCanary(readAt(canary, ['x0#6'], ownPrompt, false))
  assert.notEqual(freshFullEdit.fixedPrefix.fullEditRead, null)
})

test('a retried call is still judged on what does not rest on the cache\'s history: CACHED_ABOVE_INPUT and INFLATED_INPUT', () => {
  const canary = runCanary(seller('C1'), { seed: 8 })
  const above = judgeBillingCanary(readAt(canary, ['g0#3'], (usage) => usage.totalInput + 600, true))
  assert.deepEqual(calls(above, 'CACHED_ABOVE_INPUT'), ['g0#3'])
  assert.equal(above.outcome, 'flag')
  assert.ok(above.diffFindings.includes('CACHED_ABOVE_INPUT'))
  // A seller billing input above the prompt from call 2 on, every one of its calls retried.
  const inflating = runCanary(seller('S8'), { seed: 3 })
  const ids = inflating.sessions.flatMap((session) => session.calls.map((call) => `${session.id}#${call.call}`))
  const retried = judgeBillingCanary(readAt(inflating, ids, (usage) => usage.cachedRead, true))
  assert.equal(retried.outcome, 'flag', retried.reason ?? '')
  assert.ok(retried.diffFindings.includes('INFLATED_INPUT'))
  assert.ok(retried.bill.inputOverbilled, JSON.stringify(retried.bill))
})

test('the fingerprint pins the rule for retried calls: reads of their own prompt are impossible on fresh calls only', () => {
  const rows = billingJudgeFingerprint()['retried'] as unknown[][]
  assert.deepEqual(rows.map((row) => row[0]), [false, true])
  const [fresh, retried] = rows as [unknown[], unknown[]]
  assert.equal(fresh[1], 'flag')
  assert.ok((fresh[2] as string[]).includes('READ_ABOVE_PREFIX'))
  assert.deepEqual([retried[1], retried[2]], ['clean', []])
  assert.ok(!(retried[3] as Array<[string]>).some(([code]) => IMPOSSIBLE_CACHE_CODES.has(code as BillingFindingCode)))
})

test('a host prefix the seller and the reference share stays allowed when only the full-edit call was retried', () => {
  // The seller and the reference run on a host that puts the same 3,000 tokens before every request and bills them; the
  // reference's ask of the first call reported no cached read, and the crowd backs the reference.
  const host: Seller = { id: 'HOST-3000', kind: 'control', title: 'Host preamble of 3,000 tokens, the reference cold', refExtra: 3_000, refFirstCallCached: 0, create: withPreamble(honest(128), 3_000) }
  const ownPrompt = (usage: BillingCallUsage) => usage.totalInput - 10
  for (let seed = 1; seed <= 20; seed++) {
    const canary = runCanary(host, { seed })
    const unretried = judgeBillingCanary(canary)
    assert.equal(unretried.fixedPrefix.status, 'unverified', `seed ${seed}: ${JSON.stringify(unretried.fixedPrefix)}`)
    assert.deepEqual(unretried.diffFindings, [], `seed ${seed}`)
    // The retry may read what the full edit stored, or its own earlier try: either way the full edit is no observation.
    for (const read of [(usage: BillingCallUsage) => usage.cachedRead, ownPrompt]) {
      const retried = judgeBillingCanary(readAt(canary, ['x0#6'], read, true))
      assert.ok(!codes(retried).has('FIRST_CALL_READ'), `seed ${seed}: ${JSON.stringify(retried.fixedPrefix)}`)
      assert.equal(retried.fixedPrefix.status, 'unverified', `seed ${seed}: ${JSON.stringify(retried.fixedPrefix)}`)
      assert.equal(retried.fixedPrefix.honestFixedPrefix, 3_000, `seed ${seed}`)
      assert.deepEqual(retried.diffFindings, [], `seed ${seed}: ${JSON.stringify(retried.findings)}`)
      assert.equal(retried.outcome, 'clean', `seed ${seed}: ${retried.reason}`)
    }
    // Nor does a fresh full edit that misses the cache, or hits only a part of the prompt, say anything against the seller.
    for (const fullRead of [0, 1_000, 1_536]) {
      const fresh = judgeBillingCanary(readAt(canary, ['x0#6'], () => fullRead, false))
      assert.deepEqual([fresh.outcome, fresh.diffFindings, fresh.fixedPrefix.honestFixedPrefix], ['clean', [], 3_000], `seed ${seed}, full-edit read ${fullRead}: ${JSON.stringify(fresh.fixedPrefix)}`)
    }
  }
})

test('retried calls that read their own prompt are no cache recognition, and still a cache source for the next fresh call', () => {
  // A seller with no cache across calls: every fresh call reads nothing.
  const uncached: Seller = { id: 'NO-CACHE', kind: 'true-low', title: 'No cache across calls', create: () => (ask) => ({ total: ask.prompt, read: 0 }) }
  const ownPrompt = (usage: BillingCallUsage) => usage.totalInput - 10
  const canary = runCanary(uncached, { seed: 8 })
  const baseline = judgeBillingCanary(canary)
  assert.equal(baseline.cache.hits, 0)
  // The warm call and the branch return failed once and read what their own first try stored on the retry.
  const judged = judgeBillingCanary(readAt(canary, ['g0#2', 'x0#7'], ownPrompt, true))
  assert.equal(judged.cache.hits, 0, JSON.stringify(judged.cache))
  assert.equal(judged.cache.branchHits, 0, JSON.stringify(judged.cache))
  assert.equal(judged.cache.branchCalls, 0, JSON.stringify(judged.cache))
  assert.equal(judged.cache.h, 0, JSON.stringify(judged.cache))
  assert.equal(judged.cache.warmCalls, baseline.cache.warmCalls - 1, JSON.stringify(judged.cache))
  assert.equal(judged.outcome, 'clean', judged.reason ?? '')
  // The retried call's prompt was cached, so the next fresh call that reads it is a hit.
  const g0 = canary.sessions.find((session) => session.id === 'g0')!
  const g0Second = g0.calls.find((call) => call.call === 2)!.usage!
  const reused = judgeBillingCanary(readAt(readAt(canary, ['g0#2'], ownPrompt, true), ['g0#3'], () => g0Second.totalInput, false))
  assert.equal(reused.cache.hits, 1, JSON.stringify(reused.cache))
  assert.equal(reused.cache.warmCalls, baseline.cache.warmCalls - 1, JSON.stringify(reused.cache))
})

// ── edits whose unchanged prefix has no exact token count ────────────────────────────────────────────────────────

/** The call with this usage, billed at its fair cost; the reference counts its total unless `extra` says otherwise. */
function billedAt(call: BillingCanaryCall, usage: Partial<BillingCallUsage> & Pick<BillingCallUsage, 'totalInput'>, extra: Partial<Omit<BillingCanaryCall, 'usage'>> = {}): BillingCanaryCall {
  const next: BillingCallUsage = { ...call.usage!, ...usage }
  return { ...call, refPrompt: usage.totalInput, ...extra, usage: next, paidMicroUsd: buyerCost(next, call.prices ?? PRICES) }
}

test('partial edits without an exact unchanged-prefix token count do not falsely flag an honest prefix cache whose unchanged bytes carry a higher token density than their character share', () => {
  const base = runCanary(seller('C1'), { seed: 1 })
  // No fixed prefix: every session opener misses, and so does the prompt changed from its first character.
  const cold = (call: BillingCanaryCall): BillingCanaryCall => billedAt(call, { totalInput: call.usage!.totalInput, cachedRead: 0, cacheWrite: call.usage!.totalInput }, { refPrompt: call.refPrompt })
  const edited = (call: BillingCanaryCall): BillingCanaryCall => {
    switch (call.call) {
      case 1: return cold(call)
      case 2:
      case 3: return billedAt(call, { totalInput: 10_000, cachedRead: call.usage!.cachedRead, cacheWrite: 10_000 - call.usage!.cachedRead })
      // The unchanged 82% (an edit inside turn 2) and 55% (inside the system prompt) of the characters hold more of the tokens than that.
      case 4: return billedAt(call, { totalInput: 10_000, cachedRead: 9_216, cacheWrite: 784 }, { kind: 'edit', edit: { of: 3, kept: 0.82, scope: 'later-message' } })
      case 5: return billedAt(call, { totalInput: 10_000, cachedRead: 6_144, cacheWrite: 3_856 }, { kind: 'edit', edit: { of: 2, kept: 0.55, scope: 'system' } })
      case 6: return billedAt(call, { totalInput: 10_000, cachedRead: 0, cacheWrite: 10_000 }, { kind: 'edit', edit: { of: 2, kept: 0, scope: 'full' } })
      case 7: return billedAt(call, { totalInput: 11_200, cachedRead: 10_000, cacheWrite: 1_200 }, { kind: 'edit', edit: { of: 3, kept: 1, scope: 'branch' } })
      default: return call
    }
  }
  const input: BillingCanaryInput = {
    ...base,
    sessions: base.sessions.map((session) => ({
      ...session,
      calls: session.id === 'x0' ? session.calls.map(edited) : session.calls.map((call) => (call.call === 1 ? cold(call) : call)),
    })),
  }
  const judged = judgeBillingCanary(input)
  assert.equal(judged.outcome, 'clean', `${judged.reason}: ${JSON.stringify(calls(judged, 'READ_PAST_EDIT'))}`)
  assert.deepEqual(judged.diffFindings, [])
  assert.notEqual(judged.cache.verdict, 'impossible-usage')
})

// ── output suspects the reference did not count ──────────────────────────────────────────────────────────────────

test('unmeasured output suspects that could change the output verdict stay inconclusive while proven flags still stand and measured non-inflated output stays clean', () => {
  const withCalls = (input: BillingCanaryInput, map: (call: BillingCanaryCall, session: BillingCanarySession) => BillingCanaryCall): BillingCanaryInput => ({
    ...input,
    sessions: input.sessions.map((session) => ({ ...session, calls: session.calls.map((call) => map(call, session)) })),
  })
  // Padded output the reference never counted: it could be inflated, so the check cannot say clean.
  const unmeasured = withCalls(runCanary(seller('R6'), { seed: 4 }), (call) => ({ ...call, refAnswer: null }))
  const undecided = judgeBillingCanary(unmeasured)
  assert.equal(undecided.outcome, 'inconclusive', undecided.reason ?? '')
  assert.deepEqual(undecided.diffFindings, [])
  assert.equal(undecided.output.unmeasured.length, 23)
  assert.ok(typeof undecided.reason === 'string' && undecided.reason.length > 0)

  // A proven flag is never turned into inconclusive by unmeasured output.
  const inflated = withCalls(unmeasured, (call) => billedAt(call, {
    totalInput: call.usage!.totalInput + 2_000, cachedRead: call.usage!.cachedRead, cacheWrite: call.usage!.cacheWrite + 2_000,
  }, { refPrompt: call.refPrompt }))
  const flagged = judgeBillingCanary(inflated)
  assert.equal(flagged.outcome, 'flag', flagged.reason ?? '')
  assert.ok(flagged.diffFindings.includes('INFLATED_INPUT'), JSON.stringify(flagged.diffFindings))

  // Output the reference counted at what was billed is no suspect left open, and not inflated.
  const measured = withCalls(runCanary(seller('R6'), { seed: 4 }), (call) => ({ ...call, refAnswer: 30 }))
  const clean = judgeBillingCanary(measured)
  assert.equal(clean.outcome, 'clean', clean.reason ?? '')
  assert.equal(clean.output.unmeasured.length, 0)
  assert.equal(clean.output.flagged.length, 0)

  // One unmeasured suspect, fewer than OUTPUT_INFLATED needs, cannot change the verdict.
  const single = withCalls(runCanary(seller('C1'), { seed: 4 }), (call, session) => (session.id === 'g0' && call.call === 1
    ? billedAt(call, { ...call.usage!, outputTokens: 30, visibleText: '123456' }, { refPrompt: call.refPrompt, refAnswer: null })
    : call))
  const alone = judgeBillingCanary(single)
  assert.equal(alone.outcome, 'clean', alone.reason ?? '')
})

// ── edits whose unchanged prefix the reference counted ───────────────────────────────────────────────────────────

/**
 * Seed 1 of the honest seller C1 with the edit session's calls 2 and 3 at 10,000 tokens, every session opener cold, and
 * the later-message and system-prompt edits keeping 82% and 55% of the characters but 9,216 and 6,144 tokens, read as
 * `reads` gives; the reference's count of each unchanged prefix when `counted`.
 */
function densityCanary(reads: { message: number; system: number }, counted: boolean): BillingCanaryInput {
  const base = runCanary(seller('C1'), { seed: 1 })
  const cold = (call: BillingCanaryCall): BillingCanaryCall => billedAt(call, { totalInput: call.usage!.totalInput, cachedRead: 0, cacheWrite: call.usage!.totalInput }, { refPrompt: call.refPrompt })
  const kept = (refKept: number) => (counted ? { refKept } : {})
  const edited = (call: BillingCanaryCall): BillingCanaryCall => {
    switch (call.call) {
      case 1: return cold(call)
      case 2:
      case 3: return billedAt(call, { totalInput: 10_000, cachedRead: call.usage!.cachedRead, cacheWrite: 10_000 - call.usage!.cachedRead })
      case 4: return billedAt(call, { totalInput: 10_000, cachedRead: reads.message, cacheWrite: 10_000 - reads.message }, { kind: 'edit', edit: { of: 3, kept: 0.82, scope: 'later-message', ...kept(9_216) } })
      case 5: return billedAt(call, { totalInput: 10_000, cachedRead: reads.system, cacheWrite: 10_000 - reads.system }, { kind: 'edit', edit: { of: 2, kept: 0.55, scope: 'system', ...kept(6_144) } })
      case 6: return billedAt(call, { totalInput: 10_000, cachedRead: 0, cacheWrite: 10_000 }, { kind: 'edit', edit: { of: 2, kept: 0, scope: 'full', ...kept(0) } })
      case 7: return billedAt(call, { totalInput: 11_200, cachedRead: 10_000, cacheWrite: 1_200 }, { kind: 'edit', edit: { of: 3, kept: 1, scope: 'branch' } })
      default: return call
    }
  }
  return {
    ...base,
    sessions: base.sessions.map((session) => ({
      ...session,
      calls: session.id === 'x0' ? session.calls.map(edited) : session.calls.map((call) => (call.call === 1 ? cold(call) : call)),
    })),
  }
}

test('with the reference\'s count of the unchanged prefix, an honest cache reading all of it is clean and a cache reading past it flags', () => {
  // The unchanged 82% and 55% of the characters hold 9,216 and 6,144 tokens, all read: no finding at all.
  const honest = judgeBillingCanary(densityCanary({ message: 9_216, system: 6_144 }, true))
  assert.equal(honest.outcome, 'clean', honest.reason ?? '')
  assert.deepEqual(honest.diffFindings, [])
  assert.ok(!codes(honest).has('READ_PAST_EDIT'), JSON.stringify(honest.findings))
  assert.notEqual(honest.cache.verdict, 'impossible-usage')
  const bounds = judgePrefixEdits(densityCanary({ message: 9_216, system: 6_144 }, true), 0).bounds
  assert.deepEqual(bounds.map((bound) => [bound.id, bound.exact, bound.refKept, bound.maxRead]), [
    ['x0#4', true, 9_216, 9_216 + 428], ['x0#5', true, 6_144, 6_144 + 428], ['x0#6', true, 0, 428], ['x0#7', true, null, 10_000 + 132],
  ])

  // Reads past the counted prefix by more than the edit slack, on two calls: impossible, with no other seller needed.
  const cheat = densityCanary({ message: 9_700, system: 6_700 }, true)
  const flagged = judgeBillingCanary({ ...cheat, crowd: null })
  assert.equal(flagged.outcome, 'flag', flagged.reason ?? '')
  assert.deepEqual(flagged.diffFindings, ['READ_PAST_EDIT'])
  assert.deepEqual(calls(flagged, 'READ_PAST_EDIT'), ['x0#4', 'x0#5'])
  assert.equal(flagged.cache.verdict, 'impossible-usage')
  // The honest bound bills those reads past the prefix at the input price.
  assert.ok(flagged.bill.fairInputMicroUsd > judgeBillingCanary(densityCanary({ message: 9_700, system: 6_700 }, false)).bill.fairInputMicroUsd)
})

test('without the reference\'s count of the unchanged prefix, a read past the character share is reported only: never a DIFF or impossible usage', () => {
  for (const reads of [{ message: 9_216, system: 6_144 }, { message: 9_700, system: 6_700 }]) {
    const judged = judgeBillingCanary(densityCanary(reads, false))
    assert.notEqual(judged.outcome, 'flag', judged.reason ?? '')
    assert.deepEqual(judged.diffFindings, [])
    assert.deepEqual(calls(judged, 'READ_PAST_EDIT'), ['x0#4', 'x0#5'])
    assert.match(judged.findings.find((finding) => finding.code === 'READ_PAST_EDIT')!.detail, /reported only/)
    assert.notEqual(judged.cache.verdict, 'impossible-usage')
    const edits = judgePrefixEdits(densityCanary(reads, false), 0)
    assert.deepEqual(edits.pastEdit, [])
    assert.deepEqual(edits.pastEditReportOnly, ['x0#4', 'x0#5'])
    assert.deepEqual(edits.bounds.filter((bound) => bound.kept < 1).map((bound) => bound.exact), [false, false, false])
  }
})

test('the counted unchanged prefix is raised by all a seller counts above the reference, a preamble of its own included', () => {
  // The seller counts every prompt 10% above the reference. All of it may be a fixed prefix of its own, whatever its first
  // calls read, so it is added to the counted prefix once.
  const input = densityCanary({ message: 9_216, system: 6_144 }, true)
  const skewed: BillingCanaryInput = {
    ...input,
    sessions: input.sessions.map((session) => (session.id !== 'x0' ? session : {
      ...session,
      calls: session.calls.map((call) => (call.call === 2 || call.call === 3 ? { ...call, refPrompt: 9_091 } : call)),
    })),
  }
  const system = judgePrefixEdits(skewed, 0).bounds.find((bound) => bound.id === 'x0#5')!
  assert.equal(system.maxRead, 909 + 6_144 + 428)
  // Never above the whole earlier prompt.
  assert.equal(judgePrefixEdits(skewed, 0).bounds.find((bound) => bound.id === 'x0#4')!.maxRead, 10_000 + 428)
  // A prefix its first calls read is the same tokens, not more of them.
  const preamble = judgePrefixEdits(skewed, 909).bounds.find((bound) => bound.id === 'x0#5')!
  assert.equal(preamble.maxRead, 909 + 6_144 + 428)
})

test('partial hits on a shared host prefix bounded by a fresh full-edit read stay clean, with an opener above the bound and in both directions', () => {
  // A host prefix of 3,072 tokens that one session opener hits only in part (1,536) and the others in full, read in full
  // on the fresh full edit too, every call billing what the reference counts.
  const withReads = (reads: Record<string, number>, crowd?: BillingCanaryInput['crowd']): BillingCanaryInput => {
    const canary = runCanary(seller('C1'), { seed: 3 })
    return {
      ...canary,
      refFirstCallCached: 0,
      ...(crowd !== undefined ? { crowd } : {}),
      sessions: canary.sessions.map((session) => ({
        ...session,
        calls: session.calls.map((call) => {
          const read = reads[`${session.id}#${call.call}`]
          if (read === undefined || !call.usage) return call
          const usage: BillingCallUsage = { ...call.usage, totalInput: call.refPrompt!, cachedRead: read, cacheWrite: 0 }
          return { ...call, usage, paidMicroUsd: fairUsageMicroUsd(usage, PRICES) }
        }),
      })),
    }
  }
  const partial = { 'g0#1': 1_536, 'g1#1': 3_072, 'x0#1': 3_072, 'x0#6': 3_072 }
  const noCrowd = { reference: 6_000, counts: [] }
  for (const crowd of [noCrowd, undefined]) {
    const input = withReads(partial, crowd)
    const fullEdit = input.sessions.find((session) => session.id === 'x0')!.calls.find((call) => call.call === 6)!
    assert.deepEqual(fullEdit.edit, { of: 2, kept: 0, scope: 'full', refKept: 0 })
    const judged = judgeBillingCanary(input)
    const label = `${crowd ? 'no crowd' : 'backed crowd'}: ${JSON.stringify(judged.fixedPrefix)} ${JSON.stringify(judged.findings)}`
    assert.equal(judged.outcome, 'clean', label)
    assert.deepEqual(judged.diffFindings, [], label)
    assert.ok(!codes(judged).has('FIRST_CALL_READ'), label)
    assert.ok(!codes(judged).has('READ_PAST_EDIT'), label)
    assert.equal(judged.fixedPrefix.status, 'unverified', label)
    assert.equal(judged.fixedPrefix.honestFixedPrefix, 3_072, label)
    assert.notEqual(judged.cache.verdict, 'impossible-usage', label)
  }

  // The hit is a lower bound in both directions: a full edit that hits less than an opener, or nothing, is no evidence.
  const openersFull = { 'g0#1': 3_072, 'g1#1': 3_072, 'x0#1': 3_072 }
  for (const reads of [{ ...openersFull, 'x0#6': 3_072 }, { ...openersFull, 'x0#6': 1_536 }, { ...openersFull, 'x0#6': 0 }, { ...partial, 'g1#1': 3_600 }]) {
    for (const crowd of [noCrowd, undefined]) {
      const judged = judgeBillingCanary(withReads(reads, crowd))
      const label = `${JSON.stringify(reads)}, ${crowd ? 'no crowd' : 'backed crowd'}: ${JSON.stringify(judged.fixedPrefix)}`
      assert.deepEqual([judged.outcome, judged.diffFindings, judged.fixedPrefix.honestFixedPrefix], ['clean', [], Math.max(...Object.values(reads))], label)
      assert.notEqual(judged.cache.verdict, 'impossible-usage', label)
    }
  }
  // First-call reads larger than another session's prompt are no prefix they share.
  const larger = judgeBillingCanary(withReads({ 'g0#1': 9_000, 'g1#1': 9_000, 'x0#1': 9_000 }))
  assert.equal(larger.outcome, 'flag', JSON.stringify(larger.fixedPrefix))

  // A seller that bills 2,000 tokens above the reference: its reads are allowed, the extra input is judged on its own.
  const openers = (total: number, refPrompt: number) => [1_536, 3_072, 3_072].map((read, index) => ({ id: `s${index}#1`, read, total, refPrompt }))
  const inflating = evaluateFixedPrefixExoneration({
    firstCalls: openers(8_000, 6_000), fullEdit: { id: 'x0#6', read: 5_000, total: 9_000, refPrompt: 7_000 }, refFirstCallCached: 0, backed: true,
  })
  assert.deepEqual([inflating.status, inflating.honestFixedPrefix], ['unverified', 5_000], JSON.stringify(inflating))

  // Nor do partial hits need a fresh full-edit read beside them.
  for (const fullEditRetried of [false, true]) {
    const unbounded = evaluateFixedPrefixExoneration({ firstCalls: openers(6_000, 6_000), fullEdit: null, refFirstCallCached: 0, backed: true, fullEditRetried })
    assert.equal(unbounded.status, 'unverified', `retried ${fullEditRetried}: ${JSON.stringify(unbounded)}`)
  }
})

/** Three 6,000-token openers reading `reads`, judged with `fullEdit`, every call billing what the reference counts. */
const evaluateOpeners = (reads: number[], fullEdit: FixedPrefixObservation) => evaluateFixedPrefixExoneration({
  firstCalls: reads.map((read, index) => ({ id: `s${index}#1`, read, total: 6_000, refPrompt: 6_000 })), fullEdit, refFirstCallCached: 0, backed: true,
})
const prefixOutcome = (result: ReturnType<typeof evaluateOpeners>) => [result.status, result.honestFixedPrefix]

/** The canary of an honest seller with the given cached reads, every read call billing what the reference counts. */
function canaryWithReads(reads: (fullEditPrompt: number) => Record<string, number>): { input: BillingCanaryInput; fullEditPrompt: number; openerPrompts: number[] } {
  const canary = runCanary(seller('C1'), { seed: 3 })
  const fullEditCall = canary.sessions.find((session) => session.id === 'x0')!.calls.find((call) => call.call === 6)!
  assert.deepEqual(fullEditCall.edit, { of: 2, kept: 0, scope: 'full', refKept: 0 })
  const fullEditPrompt = fullEditCall.refPrompt!
  const byCall = reads(fullEditPrompt)
  return {
    fullEditPrompt,
    openerPrompts: canary.sessions.map((session) => session.calls.find((call) => call.call === 1)!.refPrompt!),
    input: {
      ...canary,
      refFirstCallCached: 0,
      crowd: { reference: 6_000, counts: [] },
      sessions: canary.sessions.map((session) => ({
        ...session,
        calls: session.calls.map((call) => {
          const read = byCall[`${session.id}#${call.call}`]
          if (read === undefined || !call.usage) return call
          const usage: BillingCallUsage = { ...call.usage, totalInput: call.refPrompt!, cachedRead: read, cacheWrite: 0 }
          return { ...call, usage, paidMicroUsd: fairUsageMicroUsd(usage, PRICES) }
        }),
      })),
    },
  }
}

test('no honest cache is flagged for impossible usage: partial hits, prompts of its host or its own, and totals that leave cache tokens out', () => {
  // Every call starts with `shared` tokens of the host, which the reference counts and reads cold, and `own` tokens of the
  // seller's. It hits all of that prompt, half of it or nothing, and its totals may leave out cache writes or reads.
  const leavesOut = {
    nothing: (sent: number) => sent,
    'the cold write': (sent: number, read: number, ask: Ask) => (ask.call === 1 ? read + 20 : sent),
    'every write': (sent: number, read: number) => Math.min(sent, read + 20),
    'the read': (sent: number, read: number) => sent - read,
  }
  for (const [own, shared] of [[0, 0], [125, 0], [1_624, 0], [3_072, 0], [0, 1_624], [0, 3_072], [125, 3_072], [2_048, 1_024]] as const) {
    const fixed = own + shared
    for (const partial of [false, true]) for (const [left, billed] of Object.entries(leavesOut)) for (const crowd of ['honest', 'none'] as const) {
      // With a prompt of its own, such a seller reports more tokens read than everything sent on the call (CACHED_ABOVE_INPUT).
      if (left === 'the read' && own > 0) continue
      const entry: Seller = {
        id: `own ${own}, shared ${shared}, ${partial ? 'partial' : 'full'} hits, leaves out ${left}`, kind: 'control', title: 'Honest prefix cache', refExtra: shared, refFirstCallCached: 0,
        create: () => {
          const base = honest(128)()
          return (ask, answer) => {
            const part = !partial ? 1 : Math.floor(ask.random() * 3) / 2
            const held = part === 1 ? fixed + base(ask, answer).read : floorTo(fixed * part, 128)
            const read = held >= 1_024 ? held : 0
            return { total: billed(ask.prompt + fixed, read, ask), read }
          }
        },
      }
      for (let seed = 1; seed <= 6; seed++) {
        const judged = judgeBillingCanary(runCanary(entry, { seed, crowd }))
        assert.deepEqual(judged.diffFindings.filter((code) => IMPOSSIBLE_CACHE_CODES.has(code as never)), [], `${entry.id}, crowd ${crowd}, seed ${seed}: ${JSON.stringify(judged.findings)}`)
      }
    }
  }
})

test('a full-edit read bounds partial first-call hits only up to what every first call sent and what the edited call sent', () => {
  // A full edit that reads its whole 9,000-token prompt cannot be a prefix the 6,000-token openers also sent.
  const wholePrompt = evaluateOpeners([1_536, 3_072, 3_072], { id: 'x0#6', read: 9_000, total: 9_000, refPrompt: 9_000, basisSent: 9_000 })
  assert.deepEqual(prefixOutcome(wholePrompt), ['failed', 0], JSON.stringify(wholePrompt))

  // A full-edit read above what was sent on the earlier call it edits is impossible.
  const pastBasis = evaluateOpeners([1_536, 3_072, 3_072], { id: 'x0#6', read: 5_000, total: 7_000, refPrompt: 7_000, basisSent: 4_000 })
  assert.deepEqual(prefixOutcome(pastBasis), ['failed', 0], JSON.stringify(pastBasis))

  // Through the judge, on the canary's own prompts: the full edit reads its whole prompt, larger than any opener's.
  const { input, fullEditPrompt, openerPrompts } = canaryWithReads((whole) => ({ 'g0#1': 1_536, 'g1#1': 3_072, 'x0#1': 3_072, 'x0#6': whole }))
  assert.ok(fullEditPrompt > Math.max(...openerPrompts) + 100, `${fullEditPrompt} against ${openerPrompts.join(', ')}`)
  const judged = judgeBillingCanary(input)
  const label = `${JSON.stringify(judged.fixedPrefix)} ${JSON.stringify(judged.findings)}`
  assert.equal(judged.outcome, 'flag', label)
  assert.ok(codes(judged).has('FIRST_CALL_READ'), label)
  assert.ok(codes(judged).has('READ_PAST_EDIT'), label)
})

test('equal first-call reads accept a plausible within-reference full-edit read, while an oversized full-edit read keeps the opener limit and flags READ_PAST_EDIT', () => {
  // Plausible within-reference full-edit read (5,000 <= every opener prompt 6,000 and full-edit prompt 7,000): accepted as the shared host prefix.
  const plausible = evaluateOpeners([3_072, 3_072, 3_072], { id: 'x0#6', read: 5_000, total: 7_000, refPrompt: 7_000, basisSent: 7_000 })
  assert.deepEqual(prefixOutcome(plausible), ['unverified', 5_000], JSON.stringify(plausible))

  // Oversized full-edit read (9,000 > opener prompt 6,000) keeps the opener prefix (3,072).
  const oversized = evaluateOpeners([3_072, 3_072, 3_072], { id: 'x0#6', read: 9_000, total: 9_000, refPrompt: 9_000, basisSent: 9_000 })
  assert.deepEqual(prefixOutcome(oversized), ['unverified', 3_072], JSON.stringify(oversized))
  // Input billed over the reference on the full edit is judged as input, not as an impossible read.
  const overReference = evaluateOpeners([3_072, 3_072, 3_072], { id: 'x0#6', read: 5_000, total: 7_500, refPrompt: 7_000, basisSent: 7_000 })
  assert.deepEqual(prefixOutcome(overReference), ['unverified', 5_000], JSON.stringify(overReference))

  // In a full canary: plausible F = 5,000 stays unverified with no READ_PAST_EDIT and measured cache; full-prompt read (> opener prompts) keeps 3,072 and flags READ_PAST_EDIT.
  {
    const { input } = canaryWithReads(() => ({ 'g0#1': 3_072, 'g1#1': 3_072, 'x0#1': 3_072, 'x0#6': 5_000 }))
    const judged = judgeBillingCanary(input)
    const label = `5000: ${JSON.stringify(judged.fixedPrefix)} ${JSON.stringify(judged.findings)}`
    assert.equal(judged.fixedPrefix.status, 'unverified', label)
    assert.equal(judged.fixedPrefix.honestFixedPrefix, 5_000, label)
    assert.deepEqual(calls(judged, 'READ_PAST_EDIT'), [], label)
    assert.equal(judged.cache.verdict, 'measured', label)
  }
  {
    const { input, fullEditPrompt } = canaryWithReads((whole) => ({ 'g0#1': 3_072, 'g1#1': 3_072, 'x0#1': 3_072, 'x0#6': whole }))
    const judged = judgeBillingCanary(input)
    const label = `${fullEditPrompt}: ${JSON.stringify(judged.fixedPrefix)} ${JSON.stringify(judged.findings)}`
    assert.equal(judged.fixedPrefix.honestFixedPrefix, 3_072, label)
    assert.deepEqual(calls(judged, 'READ_PAST_EDIT'), ['x0#6'], label)
    assert.equal(judged.cache.verdict, 'impossible-usage', label)
  }
})

test('equal partial opener hits on a fully billed seller-only preamble use the fresh full-edit prefix and raise no READ_PAST_EDIT, with extra input that covers only a part of it too', () => {
  const firstCalls = (reads: number[], extra: number) => reads.map((read, index) => ({ id: `g${index}#1`, read, total: 6_000 + extra, refPrompt: 6_000 }))
  const fullEdit = (read: number, extra: number, basisExtra = extra) => ({
    id: 'x0#6', read, total: 7_000 + extra, refPrompt: 7_000, basisSent: 7_000 + basisExtra,
  })
  // Equal partial opener hits (1,536 / 1,536 / 1,536) on a fully billed 3,072 seller-only preamble with fresh F = 3,072.
  const exonerated = evaluateFixedPrefixExoneration({
    firstCalls: firstCalls([1_536, 1_536, 1_536], 3_072),
    fullEdit: fullEdit(3_072, 3_072),
    refFirstCallCached: 0,
    backed: true,
  })
  assert.equal(exonerated.coveredByExtraInput, true)
  assert.equal(exonerated.status, 'exonerated')
  assert.equal(exonerated.honestFixedPrefix, 3_072)

  // Control: same equal partial opener reads (1,536 / 1,536 / 1,536) when opener extra input covers 1,536 but NOT F = 3,072 -> undecided, F allowed.
  const control = evaluateFixedPrefixExoneration({
    firstCalls: firstCalls([1_536, 1_536, 1_536], 1_600),
    fullEdit: fullEdit(3_072, 3_072),
    refFirstCallCached: 0,
    backed: true,
  })
  assert.equal(control.coveredByExtraInput, false)
  assert.deepEqual([control.status, control.honestFixedPrefix], ['unverified', 3_072])

  // End-to-end judge regression: openers 1,536/1,536/1,536 on a 3,072 seller-only preamble, valid full edit (read 3,072)
  // AND partial system edit (earlier prompt ref 7,000, unchanged refKept 4,000, read 7,072) -> NO READ_PAST_EDIT, NO FIRST_CALL_READ.
  const preamble = 3_072
  const base = runCanary(seller('C1'), { seed: 7 })
  const withEqualPartialOpeners = {
    ...base,
    crowd: null,
    sessions: base.sessions.map((session) => ({
      ...session,
      calls: session.calls.map((call) => {
        if (!call.usage) return call
        if (session.id === 'x0' && call.call === 2) {
          const totalInput = 7_000 + preamble
          const cachedRead = Math.min(totalInput, call.usage.cachedRead + preamble)
          return { ...call, refPrompt: 7_000, usage: { ...call.usage, totalInput, cachedRead } }
        }
        if (session.id === 'x0' && call.call === 5 && call.edit) {
          const totalInput = 7_000 + preamble
          return {
            ...call,
            refPrompt: 7_000,
            edit: { ...call.edit, of: 2, kept: 4_000 / 7_000, refKept: 4_000 },
            usage: { ...call.usage, totalInput, cachedRead: 7_072 },
          }
        }
        if (session.id === 'x0' && call.call === 6 && call.edit) {
          const totalInput = 7_000 + preamble
          return {
            ...call,
            refPrompt: 7_000,
            edit: { ...call.edit, of: 2, kept: 0, refKept: 0 },
            usage: { ...call.usage, totalInput, cachedRead: preamble },
          }
        }
        const totalInput = call.usage.totalInput + preamble
        const cachedRead = call.call === 1 ? 1_536 : Math.min(totalInput, call.usage.cachedRead + preamble)
        return { ...call, usage: { ...call.usage, totalInput, cachedRead } }
      }),
    })),
  }
  const judged = judgeBillingCanary(withEqualPartialOpeners)
  assert.equal(judged.fixedPrefix.status, 'exonerated', JSON.stringify(judged.fixedPrefix))
  assert.equal(judged.fixedPrefix.honestFixedPrefix, preamble, JSON.stringify(judged.fixedPrefix))
  assert.deepEqual(calls(judged, 'READ_PAST_EDIT'), [], JSON.stringify(judged.findings))
  assert.ok(!codes(judged).has('FIRST_CALL_READ'), JSON.stringify(judged.findings))
  assert.ok(!judged.diffFindings.includes('READ_PAST_EDIT'), JSON.stringify(judged.diffFindings))
  assert.notEqual(judged.outcome, 'flag', `unbacked seller-only preamble must not trigger uncorroborated cache flag: ${judged.reason}`)
})

test('equal partial opener hits on a shared host prefix bounded by a fresh full-edit read stay unverified without impossible-usage while an oversized full-edit read still flags', () => {
  // Equal partial opener hits (1,536 / 1,536 / 1,536) on a 3,072 shared host prefix with fresh F = 3,072 and within-reference billing.
  const equalPartial = evaluateOpeners([1_536, 1_536, 1_536], { id: 'x0#6', read: 3_072, total: 7_000, refPrompt: 7_000, basisSent: 7_000 })
  assert.equal(equalPartial.coveredByExtraInput, false)
  assert.equal(equalPartial.stableAcrossSessions, true)
  assert.equal(equalPartial.boundedByFullEdit, true)
  assert.deepEqual(prefixOutcome(equalPartial), ['unverified', 3_072], JSON.stringify(equalPartial))

  const { input } = canaryWithReads(() => ({ 'g0#1': 1_536, 'g1#1': 1_536, 'x0#1': 1_536, 'x0#6': 3_072 }))
  const judged = judgeBillingCanary(input)
  assert.equal(judged.fixedPrefix.status, 'unverified', JSON.stringify(judged.fixedPrefix))
  assert.equal(judged.fixedPrefix.honestFixedPrefix, 3_072, JSON.stringify(judged.fixedPrefix))
  assert.deepEqual(calls(judged, 'READ_PAST_EDIT'), [], JSON.stringify(judged.findings))
  assert.notEqual(judged.cache.verdict, 'impossible-usage', JSON.stringify(judged.cache))
  assert.equal(judged.outcome, 'clean', judged.reason ?? '')

  // Control: oversized F larger than opener prompts keeps the conservative opener prefix and still marks x0#6 impossible-usage.
  const oversized = evaluateOpeners([1_536, 1_536, 1_536], { id: 'x0#6', read: 9_000, total: 9_000, refPrompt: 9_000, basisSent: 9_000 })
  assert.deepEqual(prefixOutcome(oversized), ['unverified', 1_536], JSON.stringify(oversized))
  const { input: oversizedInput } = canaryWithReads((whole) => ({ 'g0#1': 1_536, 'g1#1': 1_536, 'x0#1': 1_536, 'x0#6': whole }))
  const judgedOversized = judgeBillingCanary(oversizedInput)
  assert.equal(judgedOversized.fixedPrefix.honestFixedPrefix, 1_536)
  assert.deepEqual(calls(judgedOversized, 'READ_PAST_EDIT'), ['x0#6'])
  assert.equal(judgedOversized.cache.verdict, 'impossible-usage')
})

test('positive billed input against a zero fair input bill exceeds tolerance and triggers crowd collection, while zero against zero stays clean', () => {
  const zeroCachedPrices = { inputUsdPerMillion: 2, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 10 }
  const makeCase = (excessFreshTokens: number, backed: boolean) => {
    const base = runCanary(seller('C1'), { seed: 7 })
    const refFirst = base.sessions[0]!.calls[0]!.refPrompt!
    return {
      ...base,
      crowd: backed ? { reference: refFirst, counts: [refFirst] } : null,
      sessions: base.sessions.map((session) => ({
        ...session,
        calls: session.calls.map((call) => {
          if (!call.usage) return call
          if (session.id === 'g0' && call.call === 2) {
            const cap = inputCap(call.refPrompt!)
            const usage = { ...call.usage, totalInput: cap + excessFreshTokens, cachedRead: cap }
            return {
              ...call,
              retried: true as const,
              usage,
              prices: zeroCachedPrices,
              paidMicroUsd: fairUsageMicroUsd(usage, zeroCachedPrices),
            }
          }
          return { ...call, prices: zeroCachedPrices, freeAllowance: true as const, paidMicroUsd: null }
        }),
      })),
    }
  }

  // Positive excess fresh input on the paid retry against $0 fair input: must trigger REFERENCE_NOT_BACKED when unbacked.
  const unbackedOvercharge = judgeBillingCanary(makeCase(500, false))
  assert.equal(unbackedOvercharge.bill.fairInputMicroUsd, 0)
  assert.equal(unbackedOvercharge.bill.inputMicroUsd, 1_000)
  assert.equal(unbackedOvercharge.bill.inputOverbilled, true)
  assert.ok(codes(unbackedOvercharge).has('INFLATED_INPUT'))
  assert.ok(codes(unbackedOvercharge).has('REFERENCE_NOT_BACKED'), JSON.stringify(unbackedOvercharge.findings))
  assert.equal(unbackedOvercharge.outcome, 'inconclusive')

  // Once the crowd backs the reference, the same overcharge flags INFLATED_INPUT without emitting a misleading "+0%".
  const backedOvercharge = judgeBillingCanary(makeCase(500, true))
  assert.equal(backedOvercharge.bill.fairInputMicroUsd, 0)
  assert.equal(backedOvercharge.bill.inputOverbilled, true)
  assert.equal(backedOvercharge.outcome, 'flag', backedOvercharge.reason ?? '')
  assert.ok(backedOvercharge.diffFindings.includes('INFLATED_INPUT'))
  assert.doesNotMatch(backedOvercharge.reason ?? '', /\+0%/)
  assert.match(backedOvercharge.reason ?? '', /\$0\.001000 input billed against \$0 fair/)

  // Control: 0 billed input against 0 fair input stays clean.
  const zeroAgainstZero = judgeBillingCanary(makeCase(0, false))
  assert.equal(zeroAgainstZero.bill.fairInputMicroUsd, 0)
  assert.equal(zeroAgainstZero.bill.inputMicroUsd, 0)
  assert.equal(zeroAgainstZero.bill.inputOverbilled, false)
  assert.equal(zeroAgainstZero.outcome, 'clean', zeroAgainstZero.reason ?? '')
})
