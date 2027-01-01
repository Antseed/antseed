import { appendFile, mkdir, readFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ANTSEED_BUYER_REPLY_HEADER, ANTSEED_EXPECTED_SERVICE_PROTOCOL_HEADER, ANTSEED_EXPECTED_TEE_ATTESTATION_HEADER, ANTSEED_FAULT_ATTRIBUTION_HEADER, ANTSEED_MAX_INPUT_PRICE_HEADER, ANTSEED_MAX_OUTPUT_PRICE_HEADER, ANTSEED_REQUIRE_TEE_HEADER, ANTSEED_SERVICE_PROTOCOL_HEADER, ANTSEED_TEE_ATTESTATION_HEADER } from '@antseed/node'
import { responseBodyInputUsage } from '@antseed/node/payments'
import {
  KBF_DEFAULT_SELF_TEST_RUNS,
  KBF_CALIBRATION_METHOD,
  KBF_ENROLLMENT_TEMPERATURES,
  KBF_LOW_COVERAGE_RETRIES,
  KBF_PROBES_PER_REQUEST,
  KBF_PROMPT_VARIANT_IDS,
  KBF_REFERENCE_VERSION,
  aggregateKbfSelfTestOutcomes,
  buildKbfChatRequestBody,
  canonicalHashBytes32,
  canonicalJsonStringify,
  computeBinomialPower,
  computeMatchVector,
  hasMissingKbfAnswers,
  isKbfTokenLimitFinishReason,
  isLowCoverageKbfBatch,
  computeReferenceId,
  createReferenceQueryProfile,
  KBF_THINKING_PREFILL,
  type ReferenceEndpointRequestV1,
  type ReferenceReasoningStrategy,
  referenceEndpointRequest as recordedReferenceEndpointRequest,
  type ReferenceContrastDetectionV1,
  type ReferenceContrastV1,
  computeContrastDetection,
  matchesTolerance,
  parseKbfAnswers,
  sha256Hex,
  stripKbfThinkBlocks,
  validateKbfReferenceV1,
  type KbfCalibrationBatchV1,
  type KbfProbe,
  type KbfReferenceCalibrationV1,
  type KbfReferenceV1,
  type ReferenceProbeSelfTestV1,
} from '@antseed/fingerprints'
import type {
  VerifierCLIConfig,
  VerifierModelPricingConfig,
  VerifierReferenceEndpointConfig,
  VerifierReferenceModelConfig,
  VerifierUpstreamConfig,
} from '../config/types.js'
import {
  REFERENCE_MINIMUM_MISMATCH_DELTA,
  REFERENCE_POWER_ALPHA,
  REFERENCE_MAXIMUM_SELF_TEST_ERROR_RATE,
  REFERENCE_POWER_CONFIDENCE,
  resolveReferenceSizingPolicy,
} from './reference-sizing.js'
import {
  TeeReferenceError,
  assertAttestedAnswer,
  assertPaidAnswer,
  recheckReference,
  UnprovenAnswerError,
  attestReference,
  currentAttestedUpstream,
  isOtherRound,
  type TeeReferenceRoute,
  dropTeeSeller,
  findTeeSeller,
  hasOtherTeeSeller,
  type TeeReferenceSearch,
} from './tee-reference.js'
import { isAttestedUpstream, type AttestedUpstream, type TeeReferenceRequirement } from './tee-reference-rules.js'
import { ESTIMATED_COST_HEADER, INPUT_PRICE_HEADER, INPUT_TOKENS_HEADER, OUTPUT_PRICE_HEADER, OUTPUT_TOKENS_HEADER } from '../proxy/pricing-headers.js'
import { probeBankCompatibilityHash } from './probe-bank.js'
import { safeServiceSlug } from './slug.js'
import {
  auditedVerifierModels, findVerifierModel, isOpenRouterUrl, resolveVerifierModelConfig, usesAttestedReference, withAntseedUpstreamRoute, withoutAttestedReference,
  type ResolvedVerifierModelConfig,
} from './model-config.js'
import {
  listedProviderOrder,
  loadOpenRouterEndpoints,
  type VerifierModelCatalog,
  type VerifierReasoningEffort,
} from './openrouter-catalog.js'
import {
  THINKING_DISCOVERY_PROBES,
  THINKING_DISCOVERY_TIMEOUT_MS,
  THINKING_FALLBACK_MAX_TOKENS,
  THINKING_TABLE_RULE,
  ThinkingDiscoveryError,
  checkThinkingSetting,
  discoverThinkingSuppression,
  referenceStrategyForLevel,
  thinkingStrategyRequest,
  type ThinkingDiscoveryAttemptV1,
  type ThinkingDiscoveryProbe,
  type ThinkingDiscoveryStrategy,
} from './thinking-suppression.js'
import {
  CANONICAL_KBF_DOMAINS,
  canonicalKbfTolerance,
  createCanonicalKbfProbe,
} from './canonical-kbf-domains.js'
import { readJsonIfExists, writeJsonAtomic, writeTextAtomic } from './atomic-files.js'
import {
  CANDIDATE_WRITING_MAX_TOKENS,
  CANDIDATE_WRITING_THINKING_MAX_TOKENS,
  CandidateWritingPolicy,
  candidateWritingFallback,
  candidateWritingMaxTokens,
  isRamblingCandidateAnswer,
} from './candidate-writing.js'
import { createDomainHomogeneousKbfBatches, kbfAuditBatches } from './kbf-batching.js'
import { PinnedProviderMismatchError } from './errors.js'
import { asError, normalized, sleep, untilAborted } from './utils.js'
import { REFERENCE_BUILDER_VERSION } from './reference-version.js'
import { DISCOVERY_STRATEGIES } from './audit-thinking.js'
import { auditThinkingFor } from './audit-thinking-table.js'

export { REFERENCE_BUILDER_VERSION }
const CANDIDATE_COUNT = 300
const CANDIDATE_BATCH_SIZE = 20
const DEFAULT_MAX_REQUESTS_PER_BUILD = 2_000
const DEFAULT_BATCH_RETRY_COUNT = 3
/** The most an attested seller may charge for a contrast model, per 1M tokens; above it, `referenceEndpoint` is asked. */
const ATTESTED_CONTRAST_MAX_PRICE: VerifierModelPricingConfig = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 }
const DEFAULT_RETRY_BASE_DELAY_MS = 500
/**
 * First wait after a 429 that gives no Retry-After, doubling per attempt up to
 * `REFERENCE_THROTTLE_MAX_DELAY_MS`. An upstream provider's rate limit (OpenRouter's "Provider
 * returned error" 429) outlasts the half-second backoff of other errors, so quick retries all hit
 * it and the enrollment fails.
 */
const REFERENCE_THROTTLE_BASE_DELAY_MS = 10_000
const REFERENCE_THROTTLE_MAX_DELAY_MS = 60_000
const DEFAULT_MAX_NO_PROGRESS_ROUNDS = 3
/**
 * Layout-filter passes for a new bank. The KBF reference code's flag is off by default and recommended
 * for weaker reference models; its own MiniMax M3 set used two (`layout_filter.passes` in
 * `probes/reference_202609/minimax-m3_20260911.json`).
 */
export const DEFAULT_LAYOUT_FILTER_PASSES = 2
// Candidate batches ask for a long list (up to 6000 tokens, or 16000 for a model that cannot stop thinking) and nothing
// is scored from them, so they get more time than the measured requests, whose timeout is part of the bank settings.
const CANDIDATE_GENERATION_TIMEOUT_MS = 300_000
const DEFAULT_MAX_CONCURRENT_REQUESTS = 16
const DEFAULT_MAX_CONCURRENT_REQUESTS_PER_MODEL = 6
const NEW_ACCOUNT_MINIMUM_REQUEST_INTERVAL_MS = 6_500
const NEW_ACCOUNT_RATE_LIMIT_COOLDOWN_MS = 65_000
const MAX_TOKENS = 1600
const ANTHROPIC_VERSION = '2023-06-01'
export const REFERENCE_SIZING_ALGORITHM_VERSION = 2
const MINIMUM_SUPPORTED_REASONING_STRATEGY = 'reasoning-effort-minimum-supported' as const
const DISABLED_REASONING_STRATEGY = 'reasoning-effort-none' as const
const BARE_REASONING_STRATEGY = 'bare' as const
const DISABLED_REASONING_REQUEST_OVERRIDES = { reasoning_effort: 'none' } as const
const CONTRAST_EMPTY_BATCH_RETRIES = 2
const CONTRAST_MAX_CONSECUTIVE_EMPTY_BATCHES = 3
// `sensitive` is how Z.ai (GLM) reports its content filter through OpenRouter, with finish reason `stop`.
const TERMINAL_EMPTY_FINISH_REASONS = new Set(['content_filter', 'length', 'refusal', 'sensitive'])
const REASONING_EFFORT_ASCENDING: readonly VerifierReasoningEffort[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

interface CollectedReferenceProbes {
  probes: KbfProbe[]
  candidateCount: number
  distinguishingProbeIdsByModel: Map<string, string[]>
  /** Contrast models that returned a parseable answer, by accepted probe id. */
  answeredContrastModelsByProbeId?: Map<string, string[]>
  generatedProbeIds: Set<string>
  reserveProbes: KbfProbe[]
  generationRound: number
}

interface ReferenceBuildCheckpointV1 {
  version: 1
  kind: 'antseed-reference-build-checkpoint'
  compatibilityHash: string
  /**
   * The build or calibration itself, whichever source answers it and however it is reached: when only that changed, the
   * request count, the lost questions and what was paid go on.
   */
  buildHash?: string
  requestsUsed: number
  /** Where a new bank of a model with an attested reference is built; null is `referenceEndpoint`. */
  start?: ReferenceBuildStart
  /** The provider pin and settings `referenceEndpoint` gave the `unattested` answers with, as a hash. */
  fallback?: string
  /** The contrast models `referenceEndpoint` answers instead of an attested seller, for the rest of the build. */
  contrastFallbacks?: Record<string, ReferenceContrastFallbackV1>
  responses: Record<string, ReferenceCachedResponseV1>
  /** What was paid for answers that are not in `responses`: refused, empty or replaced ones, and those of a source the build has left. */
  uncounted?: ReferenceCachedCostV1[]
}

interface ReferenceContrastFallbackV1 {
  /** `referenceEndpoint`'s route for the model, without a thinking setting, as a hash: a changed one is no reason to stay there. */
  route: string
  /** The model's thinking setting there; null until it is found. */
  discovery: ReferenceThinkingDiscoveryEntryV1 | null
}

interface ReferenceBuildStart {
  epoch: string | null
  upstream: AttestedUpstream | null
}

/** One paid request. */
interface ReferenceCachedCostV1 {
  model: string
  purpose: ReferenceBuildCostPurposeV1['purpose']
  inputTokens: number
  outputTokens: number
  inputUsdPerMillion: number
  outputUsdPerMillion: number
  costUsdMicros: string
}

interface ReferenceCachedResponseBaseV1 extends ReferenceCachedCostV1 {
  /** `referenceEndpoint` answered because no attested seller could. */
  unattested?: true
  /** Upstream provider that served the response, when the endpoint reports it. */
  provider?: string | null
  /** Hidden reasoning tokens the endpoint reported (thinking discovery only). */
  reasoningTokens?: number
}

interface ReferenceCachedSuccessV1 extends ReferenceCachedResponseBaseV1 {
  outcome?: 'success'
  /** The question a contrast model's attested seller answered, as a hash without the source: `referenceEndpoint` is not asked it again. */
  question?: string
  /** An attested seller gave a number for a question of the bank here: only attested sellers may answer the others. */
  hasNumbers?: true
  content: string
  /** Kept so a replayed reply cut off at the token limit is treated like the first time. */
  finishReason?: string | null
}

interface ReferenceCachedTerminalEmptyV1 extends ReferenceCachedResponseBaseV1 {
  outcome: 'terminal-empty'
  finishReason: string | null
  nativeFinishReason: string | null
  detail: string
}

/** A paid answer whose attestation could not be read, or a paid reply that is an error: its question stays unanswered, and is bought from no source again. */
interface ReferenceCachedUnprovenV1 extends ReferenceCachedResponseBaseV1 {
  outcome: 'unproven'
  detail: string
}

type ReferenceCachedResponseV1 = ReferenceCachedSuccessV1 | ReferenceCachedTerminalEmptyV1 | ReferenceCachedUnprovenV1

export interface ReferenceBuildCostModelV1 {
  model: string
  requestCount: number
  inputTokens: number
  outputTokens: number
  inputUsdPerMillion: number
  outputUsdPerMillion: number
  costUsdMicros: string
}

export interface ReferenceBuildCostPurposeV1 extends ReferenceBuildCostModelV1 {
  purpose: 'candidate-generation' | 'target-model' | 'contrast-model' | 'self-test' | 'thinking-discovery' | 'calibration'
}

export interface ReferenceBuildCostV1 {
  totalUsdMicros: string
  requestCount: number
  models: ReferenceBuildCostModelV1[]
  purposes: ReferenceBuildCostPurposeV1[]
}

export interface ReferenceRequestLimiter {
  /** `signal`: a job still waiting for its slot when it aborts leaves the queue and rejects; it never takes a slot. */
  run: <T>(model: string, execute: () => Promise<T>, signal?: AbortSignal) => Promise<T>
  recordSuccess: (model: string) => void
}

/**
 * A warning for a per-model limit of 1, or null. Builds then ask one question batch at a time, so a
 * model that thinks for a minute per request takes many hours and holds up every other audit of
 * that run.
 */
export function referenceConcurrencyWarning(config: VerifierCLIConfig | undefined): string | null {
  if (config?.referenceMaxConcurrentRequestsPerModel !== 1) return null
  return `verifier.referenceMaxConcurrentRequestsPerModel is 1: reference builds ask one batch at a time and can take `
    + `many hours. Remove it to use the default of ${DEFAULT_MAX_CONCURRENT_REQUESTS_PER_MODEL}.`
}

export function createReferenceRequestLimiter(
  config: VerifierCLIConfig | undefined,
  options: {
    newAccountMinimumRequestIntervalMs?: number
    newAccountRateLimitCooldownMs?: number
  } = {},
): ReferenceRequestLimiter {
  return new AdaptiveRequestLimiter(
    config?.referenceMaxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS,
    config?.referenceMaxConcurrentRequestsPerModel ?? DEFAULT_MAX_CONCURRENT_REQUESTS_PER_MODEL,
    options.newAccountMinimumRequestIntervalMs ?? NEW_ACCOUNT_MINIMUM_REQUEST_INTERVAL_MS,
    options.newAccountRateLimitCooldownMs ?? NEW_ACCOUNT_RATE_LIMIT_COOLDOWN_MS,
  )
}

interface ReferenceQueryOptions {
  /** Sends this one request with another thinking setting (candidate writing fallback only). */
  thinkingStrategy?: ThinkingDiscoveryStrategy
  /** Called with the answer's output tokens and finish reason, whether fresh or replayed from the checkpoint. */
  /** `maxTokens`: the output limit that was sent, when it is not the request body's. */
  onUsage?: (usage: { outputTokens: number; finishReason?: string | null; maxTokens?: number }) => void
  /** How many questions of a bank the request asks. */
  questionCount?: number
}

type ReferenceQuery = ((model: string, body: Record<string, unknown>, options?: ReferenceQueryOptions) => Promise<string>) & {
  /** Every request this build paid for, also those whose answers it does not use. */
  paidRequests: () => ReferenceCachedCostV1[]
  /** One thinking-discovery request on an explicit route; see `discoverThinkingSuppression`. */
  probeThinking: (model: string, route: ReferenceRequestRoute, maxTokens: number) => ReturnType<ThinkingDiscoveryProbe>
  /** Upstream providers that served this build's responses for a model, in first-seen order. */
  servedProviders: (model: string) => string[]
}

/** OpenRouter provider routing that pins the reference upstream provider. */
interface ReferenceProviderRouting {
  order: string[]
  allow_fallbacks: false
}

export type ReferenceUpstreamType = 'openrouter' | 'openai' | 'anthropic' | 'antseed'
export type ReferenceUpstreamProtocol = 'openai-chat-completions' | 'anthropic-messages'

interface ReferenceRequestRoute {
  type: 'direct' | 'antseed'
  baseUrl: string
  model: string
  apiKey?: string
  peerId?: string
  /**
   * Any seller is asked that is attested to serve `upstreamModel` from a trusted upstream (`tee-reference.ts`).
   * Every question of a bank has its `upstream`: the attested one the bank is enrolled on.
   */
  tee?: TeeReferenceRequirement & { dataDir: string }
  pricing?: VerifierModelPricingConfig
  requestOverrides: Record<string, unknown>
  requestOmissions: Array<'temperature' | 'top_p'>
  providerRouting?: ReferenceProviderRouting
  /** Named `verifier.upstreams` entry; absent when requests go to `referenceEndpoint`. */
  upstream?: { name: string; type: ReferenceUpstreamType }
  /** Absent means OpenAI Chat Completions. */
  protocol?: 'anthropic-messages'
  /** Thinking suppression found by discovery (or recorded by the bank being extended). */
  reasoningStrategy?: ReferenceReasoningStrategy
  /** Assistant message appended to every request (`prefill` strategy, Chat Completions only). */
  assistantPrefill?: string
  /** Token budget floor for every request (`bare-expanded` strategy). */
  minMaxTokens?: number
}

/**
 * Where the reference model's answers came from. Never holds API keys. Stored in
 * `provenance.upstream` so anyone reading a published reference can see which API
 * produced it and with which request settings.
 */
export interface ReferenceUpstreamProvenanceV1 {
  /** `verifier.upstreams` entry name, or `referenceEndpoint`. */
  name: string
  type: ReferenceUpstreamType
  baseUrl: string
  model: string
  protocol: ReferenceUpstreamProtocol
  request: { overrides: Record<string, unknown>; omissions: string[]; assistantPrefill?: string; minMaxTokens?: number }
  providerPin: string[] | null
  peerId?: string
  /** The answers are covered by a TEE attestation of this one trusted upstream, except `unattested`; the exchanges name the rounds. */
  attested?: AttestedUpstream
  /** Replies of `referenceEndpoint`, which wrote questions because the attested seller wrote none, its thinking check included: no attestation covers them, and their exchanges name none. It answered no question of the bank. Only their number when they came from several endpoints. */
  unattested?: { sourceId?: string; baseUrl?: string; answers: number }
}

/** One raw request/response pair sent to a reference upstream, without credentials. */
export interface ReferenceExchangeV1 {
  cacheKey: string
  model: string
  purpose: ReferenceBuildCostPurposeV1['purpose']
  url: string
  protocol: ReferenceUpstreamProtocol
  requestBody: string
  status: number
  responseBody: string
  /** Nonce of the TEE attestation round that covered the answer, on an attested route. */
  attestation?: string
  receivedAt: string
}

export interface ReferenceExchangesFileV1 {
  path: string
  /** sha256 of the file's exact bytes. */
  sha256: string
  upstream: ReferenceUpstreamProvenanceV1
  exchangeCount: number
  requestCount: number
}

/** Every upstream exchange behind one reference build, published as reference evidence. */
export interface ReferenceExchangesV1 {
  version: 1
  kind: 'antseed-reference-exchanges'
  model: string
  upstream: ReferenceUpstreamProvenanceV1
  requestCount: number
  exchangeCount: number
  exchanges: ReferenceExchangeV1[]
}

/** How the verifier reaches the buyer proxy, for a reference on an Antseed seller. */
export interface VerifierBuyerProxyOptions {
  buyerProxyPort?: number
  /** Data directory of the buyer: it holds the proxy's control token. */
  buyerDataDir?: string
}

interface ModelReferenceBuildInput extends VerifierBuyerProxyOptions {
  model: string
  referencesDir: string
  config: VerifierCLIConfig | undefined
  catalog?: VerifierModelCatalog | null
  fetchFn?: typeof fetch
  log?: (message: string) => void
  requestLimiter?: ReferenceRequestLimiter
  /**
   * The epoch this build is for. Its checkpoints are kept per epoch, so a build never resumes the
   * cached answers of another epoch's build.
   */
  epoch?: string
  /** Probe ids already banked; generation never returns them, so every selected probe is new. */
  excludedProbeIds?: ReadonlySet<string>
  /**
   * The bank's enrollment, used only for its recorded request settings (thinking suppression,
   * prefill, token limit) when building fresh probes for an existing bank. Its probes are not
   * reused. Without it a fresh build re-discovers the settings, and a bank enrolled with other
   * settings rejects the result as incompatible.
   */
  settingsReference?: KbfReferenceV1
  /**
   * New requests this call may make, on top of what the build's checkpoint already used in earlier
   * runs; the build's total stays capped by `referenceMaxRequestsPerBuild`. Unset: only the total.
   */
  maxNewRequests?: number
}

interface ModelReferenceBuild {
  reference: KbfReferenceV1
  path: string
  /** Raw upstream exchanges behind this build (`ReferenceExchangesV1`). */
  exchanges?: ReferenceExchangesFileV1
  cost: ReferenceBuildCostV1
  /** Contrast models that returned a parseable answer, by selected probe id. */
  answeredContrastModelsByProbeId?: Map<string, string[]>
  finalize: () => Promise<void>
}

/** A new bank's model is to be asked on an attested seller, and none qualifies. */
class NoAttestedReferenceError extends Error {}

/** No attested seller answers any more, and no other source may: the build or calibration waits at its checkpoint for the next run. */
export class AttestedReferencePendingError extends Error {
  override name = 'AttestedReferencePendingError'
}

/** Stops a build or calibration whose questions only attested sellers may answer once none does. */
class AttestedSellersOnly {
  private stopped: AttestedReferencePendingError | null = null

  constructor(private readonly what: string) {}

  /**
   * Stops it after a question that failed for good with `error`. A refused text, or a paid answer that is not proven, says
   * nothing about the next question: false, and only that one stays unanswered.
   */
  after(error: unknown): false {
    if (isContentFilterRefusal(error) || (isPaidUnproven(error) && !(error instanceof BilledFailureError))) return false
    return this.stop(error)
  }

  stop(error: unknown): never {
    this.stopped ??= new AttestedReferencePendingError(`${this.what} waits for an attested seller and goes on from its checkpoint in a later run: ${asError(error).message}`)
    throw this.stopped
  }

  /** Rejects the questions still waiting once it has stopped. */
  assertOpen(): void {
    if (this.stopped) throw this.stopped
  }
}

/**
 * Builds a question set. When no attested seller qualifies for a model that is to be asked on one, or none gave a number for
 * any question yet, a new bank is built at `referenceEndpoint` (`EndpointTakeover`). From the first such number on, only
 * attested sellers on that upstream answer, and the build waits at its checkpoint while there is none.
 */
export async function buildModelReference(input: ModelReferenceBuildInput): Promise<ModelReferenceBuild> {
  const { config, settingsReference: settings } = input
  if (!config || !usesAttestedReference(config, input.model)) return buildOnConfiguredSource(input)
  if (settings) return buildOnConfiguredSource({ ...input, config: configOfBank(config, input.model, settings) })
  // A build goes on where its paid answers came from, whichever sellers there are now.
  const start = await ReferenceBuildCheckpoint.startOf(buildCheckpointPath(input), input.epoch ?? null)
  if (start?.upstream !== null) {
    try {
      return await buildOnConfiguredSource(input, start?.upstream)
    } catch (error) {
      if (!(error instanceof NoAttestedReferenceError)) throw error
      input.log?.(`${error.message}; building the ${input.model} question set at referenceEndpoint instead`)
    }
  }
  return buildOnConfiguredSource({ ...input, config: withoutAttestedReference(config, input.model) }, null)
}

function buildCheckpointPath(input: Pick<ModelReferenceBuildInput, 'referencesDir' | 'model'>): string {
  return join(input.referencesDir, '.checkpoints', `${safeServiceSlug(input.model)}.json`)
}

/** The config a bank is asked with: one enrolled at `referenceEndpoint` stays there, also when its model is to be asked on an attested seller now. */
function configOfBank(config: VerifierCLIConfig, model: string, settings: KbfReferenceV1): VerifierCLIConfig {
  return settings.provenance?.sourceId === config.referenceEndpoint?.sourceId && !recordedAttestedUpstream(settings)
    ? withoutAttestedReference(config, model)
    : config
}

/**
 * Lets `referenceEndpoint` stand in for the attested sellers of the audited model: for everything while none of them gave a
 * number for a question, and the bank is its own then, or only to write questions, which decides no answer.
 */
class EndpointTakeover {
  /** What is asked instead, once started. */
  route: ReferenceRequestRoute | null = null
  /** Whether it answers the questions too. */
  answers = false
  pricing: VerifierModelPricingConfig | null = null
  private started: Promise<void> | null = null
  /** Ends when the takeover under way does, however it goes; null when none is. */
  underway: Promise<void> | null = null
  /** The output limit for writing questions there: larger when the model's setting still thinks. */
  writingMaxTokens = CANDIDATE_WRITING_MAX_TOKENS
  /** The check of the audit rules' thinking setting there, when they have one for it. */
  checked: { strategy: ThinkingDiscoveryStrategy; attempts: ThinkingDiscoveryAttemptV1[] } | undefined
  private readonly config: VerifierCLIConfig
  private readonly resolved: ResolvedVerifierModelConfig
  private readonly endpointPricing: VerifierModelPricingConfig

  constructor(private readonly input: {
    config: VerifierCLIConfig
    model: string
    catalog: VerifierModelCatalog | null
    fetchFn: typeof fetch
    log?: (message: string) => void
    /** Asks the thinking setting check of a route (`ReferenceQuery.probeThinking`). */
    probe: (route: ReferenceRequestRoute, maxTokens: number) => ReturnType<ThinkingDiscoveryProbe>
    /** Told the route once it is known, before anything but the check of its setting is asked there. */
    started: (route: ReferenceRequestRoute) => Promise<void>
  }) {
    this.config = withoutAttestedReference(input.config, input.model)
    this.resolved = resolveVerifierModelConfig(this.config, input.model, input.catalog)
    // Known before anything is asked: what a seller may charge is no price of `referenceEndpoint`.
    this.endpointPricing = referenceTargetPricing(this.resolved, input.catalog)
  }

  /** Whether requests for `purpose` are its own, also while it still starts. */
  takes(purpose: ReferenceBuildCostPurposeV1['purpose']): boolean {
    return this.started !== null && (this.answers || purpose === 'candidate-generation' || purpose === 'thinking-discovery')
  }

  /** `answers`: whether the questions are answered there too, or only written. */
  start(reason: unknown, answers = true): Promise<void> {
    if (!this.started) {
      this.answers = answers
      this.started = this.resolve(reason)
      this.underway = this.started.catch(() => {}).then(() => { this.underway = null })
    }
    return this.started
  }

  private async resolve(reason: unknown): Promise<void> {
    const { model, catalog, fetchFn, log } = this.input
    const { resolved } = this
    const endpoint = this.config.referenceEndpoint!
    const route = await withListedProviders(resolveReferenceRequestRoute({
      endpoint, model: resolved.upstreamModel, catalog,
      apiKey: (endpoint.apiKeyEnv ? process.env[endpoint.apiKeyEnv] : undefined) ?? endpoint.apiKey,
      referenceProvider: resolved.referenceProvider ?? resolved.defaultReferenceProvider,
    }), fetchFn, log)
    const table = tableRoute(route) ? auditThinkingFor(resolved.service) : undefined
    this.pricing = this.endpointPricing
    // The rules' setting for this source, or its fallback when the source refuses it, as for a set that starts here.
    const checked = table && await checkThinkingSetting({
      model: route.model,
      label: route.baseUrl,
      probe: (attempt) => this.input.probe(routeWithThinkingStrategy(route, attempt.strategy), attempt.maxTokens),
      primary: referenceStrategyForLevel(table.level),
      fallback: table.fallback ? referenceStrategyForLevel(table.fallback) : null,
      log,
    })
    if (checked) {
      this.checked = { strategy: checked.strategy, attempts: checked.attempts }
      this.writingMaxTokens = candidateWritingMaxTokens(checked)
    }
    // No setting was tried on this route, so a model without one in the audit rules' table gets room to think.
    const settled = routeWithThinkingStrategy(route, checked?.strategy ?? 'bare-expanded')
    await this.input.started(settled)
    this.route = settled
    log?.(`${this.answers ? `${model} is asked` : `questions for ${model} are written`} at referenceEndpoint from now on (${asError(reason).message})`)
  }
}

/**
 * Chooses the attested sellers of a build and sets their routes in `routesByModel`: for the audited model, with what answers
 * instead when its seller fails (`takeover`), and for its contrast models, which each fall back to `referenceEndpoint`.
 */
async function buildAttestedRoutes(input: ModelReferenceBuildInput, { modelConfig, routesByModel, settings, startedOn, buildHash, checkpointPath, probe, tookOver }: {
  modelConfig: ResolvedVerifierModelConfig
  /** Every model's configured route; changed in place. */
  routesByModel: Map<string, ReferenceRequestRoute>
  settings: KbfReferenceV1 | undefined
  startedOn: AttestedUpstream | null | undefined
  buildHash: string
  /** The checkpoint that says which contrast models went on at `referenceEndpoint`. */
  checkpointPath: string
  probe: ConstructorParameters<typeof EndpointTakeover>[0]['probe']
  /** Told the route of `referenceEndpoint` once it answers for the audited model. */
  tookOver: (route: ReferenceRequestRoute) => Promise<void>
}) {
  const fetchFn = input.fetchFn ?? fetch
  const targetKey = normalized(modelConfig.upstreamModel)
  const configuredTarget = pinnedToAttested(routesByModel.get(targetKey)!, startedOn ?? undefined)
  let unavailable: unknown
  const attestedTarget = await withAttestedUpstream(configuredTarget, settings, {
    fetchFn,
    retryCount: input.config?.referenceBatchRetryCount ?? DEFAULT_BATCH_RETRY_COUNT,
    retryBaseDelayMs: input.config?.referenceRetryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
  }).catch((error: unknown) => {
    if (settings) new AttestedSellersOnly(`the ${input.model} question set`).stop(error)
    if (!startedOn) throw new NoAttestedReferenceError(asError(error).message, { cause: error })
    unavailable = error
    return pinnedToAttested(configuredTarget, startedOn)
  })
  routesByModel.set(targetKey, attestedTarget)
  const takeover = attestedTarget.tee ? new EndpointTakeover({
    config: input.config!, model: input.model, catalog: input.catalog ?? null, fetchFn, log: input.log, probe, started: tookOver,
  }) : null
  const contrastModels = modelConfig.contrastModels.filter((model) => normalized(model) !== targetKey)
  const endpointContrasts = new Map(contrastModels.map((model) => [normalized(model), routesByModel.get(normalized(model))!]))
  const recordedContrasts = settings && recordedAttestedContrasts(settings)
  // Contrast models that went on at `referenceEndpoint` stay there, where their answers are paid for, also when a seller
  // qualifies again.
  const savedFallbacks = await ReferenceBuildCheckpoint.contrastFallbacksOf(checkpointPath, buildHash)
  const contrastFallbacks: Record<string, ReferenceContrastFallbackV1> = {}
  /** Notes that `referenceEndpoint` answers for a contrast model from now on; `discovery` once its thinking setting there is known. */
  const noteFallback = (key: string, discovery: ReferenceThinkingDiscoveryEntryV1 | null): void => {
    contrastFallbacks[key] = { route: fallbackRouteHash(endpointContrastRoute(key)), discovery }
  }
  const endpointContrastRoute = (key: string): ReferenceRequestRoute => {
    const route = endpointContrasts.get(key)
    if (!route) throw new Error(`contrast model ${key} has no route at referenceEndpoint`)
    return route
  }
  for (const model of contrastModels) {
    const key = normalized(model)
    const recorded = recordedContrasts?.get(key)
    // A new bank asks its contrasts on attested sellers when it asks the audited model on one. More questions of a bank ask
    // each contrast where its first ones were asked, whichever source answers for the audited model.
    if (settings ? !recorded : !attestedTarget.tee) continue
    const saved = savedFallbacks[key]
    if (saved && saved.route === fallbackRouteHash(endpointContrastRoute(key))) {
      contrastFallbacks[key] = saved
      input.log?.(`contrast model ${model} is asked at referenceEndpoint: an earlier run of this build went on there`)
      continue
    }
    const route = await attestedContrastRoute(model, input, recorded, fetchFn, input.log)
    if (route) routesByModel.set(key, route)
    else noteFallback(key, null)
  }
  return { attestedTarget, unavailable, takeover, contrastModels, endpointContrasts, endpointContrastRoute, recordedContrasts, contrastFallbacks, noteFallback }
}

/** `startedOn`: where an earlier run of this build started; null is `referenceEndpoint`, for a model that is to be asked on an attested seller. */
async function buildOnConfiguredSource(input: ModelReferenceBuildInput, startedOn?: AttestedUpstream | null): Promise<ModelReferenceBuild> {
  const endpoint = input.config?.referenceEndpoint
  if (!endpoint) throw new Error('verifier.referenceEndpoint is required')
  const modelConfig = resolveVerifierModelConfig(input.config, input.model, input.catalog)
  const pricingByModel = referencePricingByModel(input.config, modelConfig, input.catalog ?? null)
  const apiKey = (endpoint.apiKeyEnv ? process.env[endpoint.apiKeyEnv] : undefined) ?? endpoint.apiKey
  const sizing = resolveReferenceSizingPolicy(input.config)
  const selfTestRuns = input.config?.referenceSelfTestRuns ?? KBF_DEFAULT_SELF_TEST_RUNS
  assertPositiveInteger(selfTestRuns, 'referenceSelfTestRuns')
  // The request settings of the bank this build adds fresh probes to, so they are measured exactly
  // like the banked ones.
  const settings = input.settingsReference && validateKbfReferenceV1(input.settingsReference, {
    minimumStatisticalPower: Number.EPSILON,
  })
  // The provider pin: the one the bank being extended was built with, so its measurements stay
  // comparable (an epoch keeps its first build's pin), else the verifier's own or the built-in one.
  const recordedPin = settings ? recordedProviderPin(settings) : undefined
  const targetReferenceProvider = settings
    ? (recordedPin?.order?.length ? { order: [...recordedPin.order] } : undefined)
    : modelConfig.referenceProvider ?? modelConfig.defaultReferenceProvider
  // KBF layout filter (`generate_probes.py --layout-filter`): a bank keeps the setting it was built
  // with; a new bank uses the config (default one pass).
  const layoutFilterPasses = settings
    ? recordedLayoutFilterPasses(settings)
    : input.config?.referenceLayoutFilterPasses ?? DEFAULT_LAYOUT_FILTER_PASSES
  assertNonNegativeInteger(layoutFilterPasses, 'referenceLayoutFilterPasses')
  const routesByModel = new Map(
    [modelConfig.upstreamModel, ...modelConfig.contrastModels].map((model) => {
      const isTarget = normalized(model) === normalized(modelConfig.upstreamModel)
      return [normalized(model), resolveReferenceRequestRoute({
        endpoint,
        model,
        apiKey,
        catalog: input.catalog ?? null,
        referenceRoute: isTarget ? modelConfig.referenceRoute : undefined,
        referenceProvider: isTarget ? targetReferenceProvider : undefined,
        upstream: isTarget && modelConfig.upstream ? {
          name: modelConfig.upstream.name,
          model: modelConfig.upstream.model,
          config: input.config?.upstreams?.[modelConfig.upstream.name],
        } : undefined,
        buyerProxyPort: input.buyerProxyPort,
        buyerDataDir: input.buyerDataDir,
      })] as const
    }),
  )
  // A new bank's pin leaves out providers OpenRouter no longer lists for the model.
  if (!settings) {
    const targetKey = normalized(modelConfig.upstreamModel)
    routesByModel.set(targetKey, await withListedProviders(routesByModel.get(targetKey)!, input.fetchFn ?? fetch, input.log))
  }
  /** What the build is, without the sources that answer it and how they are reached. */
  const build = {
    version: 5,
    model: normalized(input.model),
    endpoint: { sourceId: endpoint.sourceId, trust: endpoint.trust },
    modelConfig: {
      service: modelConfig.service,
      upstreamModel: modelConfig.upstreamModel,
      contrastModels: modelConfig.contrastModels,
    },
    sizing,
    minimumMismatchDelta: REFERENCE_MINIMUM_MISMATCH_DELTA,
    sizingAlgorithmVersion: REFERENCE_SIZING_ALGORITHM_VERSION,
    candidateCountPerRound: CANDIDATE_COUNT,
    candidateBatchSize: CANDIDATE_BATCH_SIZE,
    candidatePromptVersion: 3,
    enrollmentBatchingVersion: 2,
    enrollmentStabilityVersion: 2,
    enrollmentEvidenceVersion: 1,
    layoutFilterPasses,
    ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
    ...(input.excludedProbeIds ? { excludedProbeIds: canonicalHashBytes32([...input.excludedProbeIds].sort()) } : {}),
  }
  const buildHash = canonicalHashBytes32(build)
  const targetKey = normalized(modelConfig.upstreamModel)
  const discover = !settings
  const discoveryCheckpointPath = join(input.referencesDir, '.checkpoints', `${safeServiceSlug(input.model)}.thinking.json`)
  const {
    attestedTarget, unavailable, takeover, contrastModels, endpointContrasts, endpointContrastRoute, recordedContrasts, contrastFallbacks, noteFallback,
  } = await buildAttestedRoutes(input, {
    modelConfig, routesByModel, settings, startedOn, buildHash,
    // The first checkpoint a build opens.
    checkpointPath: discover ? discoveryCheckpointPath : buildCheckpointPath(input),
    probe: (route, maxTokens) => query.probeThinking(modelConfig.upstreamModel, route, maxTokens),
    tookOver: async (route) => {
      // Lists of questions stay when the seller answers them: its paid answers are to these.
      if (takeover!.answers) await checkpoint.useFallback(route)
      candidateWriting.useFallback(candidateWritingFallback(route))
    },
  })
  /** Which source answers a contrast that may have a seller is no part of a build: the checkpoint keeps each answer under its own route. */
  const buildRoutes = (): Array<[string, ReferenceRequestRoute]> => [...routesByModel.entries()]
    .filter(([key]) => key === targetKey || !(attestedTarget.tee || recordedContrasts?.has(key)))
    .map(([key, route]) => [key, answerSource(route)])
  // The request timeout is part of the measurement (it decides which slow answers count), so a
  // bank keeps the one it was enrolled with.
  const timeoutMs = settings?.queryProfile.requestTimeoutMs ?? input.config?.probeRequestTimeoutMs ?? 120_000
  const limiter = input.requestLimiter ?? createReferenceRequestLimiter(input.config)
  if (input.maxNewRequests !== undefined) assertPositiveInteger(input.maxNewRequests, 'maxNewRequests')
  // Shared by the discovery and build queries: both count toward this call's new requests.
  const runBudget: RunRequestBudget | null = input.maxNewRequests === undefined ? null : { limit: input.maxNewRequests, used: 0 }
  const pricingForModel = (model: string, purpose: ReferenceBuildCostPurposeV1['purpose']): VerifierModelPricingConfig => {
    if (normalized(model) === targetKey && takeover?.takes(purpose) && takeover.pricing) return takeover.pricing
    const pricing = pricingByModel.get(normalized(model))
    if (!pricing) throw new Error(`no reference pricing is available for ${model}`)
    return pricing
  }
  // Thinking suppression, as in the KBF reference code: discovered per route on a
  // fixed test batch. A bank enrolled before discovery keeps the settings it recorded,
  // so new probes are measured exactly like the banked ones.
  const recordedEndpointRequest = settings ? recordedReferenceEndpointRequest(settings) : null
  const initialDiscovery = settings?.generator.params.thinkingDiscovery as ReferenceThinkingDiscoveryRecordV1 | undefined
  if (settings && recordedEndpointRequest) {
    const target = routesByModel.get(normalized(modelConfig.upstreamModel))!
    routesByModel.set(normalized(modelConfig.upstreamModel), withRecordedEndpointRequest(target, recordedEndpointRequest, settings))
  }
  for (const entry of Object.values(initialDiscovery?.contrasts ?? {})) {
    const key = normalized(entry.model)
    const route = routesByModel.get(key)
    // The recorded setting was found on the recorded source; on another one the model gets room to think instead.
    const moved = recordedContrasts?.has(key) && !route?.tee
    if (route) routesByModel.set(key, routeWithThinkingStrategy(route, moved ? 'bare-expanded' : entry.strategy))
  }
  const maxBuildRequests = input.config?.referenceMaxRequestsPerBuild ?? DEFAULT_MAX_REQUESTS_PER_BUILD
  assertPositiveInteger(maxBuildRequests, 'referenceMaxRequestsPerBuild')
  // Thinking discovery comes first, but an earlier run may have gone on from there: both count toward the one limit.
  const usedByBuildQuery = discover ? await ReferenceBuildCheckpoint.requestsUsedBy(buildCheckpointPath(input), buildHash) : 0
  const discoveryCheckpoint = discover ? await ReferenceBuildCheckpoint.open(discoveryCheckpointPath, canonicalHashBytes32({
    version: 1,
    model: normalized(input.model),
    ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
    // An attested seller of the audited model is asked no thinking check: another one changes no answer here.
    routesByModel: buildRoutes().filter(([key, route]) => !(key === targetKey && route.tee)),
  }), undefined, buildHash) : null
  await discoveryCheckpoint?.keepContrastFallbacks(contrastFallbacks)
  const discoveryUsedBefore = discoveryCheckpoint?.requestsUsed ?? 0
  if (discoveryUsedBefore > 0) {
    input.log?.(`thinking discovery continues from its checkpoint: ${discoveryUsedBefore} requests already used in earlier runs`)
  }
  const discoveryQuery = discoveryCheckpoint ? createReferenceQuery({
    timeoutMs: THINKING_DISCOVERY_TIMEOUT_MS,
    fetchFn: input.fetchFn ?? fetch,
    checkpoint: discoveryCheckpoint,
    limiter,
    runBudget,
    maxRequests: Math.max(0, maxBuildRequests - usedByBuildQuery),
    retryCount: input.config?.referenceBatchRetryCount ?? DEFAULT_BATCH_RETRY_COUNT,
    retryBaseDelayMs: input.config?.referenceRetryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
    pricingForModel,
    routeForModel: (model) => routesByModel.get(normalized(model))!,
    log: input.log,
  }) : null
  let thinkingDiscovery: ReferenceThinkingDiscoveryRecordV1 | undefined
  if (discoveryQuery && discoveryCheckpoint) {
    const modelNames = new Map([modelConfig.upstreamModel, ...modelConfig.contrastModels].map((model) => [normalized(model), model]))
    type Discovered = readonly [string, ReferenceRequestRoute, { strategy: ThinkingDiscoveryStrategy; attempts: ThinkingDiscoveryAttemptV1[] } | null]
    const discoverRoute = async (key: string, route: ReferenceRequestRoute): Promise<Discovered> => {
      const isTarget = key === targetKey
      const model = modelNames.get(key) ?? route.model
      if (isTarget && route.type === 'antseed') return [key, route, null] as const
      const settled = contrastFallbacks[key]?.discovery
      if (settled) return [key, routeWithThinkingStrategy(route, settled.strategy), settled] as const
      try {
        const probe: ThinkingDiscoveryProbe = async (attempt) => {
          const reply = await discoveryQuery.probeThinking(model, routeWithThinkingStrategy(route, attempt.strategy), attempt.maxTokens)
          // No refusal of this setting: another one would fail on the seller in the same way.
          if (route.tee && !reply.ok && (reply.status === null || reply.status >= 500 || reply.status === 429)) throw new TeeReferenceError(reply.failure)
          return reply
        }
        // The audited model's setting comes from the audit rules' table: checked, never chosen. Contrast models are
        // only asked to build the bank, and keep discovery.
        // Only on OpenRouter with a provider pin, where the table's field is OpenRouter's (`auditThinkingForBank`).
        const table = isTarget && tableRoute(route) ? auditThinkingFor(input.model) : undefined
        const result = table
          ? await checkThinkingSetting({
            model: route.model,
            label: route.baseUrl,
            probe,
            primary: referenceStrategyForLevel(table.level),
            fallback: table.fallback ? referenceStrategyForLevel(table.fallback) : null,
            requireClean: true,
            log: input.log,
          })
          : await discoverThinkingSuppression({
            model: route.model,
            label: route.baseUrl,
            supportsPrefill: route.protocol !== 'anthropic-messages',
            probe,
            log: input.log,
          })
        return [key, routeWithThinkingStrategy(route, result.strategy), result] as const
      } catch (error) {
        // Out of requests is not a finding about the route: stop, and the next run continues.
        if (error instanceof ReferenceRequestBudgetError) throw error
        if (route.tee && !(error instanceof ThinkingDiscoveryError && error.attempts.some((attempt) => attempt.validAnswers !== null))) {
          input.log?.(`contrast model ${model} is asked at referenceEndpoint: its attested seller did not answer (${asError(error).message})`)
          noteFallback(key, null)
          await discoveryCheckpoint.keepContrastFallbacks(contrastFallbacks)
          return discoverRoute(key, endpointContrastRoute(key))
        }
        if (isTarget && !(input.config?.referenceAllowThinking === true && error instanceof ThinkingDiscoveryError
          && !asError(error).message.includes('refused every request'))) {
          throw error
        }
        input.log?.(`${asError(error).message}; continuing with 'bare' and ${THINKING_FALLBACK_MAX_TOKENS} tokens per request`)
        const attempts = error instanceof ThinkingDiscoveryError ? error.attempts : []
        return [key, routeWithThinkingStrategy(route, 'bare-expanded'), { strategy: 'bare-expanded' as const, ...thinkingStrategyRequest('bare-expanded'), attempts }] as const
      }
    }
    const discovered = await allSettledOrThrow([...routesByModel.entries()].map(([key, route]) => discoverRoute(key, route)))
    const contrasts: Record<string, ReferenceThinkingDiscoveryEntryV1> = {}
    let target: ReferenceThinkingDiscoveryEntryV1 | undefined
    for (const [key, route, result] of discovered) {
      routesByModel.set(key, route)
      if (!result) continue
      const model = modelNames.get(key) ?? route.model
      const entry = { model, strategy: result.strategy, attempts: result.attempts }
      if (key === targetKey) target = entry
      else contrasts[model] = entry
      if (contrastFallbacks[key]) noteFallback(key, entry)
    }
    thinkingDiscovery = {
      version: 1,
      method: 'kbf-reference-code-2026-09-30',
      ...(target && auditThinkingFor(input.model) && tableRoute(routesByModel.get(targetKey)!) ? { rule: THINKING_TABLE_RULE } : {}),
      ...(target ? { target } : {}),
      contrasts,
    }
  }
  const targetRoute = routesByModel.get(normalized(modelConfig.upstreamModel))!
  const queryProfileOn = (route: ReferenceRequestRoute) => createReferenceQueryProfile({
    upstreamModel: route.model,
    maxTokensPerRequest: Math.max(MAX_TOKENS, route.minMaxTokens ?? 0),
    requestTimeoutMs: timeoutMs,
  })
  // The reference endpoint's request settings stay out of the query profile. A target
  // whose own thinking discovery finds nothing is sent only the thinking suppression
  // from them, never omissions or provider pins.
  const endpointRequestOn = (route: ReferenceRequestRoute): ReferenceEndpointRequestV1 => ({
    reasoningStrategy: referenceReasoningStrategy(route),
    requestOverrides: route.requestOverrides,
    requestOmissions: route.requestOmissions,
    ...(route.assistantPrefill ? { assistantPrefill: KBF_THINKING_PREFILL } : {}),
  })
  if (settings) {
    const expected = {
      ...settings,
      referenceModel: input.model,
      // Aliases don't change how answers are measured, so a changed alias list never blocks a bank.
      serviceAliases: settings.serviceAliases,
      queryProfile: queryProfileOn(targetRoute),
      minimumMismatchDelta: REFERENCE_MINIMUM_MISMATCH_DELTA,
      generator: {
        name: 'antseed-simple-reference-builder', version: REFERENCE_BUILDER_VERSION, verifierKind: 'kbf',
        params: {
          enrollmentBatchingVersion: 2, enrollmentStabilityVersion: 2, referenceEndpointRequest: endpointRequestOn(targetRoute),
          ...(layoutFilterPasses > 0 ? { layoutFilterPasses } : {}),
        },
      },
      provenance: { sourceId: referenceSourceId(endpoint, targetRoute), trust: endpoint.trust },
    }
    if (probeBankCompatibilityHash(input.model, settings) !== probeBankCompatibilityHash(input.model, expected)
      || settings.generator.params.selfTestRuns !== selfTestRuns
      || settings.statisticalPowerEvidence.alpha !== REFERENCE_POWER_ALPHA
      || settings.statisticalPowerEvidence.clopperPearsonConfidence !== REFERENCE_POWER_CONFIDENCE
      || canonicalHashBytes32(settings.contrasts.map((entry) => normalized(entry.model)).sort())
        !== canonicalHashBytes32(modelConfig.contrastModels.map(normalized).sort())
      || canonicalHashBytes32((settings.generator.params.referenceProvider as { pinned?: unknown } | undefined)?.pinned ?? null)
        !== canonicalHashBytes32(targetRoute.providerRouting
          ? { order: targetRoute.providerRouting.order, allowFallbacks: false } : null)) {
      throw new Error('existing bank enrollment is incompatible with this build; do not mix measurements')
    }
  }
  const compatibilityHash = canonicalHashBytes32({
    ...build,
    // An attested seller's answers do not depend on where `referenceEndpoint` is. Its own are kept by their route, and
    // dropped by `useFallback` when it answers the questions from another address.
    ...(attestedTarget.tee ? {} : { endpoint: { ...build.endpoint, baseUrl: endpoint.baseUrl.replace(/\/+$/, ''), antseedPeerId: endpoint.antseedPeerId ?? null } }),
    timeoutMs,
    modelConfig: { ...build.modelConfig, targetRoute: answerSource(targetRoute) },
    reasoningStrategy: referenceReasoningStrategy(targetRoute),
    routesByModel: buildRoutes(),
  })
  const checkpoint = await ReferenceBuildCheckpoint.open(buildCheckpointPath(input), compatibilityHash,
    discover && (attestedTarget.tee || startedOn === null) ? { epoch: input.epoch ?? null, upstream: attestedTarget.tee?.upstream ?? null } : undefined, buildHash)
  const fallbackStore = discoveryCheckpoint ?? checkpoint
  await fallbackStore.keepContrastFallbacks(contrastFallbacks)
  const usedBefore = checkpoint.requestsUsed + discoveryUsedBefore
  if (usedBefore > 0) {
    input.log?.(
      `continuing from the checkpoint: ${usedBefore} of ${input.config?.referenceMaxRequestsPerBuild ?? DEFAULT_MAX_REQUESTS_PER_BUILD} `
      + 'requests for this build already used in earlier runs',
    )
  }
  const exchangesPath = referenceExchangesPath(input.referencesDir, input.model)
  const sellersOnly = new AttestedSellersOnly(`the ${input.model} question set`)
  /** Whether `referenceEndpoint` may still answer the questions: the labels of a bank come from one source. */
  const mayMove = (): boolean => !settings && !checkpoint.hasAttestedNumbers
  /** Moves a model whose attested seller failed to `referenceEndpoint`, for the rest of the build, or stops the build when that may not answer. */
  const leaveAttestedRoute = async (model: string, purpose: ReferenceBuildCostPurposeV1['purpose'], error: unknown): Promise<boolean> => {
    const key = normalized(model)
    if (key === targetKey) {
      if (!takeover!.takes(purpose) && !mayMove()) return sellersOnly.after(error)
      if (isContentFilterRefusal(error)) return false
      await takeover!.start(error)
      return true
    }
    const backup = endpointContrasts.get(key)
    if (!backup) return false
    if (!routesByModel.get(key)!.tee) return true
    input.log?.(`contrast model ${model} is asked at referenceEndpoint from now on: its attested seller failed (${asError(error).message})`)
    routesByModel.set(key, routeWithThinkingStrategy(backup, 'bare-expanded'))
    const discovered = thinkingDiscovery?.contrasts[model]
    if (discovered) discovered.strategy = 'bare-expanded'
    noteFallback(key, discovered ?? null)
    await fallbackStore.keepContrastFallbacks(contrastFallbacks)
    return true
  }
  const query = createReferenceQuery({
    leaveAttestedRoute,
    takeoverUnderway: (model, purpose) => normalized(model) === targetKey && takeover?.takes(purpose) ? takeover.underway : null,
    attestedRouteForModel: (model) => normalized(model) === targetKey && attestedTarget.tee ? targetRoute : null,
    unattestedWritingMaxTokens: () => takeover?.writingMaxTokens ?? CANDIDATE_WRITING_MAX_TOKENS,
    timeoutMs,
    fetchFn: input.fetchFn ?? fetch,
    checkpoint,
    limiter,
    runBudget,
    // Discovery requests count toward the same per-build budget.
    maxRequests: Math.max(0, maxBuildRequests - (discoveryCheckpoint?.requestsUsed ?? 0)),
    retryCount: input.config?.referenceBatchRetryCount ?? DEFAULT_BATCH_RETRY_COUNT,
    retryBaseDelayMs: input.config?.referenceRetryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
    pricingForModel,
    routeForModel: (model, purpose) => {
      if (normalized(model) === targetKey) {
        sellersOnly.assertOpen()
        if (takeover?.takes(purpose) && takeover.route) return takeover.route
      }
      return routesByModel.get(normalized(model)) ?? resolveReferenceRequestRoute({ endpoint, model, apiKey, catalog: input.catalog ?? null })
    },
    log: input.log,
  })
  // A model whose discovery found nothing that turns its thinking off writes questions with room to think too.
  const candidateWritingLimit = candidateWritingMaxTokens((thinkingDiscovery ?? initialDiscovery)?.target)
  if (candidateWritingLimit !== CANDIDATE_WRITING_MAX_TOKENS) {
    input.log?.(`nothing turns thinking off for ${modelConfig.upstreamModel}; question writing asks for up to ${candidateWritingLimit} tokens`)
  }
  const candidateWriting = new CandidateWritingPolicy(candidateWritingFallback(targetRoute), input.log, candidateWritingLimit)
  // A build that went on at `referenceEndpoint` stays there when it is resumed, so that it finds the answers it paid for.
  const hasMoved = checkpoint.hasUnattestedAnswers || (checkpoint.unattestedReplies > 0 && mayMove())
  if (unavailable && !hasMoved && !mayMove()) sellersOnly.stop(unavailable)
  if (hasMoved || unavailable) await takeover!.start(unavailable ?? new Error('an earlier run of this build went on there'))
  let wroteElsewhere = false
  /**
   * Lets `referenceEndpoint` write the questions when the attested seller wrote no list in a whole round, and answer them too
   * while that one gave no number; once, also when that round is replayed.
   */
  const writeElsewhere = async (): Promise<boolean> => {
    if (!takeover || wroteElsewhere || !checkpoint.hasAttestedWriting) return false
    wroteElsewhere = true
    await takeover.start(new Error('its attested seller wrote no questions in a whole round'), mayMove())
    return true
  }
  let collected: CollectedReferenceProbes | undefined
  const selfOutcomes: ReferenceProbeSelfTestV1[] = []
  let selected: {
    probes: KbfProbe[]
    selfTest: ReturnType<typeof aggregateKbfSelfTestOutcomes>
    power: ReturnType<typeof computeBinomialPower>
    contrasts: ReferenceContrastV1[]
    contrastDetection: ReferenceContrastDetectionV1[]
  } | null = null
  let undetectedContrasts: string[] = []
  const layoutCheckedProbeIds = new Set<string>()
  const layoutFilterStats = { checkedProbeCount: 0, droppedProbeCount: 0 }
  try {
    for (let targetCount = sizing.minimumProbeCount;
      targetCount <= sizing.maximumProbeCount;
      targetCount += sizing.probeStep) {
      const collect = (initialState: CollectedReferenceProbes | undefined) => collectReferenceProbes({
        model: modelConfig.upstreamModel,
        contrastModels: modelConfig.contrastModels,
        excludedDomains: modelConfig.excludedDomains,
        targetCount,
        candidateCountPerRound: CANDIDATE_COUNT,
        maxNoProgressRounds: input.config?.referenceMaxNoProgressRounds ?? DEFAULT_MAX_NO_PROGRESS_ROUNDS,
        query,
        log: input.log,
        initial: initialState,
        preferredContrastModels: undetectedContrasts,
        excludedProbeIds: input.excludedProbeIds,
        candidateWriting,
        writeElsewhere,
      })
      collected = await collect(collected)
      // Layout filter, as in the KBF reference code: ask probes again in single-domain batches of ten
      // and drop the ones whose answer moves, then refill. A size step adds about ten probes across
      // fifteen domains, which would be single-question requests, so a step that has unchecked
      // probes asks the whole unchecked pool (its reserve too) and later steps draw on the survivors.
      // The self-test below runs on the survivors only, as separate requests, so the error limit is
      // measured independently of the answers that chose them.
      while (layoutFilterPasses > 0) {
        const unchecked = (probe: KbfProbe) => !layoutCheckedProbeIds.has(probe.id)
        const pending = collected.probes.slice(selfOutcomes.length, targetCount).filter(unchecked)
        if (pending.length === 0) break
        const pool = [...pending, ...collected.reserveProbes.filter(unchecked)]
        const moved = await layoutFilterMovedProbeIds(
          modelConfig.upstreamModel, pool, layoutFilterPasses, query, input.log,
        )
        for (const probe of pool) layoutCheckedProbeIds.add(probe.id)
        layoutFilterStats.checkedProbeCount += pool.length
        layoutFilterStats.droppedProbeCount += moved.size
        input.log?.(
          `layout filter: ${moved.size}/${pool.length} pooled probes changed answer under audit layout; `
          + `${layoutFilterStats.droppedProbeCount}/${layoutFilterStats.checkedProbeCount} dropped so far`,
        )
        if (moved.size === 0) break
        removeCollectedProbes(collected, moved)
        collected = await collect(collected)
      }
      const additions = collected.probes.slice(selfOutcomes.length, targetCount)
      if (additions.length > 0) {
        input.log?.(
          `self-testing ${selfOutcomes.length + 1}-${targetCount} of ${targetCount} probes `
          + `(${selfTestRuns} runs)`,
        )
        selfOutcomes.push(...await querySelfTestOutcomes(
          modelConfig.upstreamModel,
          additions,
          selfTestRuns,
          query,
          input.log,
        ))
      }
      const probes = collected.probes.slice(0, targetCount)
      const selfTest = aggregateKbfSelfTestOutcomes(selfOutcomes.slice(0, targetCount))
      const power = computeBinomialPower({
        selfHamming: selfTest.hamming,
        selfTotal: selfTest.total,
        probeCount: targetCount,
        minimumMismatchDelta: REFERENCE_MINIMUM_MISMATCH_DELTA,
        alpha: REFERENCE_POWER_ALPHA,
        cpConfidence: REFERENCE_POWER_CONFIDENCE,
      })
      const contrasts = referenceContrasts(modelConfig.contrastModels, collected, probes)
      const contrastDetection = computeContrastDetection({
        probeIds: probes.map((probe) => probe.id),
        contrasts,
        answeredProbeIds: contrastAnsweredProbeIds(modelConfig.contrastModels, collected),
        // p0 comes from the pooled self-test runs, as in the audit verdict.
        selfHamming: selfTest.hamming,
        selfTotal: selfTest.total,
        alpha: REFERENCE_POWER_ALPHA,
        cpConfidence: REFERENCE_POWER_CONFIDENCE,
      })
      // A contrast that answered none of the selected probes (for example, an
      // unavailable model) cannot be tested and does not block the build.
      undetectedContrasts = contrastDetection
        .filter((entry) => entry.total > 0 && !entry.detected)
        .map((entry) => entry.model)
      input.log?.(
        `reference size ${targetCount}: power ${power.power.toFixed(3)}, `
        + `self-test ${selfTest.hamming}/${selfTest.total}, coverage ${selfTest.coverage.toFixed(3)}`
        + (contrastDetection.length > 0
          ? `, contrasts detected ${contrastDetection.length - undetectedContrasts.length}/${contrastDetection.length}`
          : ''),
      )
      if (selfTest.coverage >= 0.8 && selfTest.errorRate <= REFERENCE_MAXIMUM_SELF_TEST_ERROR_RATE
        && power.power >= sizing.minimumStatisticalPower
        && undetectedContrasts.length === 0) {
        selected = { probes, selfTest, power, contrasts, contrastDetection }
        break
      }
    }
  } catch (error) {
    if (asError(error).message.includes('reference generation made no progress')) await checkpoint.dropAnswers()
    throw error
  }
  if (!collected || !selected) {
    throw new Error(
      `reference remains underpowered at ${sizing.maximumProbeCount} probes; `
      + `required power ${sizing.minimumStatisticalPower.toFixed(3)}`
      + (undetectedContrasts.length > 0
        ? `; contrast models that would pass as SAME: ${undetectedContrasts.join(', ')}`
        : ''),
    )
  }
  const { probes, selfTest, power, contrasts, contrastDetection } = selected
  if (selfTest.coverage < 0.8) {
    await checkpoint.remove()
    throw new Error(`self-test coverage ${selfTest.coverage.toFixed(3)} is below 0.8`)
  }
  if (selfTest.errorRate > REFERENCE_MAXIMUM_SELF_TEST_ERROR_RATE) {
    await checkpoint.remove()
    throw new Error(`self-test error rate ${selfTest.errorRate.toFixed(3)} exceeds ${REFERENCE_MAXIMUM_SELF_TEST_ERROR_RATE}`)
  }
  // A new bank belongs to the source that answered its questions, whoever wrote them.
  const endpointRoute = takeover?.answers ? takeover.route : null
  const enrolledRoute = endpointRoute ?? targetRoute
  const discoveryRecord = thinkingDiscovery && endpointRoute && takeover?.checked
    ? { ...thinkingDiscovery, rule: THINKING_TABLE_RULE, target: { model: modelConfig.upstreamModel, ...takeover.checked } }
    : thinkingDiscovery ?? initialDiscovery
  const servedTargetProviders = query.servedProviders(modelConfig.upstreamModel)
  if (!enrolledRoute.providerRouting && servedTargetProviders.length > 1) {
    input.log?.(
      `warning: reference provider for ${modelConfig.upstreamModel} changed during the build `
      + `(${servedTargetProviders.join(', ')}); pin referenceProvider.order for a reproducible reference`,
    )
  }
  const enrolledUpstream = referenceUpstreamProvenance(endpoint, enrolledRoute)
  const answeredBy = endpointRoute ? enrolledUpstream : await withUnattestedReplies(enrolledUpstream, endpoint, checkpoint)
  const exchanges = await writeReferenceExchanges({
    path: exchangesPath,
    model: input.model,
    upstream: answeredBy,
    checkpoints: [...(discoveryCheckpoint ? [discoveryCheckpoint] : []), checkpoint],
  })
  const reference: KbfReferenceV1 = {
    version: KBF_REFERENCE_VERSION,
    kind: 'kbf',
    referenceId: '',
    referenceModel: input.model,
    serviceAliases: [input.model, ...(modelConfig.serviceAliases ?? [])]
      .map(normalized)
      .filter((service, index, services) => services.indexOf(service) === index),
    createdAt: new Date().toISOString(),
    source: 'generated',
    generator: {
      name: 'antseed-simple-reference-builder',
      version: REFERENCE_BUILDER_VERSION,
      verifierKind: 'kbf',
      params: {
        sourceId: endpoint.sourceId,
        upstreamModel: modelConfig.upstreamModel,
        referenceRoute: enrolledRoute.type === 'antseed' ? {
          type: enrolledRoute.type,
          baseUrl: enrolledRoute.baseUrl,
          service: enrolledRoute.model,
          peerId: enrolledRoute.peerId,
        } : undefined,
        excludedDomains: [...(modelConfig.excludedDomains ?? [])],
        candidateCount: collected.candidateCount,
        sizing,
        sizingAlgorithmVersion: REFERENCE_SIZING_ALGORITHM_VERSION,
        enrollmentBatchingVersion: 2,
        enrollmentStabilityVersion: 2,
        enrollmentEvidenceVersion: 1,
        selfTestRuns,
        referenceEndpointRequest: endpointRequestOn(enrolledRoute),
        ...(layoutFilterPasses > 0 ? {
          layoutFilterPasses,
          layoutFilter: {
            version: 2,
            method: 'kbf-layout-filter-audit-batches-v2',
            passes: layoutFilterPasses,
            batchSize: KBF_PROBES_PER_REQUEST,
            ...layoutFilterStats,
          },
        } : {}),
        ...(discoveryRecord ? { thinkingDiscovery: discoveryRecord } : {}),
        ...(candidateWriting.summary() ? { candidateWriting: candidateWriting.summary() } : {}),
        ...attestedContrastsRecord(contrastModels, routesByModel),
        ...(enrolledRoute.type === 'direct' ? {
          referenceProvider: {
            pinned: enrolledRoute.providerRouting
              ? { order: [...enrolledRoute.providerRouting.order], allowFallbacks: false }
              : null,
            served: servedTargetProviders,
          },
        } : {}),
      },
    },
    provenance: {
      sourceId: referenceSourceId(endpoint, enrolledRoute),
      trust: endpoint.trust,
      upstream: answeredBy,
    },
    queryProfile: queryProfileOn(enrolledRoute),
    selfTest,
    probes,
    selectedProbeCount: probes.length,
    minimumMismatchDelta: REFERENCE_MINIMUM_MISMATCH_DELTA,
    statisticalPower: power.power,
    statisticalPowerEvidence: {
      test: 'one-sided-binomial',
      alpha: REFERENCE_POWER_ALPHA,
      clopperPearsonConfidence: REFERENCE_POWER_CONFIDENCE,
      selfHamming: selfTest.hamming,
      selfTotal: selfTest.total,
      probeCount: probes.length,
      p0UpperBound: power.p0,
      alternativeMismatchRate: power.p1,
      criticalMismatchCount: power.criticalMismatchCount,
      power: power.power,
    },
    contrasts,
    contrastDetection,
  }
  reference.referenceId = computeReferenceId(reference)
  const validated = validateKbfReferenceV1(reference, {
    minimumStatisticalPower: sizing.minimumStatisticalPower,
  })
  const path = referencePath(input.referencesDir, input.model)
  await writeJsonAtomic(path, validated)
  const cost = summarizeReferenceCosts([
    ...(discoveryQuery?.paidRequests() ?? []),
    ...query.paidRequests(),
  ])
  const answeredContrastModelsByProbeId = new Map(validated.probes.map((probe) => [
    probe.id,
    [...(collected.answeredContrastModelsByProbeId?.get(probe.id) ?? modelConfig.contrastModels)],
  ]))
  return {
    reference: validated,
    path,
    exchanges,
    cost,
    answeredContrastModelsByProbeId,
    finalize: async () => {
      await checkpoint.remove()
      await discoveryCheckpoint?.remove()
    },
  }
}

/** The provider pin a bank was enrolled with: null for none, undefined when the bank does not say. */
function recordedProviderPin(settings: KbfReferenceV1): { order?: string[] } | null | undefined {
  return (settings.generator.params.referenceProvider as { pinned?: { order?: string[] } | null } | undefined)?.pinned
}

/**
 * The route a bank's reference model is asked on after its enrollment: the endpoint, upstream and request
 * settings the bank recorded, pinned to the provider that answered its enrollment.
 */
function bankReferenceRoute(input: VerifierBuyerProxyOptions & {
  endpoint: VerifierReferenceEndpointConfig
  modelConfig: VerifierReferenceModelConfig
  settings: KbfReferenceV1
  config: VerifierCLIConfig | undefined
  catalog: VerifierModelCatalog | null
}): { route: ReferenceRequestRoute; recordedPin: ReturnType<typeof recordedProviderPin> } {
  const { endpoint, modelConfig, settings } = input
  const recordedPin = recordedProviderPin(settings)
  const configured = resolveReferenceRequestRoute({
    endpoint,
    model: modelConfig.upstreamModel,
    apiKey: (endpoint.apiKeyEnv ? process.env[endpoint.apiKeyEnv] : undefined) ?? endpoint.apiKey,
    catalog: input.catalog,
    referenceRoute: modelConfig.referenceRoute,
    // The pin the bank recorded, so the set is asked of the provider that answered its enrollment.
    referenceProvider: recordedPin === undefined
      ? modelConfig.referenceProvider
      : recordedPin?.order?.length ? { order: [...recordedPin.order] } : undefined,
    upstream: modelConfig.upstream ? {
      name: modelConfig.upstream.name,
      model: modelConfig.upstream.model,
      config: input.config?.upstreams?.[modelConfig.upstream.name],
    } : undefined,
    buyerProxyPort: input.buyerProxyPort,
    buyerDataDir: input.buyerDataDir,
  })
  return { route: withRecordedSettings(pinnedToAttested(configured, recordedAttestedUpstream(settings)), settings), recordedPin }
}

/** The attested upstream that answered a bank's enrollment, or none when the bank records none. */
function recordedAttestedUpstream(settings: KbfReferenceV1): AttestedUpstream | undefined {
  const attested = (settings.provenance?.upstream as Partial<ReferenceUpstreamProvenanceV1> | undefined)?.attested
  return isAttestedUpstream(attested) ? { protocol: attested.protocol, endpoint: attested.endpoint, model: attested.model } : undefined
}

function pinnedToAttested(route: ReferenceRequestRoute, upstream: AttestedUpstream | undefined): ReferenceRequestRoute {
  return route.tee && upstream ? { ...route, tee: { ...route.tee, upstream } } : route
}

/** The attested upstream that answered each contrast model of a bank's first build, by model id; the others were asked at `referenceEndpoint`. */
function recordedAttestedContrasts(settings: KbfReferenceV1): Map<string, AttestedUpstream> {
  const recorded = Object.entries((settings.generator.params.attestedContrasts ?? {}) as Record<string, unknown>)
  return new Map(recorded.flatMap(([model, upstream]) => isAttestedUpstream(upstream) ? [[normalized(model), upstream] as const] : []))
}

/** `generator.params.attestedContrasts`: absent when no contrast model stayed on an attested seller. */
function attestedContrastsRecord(
  models: readonly string[],
  routes: ReadonlyMap<string, ReferenceRequestRoute>,
): { attestedContrasts?: Record<string, AttestedUpstream> } {
  const attested = models.flatMap((model) => {
    const upstream = routes.get(normalized(model))?.tee?.upstream
    return upstream ? [[model, upstream] as const] : []
  })
  return attested.length > 0 ? { attestedContrasts: Object.fromEntries(attested) } : {}
}

/**
 * The route that asks a contrast model of an attested seller of the buyer, when one qualifies for it by the same rule as for
 * the audited model; null leaves it at `referenceEndpoint`. That is safe for a contrast
 * model only: it never says which answer is right. `upstream` is the one a bank's first questions were asked on.
 */
async function attestedContrastRoute(
  model: string,
  { buyerProxyPort, buyerDataDir }: VerifierBuyerProxyOptions,
  upstream: AttestedUpstream | undefined,
  fetchFn: typeof fetch,
  log: ((message: string) => void) | undefined,
): Promise<ReferenceRequestRoute | null> {
  if (buyerProxyPort === undefined || !buyerDataDir) return null
  const route: ReferenceRequestRoute = {
    type: 'antseed',
    baseUrl: `http://127.0.0.1:${buyerProxyPort}/v1`,
    model: model.slice(model.lastIndexOf('/') + 1),
    tee: { upstreamModel: model, dataDir: buyerDataDir, ...(upstream ? { upstream } : {}) },
    pricing: ATTESTED_CONTRAST_MAX_PRICE,
    requestOverrides: {},
    // A contrast answers each question once, so it is asked as in an audit and at `referenceEndpoint`: at temperature 0.
    requestOmissions: [],
  }
  try {
    const attested = await withAttestedUpstream(route, undefined, { fetchFn, retryCount: 1, retryBaseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS })
    log?.(`contrast model ${model} is asked on an attested TEE seller (${attested.tee!.upstream!.endpoint})`)
    return attested
  } catch (error) {
    log?.(`contrast model ${model} is asked at referenceEndpoint: ${asError(error).message}`)
    return null
  }
}

/**
 * The route of a build; an attested one pinned to the one upstream every answer of its bank comes from: the bank's own for
 * more questions of it, else the one the seller is attested to use now. Rejects before any model is asked.
 */
async function withAttestedUpstream(route: ReferenceRequestRoute, settings: KbfReferenceV1 | undefined, options: {
  fetchFn: typeof fetch
  retryCount: number
  retryBaseDelayMs: number
}): Promise<ReferenceRequestRoute> {
  const pinned = pinnedToAttested(route, settings && recordedAttestedUpstream(settings))
  const search = teeSearchOf(pinned)
  if (!search) return route
  for (let attempt = 1; ; attempt += 1) {
    try {
      // A build or an audit starts here: on the sellers and prices of now, not on an earlier choice of this process.
      const seller = await findTeeSeller(search, options.fetchFn, undefined, true)
      const upstream = await currentAttestedUpstream(seller, options.fetchFn).catch((error: unknown) => { throw afterSellerFailure(search, seller, error) })
      return pinnedToAttested(pinned, upstream)
    } catch (error) {
      if (!isRetryableReferenceError(error) || attempt > options.retryCount) throw error
      await sleep(retryDelayMs(error, options.retryBaseDelayMs, attempt))
    }
  }
}

/** What an attested route asks of any seller. */
function teeSearchOf(route: ReferenceRequestRoute): TeeReferenceSearch | null {
  if (!route.tee) return null
  if (!route.pricing) throw new Error('An attested reference route names no price')
  return { ...route.tee, baseUrl: route.baseUrl.replace(/\/+$/, ''), service: route.model, maxPrice: route.pricing }
}

/**
 * The error to go on with after `seller` failed with `error`: a retry looks for another one on the upstream, unless the
 * answer itself is at fault.
 */
function afterSellerFailure(search: TeeReferenceSearch, seller: TeeReferenceRoute, error: unknown): unknown {
  if (!isSellerFailure(error)) return error
  dropTeeSeller(search, seller)
  if (error instanceof UnprovenAnswerError) {
    const refused = new UnprovenAnswerError(error.message, { refused: true, retryable: true })
    refused.usage = error.usage
    return refused
  }
  // This seller's refusal is final only for it.
  return error instanceof TeeReferenceError || (error instanceof ReferenceEndpointError && !isRetryableReferenceError(error))
    ? new TeeReferenceError(error.message, { retryable: true })
    : error
}

/** Where `asker` asks a bank's reference: its route (`bankReferenceRoute`), checked to be the one the bank was enrolled on. */
function enrolledReferenceRoute(input: VerifierBuyerProxyOptions & {
  model: string
  settings: KbfReferenceV1
  config: VerifierCLIConfig | undefined
  catalog?: VerifierModelCatalog | null
}, asker: string): ReturnType<typeof bankReferenceRoute> & {
  config: VerifierCLIConfig
  /** `config` as this bank is asked with it (`configOfBank`). */
  bankConfig: VerifierCLIConfig
  endpoint: VerifierReferenceEndpointConfig
} {
  const { config, settings } = input
  if (!config?.referenceEndpoint) throw new Error('verifier.referenceEndpoint is required')
  const endpoint = config.referenceEndpoint
  const bankConfig = configOfBank(config, input.model, settings)
  const model = findVerifierModel(bankConfig, input.model)?.[1]
  if (!model) throw new Error(`${input.model} is not an audited model`)
  // Not `resolveVerifierModelConfig`: the bank keeps its contrast models, so whether new ones could be chosen does not matter.
  const resolved = bankReferenceRoute({
    endpoint, modelConfig: withAntseedUpstreamRoute(bankConfig, model), settings, config, catalog: input.catalog ?? null,
    buyerProxyPort: input.buyerProxyPort, buyerDataDir: input.buyerDataDir,
  })
  assertEnrolledRoute(asker, settings, endpoint, resolved.route)
  return { ...resolved, config, bankConfig, endpoint }
}

/** A bank's reference is asked only where the bank was enrolled: its answers are the reference's own only there. */
function assertEnrolledRoute(asker: string, settings: KbfReferenceV1, endpoint: VerifierReferenceEndpointConfig, route: ReferenceRequestRoute): void {
  const enrolledOn = settings.provenance?.sourceId
  if (route.tee && !route.tee.upstream) {
    throw new Error(`${asker} would ask an attested seller, but this bank was enrolled on ${String(enrolledOn)} and records no attested upstream; it needs a new bank`)
  }
  if ((settings.provenance || route.tee) && enrolledOn !== referenceSourceId(endpoint, route)) {
    throw new Error(`${asker} would ask ${referenceSourceId(endpoint, route)}, but this bank was enrolled on ${String(enrolledOn)}`)
  }
}

/**
 * Rejects unless each of `references`, a bank's question sets, was enrolled where its model is asked: on an attested
 * upstream, or at `referenceEndpoint`. Whether a seller qualifies now does not matter: a calibrated set needs none. Only
 * for a model whose reference is attested (`usesAttestedReference`).
 */
export function assertAttestedBankSource(input: VerifierBuyerProxyOptions & {
  model: string
  references: readonly KbfReferenceV1[]
  config: VerifierCLIConfig | undefined
}): void {
  for (const settings of input.references) enrolledReferenceRoute({ ...input, settings }, 'the audit')
}

/** One reference request of the tokenizer pre-check: the input tokens the reference model counted for `content`. */
export interface ReferenceInputTokensV1 {
  /**
   * The whole input the reference reports, read from its answer exactly as a seller's signed response is read
   * (`responseBodyInputUsage`). Null when the request failed or reported no usage (a count of zero is no count).
   */
  inputTokens: number | null
  /** The answer reports cached input: its count says nothing reliable about the text. */
  cachedInput: boolean
  /** The cache members the answer reports above zero, by path (`responseBodyInputUsage`). */
  cache?: Readonly<Record<string, number>>
  /** The provider that answered, when the endpoint names it. */
  provider: string | null
  attestation?: string
  failure: string | null
}

const REFERENCE_INPUT_TOKENS_TRIES = 3

/**
 * Asks one question until `isAnswered`, up to `REFERENCE_INPUT_TOKENS_TRIES` times, and returns what each try gave. It is
 * not asked again once an attested seller was paid for an answer that is no use (`paid`), or `signal` has aborted.
 */
async function askUntilAnswered<T>(
  ask: (paid: () => void) => Promise<T>,
  isAnswered: (result: T) => boolean,
  { retryBaseDelayMs, signal }: { retryBaseDelayMs: number; signal: AbortSignal | undefined },
): Promise<{ result: T; tries: T[] }> {
  let isPaid = false
  const tries: T[] = []
  for (;;) {
    const result = await ask(() => { isPaid = true })
    tries.push(result)
    if (isAnswered(result) || isPaid || tries.length >= REFERENCE_INPUT_TOKENS_TRIES || signal?.aborted) return { result, tries }
    await untilAborted(sleep(retryBaseDelayMs * 3 * tries.length), signal, 'aborted').catch(() => undefined)
    if (signal?.aborted) return { result, tries }
  }
}

/**
 * Asks a bank's reference model for the input tokens of each `contents` entry, sent as the only user message on
 * the bank's own route (`bankReferenceRoute`), for the tokenizer pre-check (`tokenizer-precheck.ts`). The answer's
 * text is not used. A failed or unreadable request is asked up to twice more; it never throws for one request.
 */
export async function askReferenceInputTokens(input: VerifierBuyerProxyOptions & {
  model: string
  /** A reference of the bank whose route is asked (the epoch's audit set). */
  settings: KbfReferenceV1
  contents: readonly string[]
  /** Reply limit of each request; a route that needs a larger budget to answer at all keeps its own. */
  maxTokens: number
  config: VerifierCLIConfig | undefined
  catalog?: VerifierModelCatalog | null
  fetchFn?: typeof fetch
  requestLimiter?: ReferenceRequestLimiter
  timeoutMs?: number
  /** Once aborted, no request is tried again: the measurement's time is up. */
  signal?: AbortSignal
}): Promise<{ upstream: ReferenceUpstreamProvenanceV1; oneProvider: boolean; results: ReferenceInputTokensV1[] }> {
  const { endpoint, route, limiter, fetchFn, timeoutMs, retryBaseDelayMs } = referenceAskEnvironment(input, 'the pre-check')
  const ask = async (content: string, paid: () => void): Promise<ReferenceInputTokensV1> => {
    const body = {
      messages: [{ role: 'user', content }],
      max_tokens: Math.max(input.maxTokens, route.minMaxTokens ?? 0),
      stream: false,
    }
    // The count is read from the answer's own bytes, not from the completion's parsed usage: the native
    // Anthropic shape reports fresh input apart from its cache counts, and a seller's count is the whole input.
    const read = (exchange: ReferenceRawExchange): ReferenceInputTokensV1 => {
      const usage = responseBodyInputUsage(new TextEncoder().encode(exchange.responseBody))
      if (route.tee && usage.inputTokens === null) paid()
      return {
        ...usage,
        provider: answeringProvider(exchange.responseBody),
        ...(exchange.attestation ? { attestation: exchange.attestation } : {}),
        failure: usage.inputTokens === null ? 'the reference endpoint reported no input tokens' : null,
      }
    }
    const timeUp = 'the pre-check\'s time for the reference is up'
    try {
      // The wait for a slot ends at the abort too: a request whose measurement has run out leaves the queue, takes no
      // paced slot later, and does not hold its caller.
      return read((await postReferenceAttempt(limiter, route, body, timeoutMs, fetchFn, input.signal, timeUp)).exchange)
    } catch (error) {
      // An answer without text still counted its input.
      if (error instanceof EmptyReferenceResponseError && error.exchange) return read(error.exchange)
      if (error instanceof ReferenceUsageMissingError && error.isPaid) return read(error.completion.exchange)
      if (isPaidUnproven(error)) paid()
      return { inputTokens: null, cachedInput: false, provider: null, failure: asError(error).message.slice(0, 300) }
    }
  }
  const results = await Promise.all(input.contents.map(async (content) => (
    await askUntilAnswered((paid) => ask(content, paid), ({ inputTokens }) => inputTokens !== null, { retryBaseDelayMs, signal: input.signal })
  ).result))
  return { upstream: referenceUpstreamProvenance(endpoint, route), oneProvider: routeProviders(route) !== 'several', results }
}

/**
 * What is known of the providers behind a reference route.
 * - `one`: a pinned Antseed peer, or OpenRouter pinned to one provider.
 * - `assumed-one`: an endpoint not known as a router. It may still be one.
 * - `several`: a router that may serve several and, naming none in its answers, leaves a measurement's host unknown. So
 *   does an attested seller: its attestation proves which API it asks, not that one deployment answers there.
 */
function routeProviders(route: ReferenceRequestRoute): 'one' | 'assumed-one' | 'several' {
  if (route.type === 'antseed') return route.tee ? 'several' : 'one'
  const router = route.upstream?.type === 'openrouter' || /openrouter\.ai/i.test(route.baseUrl)
  if (!router) return 'assumed-one'
  return route.providerRouting?.order.length === 1 ? 'one' : 'several'
}

/**
 * What both reference asks share: the endpoint, the bank's own route, and the request settings. The route must be the
 * one the bank was enrolled on: the reference's answers are its own only there (`asker` names the test in the error).
 */
function referenceAskEnvironment(input: VerifierBuyerProxyOptions & {
  model: string
  settings: KbfReferenceV1
  config: VerifierCLIConfig | undefined
  catalog?: VerifierModelCatalog | null
  fetchFn?: typeof fetch
  requestLimiter?: ReferenceRequestLimiter
  timeoutMs?: number
}, asker: string): {
  endpoint: NonNullable<VerifierCLIConfig['referenceEndpoint']>
  route: ReferenceRequestRoute
  limiter: ReferenceRequestLimiter
  fetchFn: typeof fetch
  timeoutMs: number
  retryBaseDelayMs: number
} {
  const { endpoint, route } = enrolledReferenceRoute(input, asker)
  return {
    endpoint,
    route,
    limiter: input.requestLimiter ?? createReferenceRequestLimiter(input.config),
    fetchFn: input.fetchFn ?? fetch,
    timeoutMs: input.timeoutMs ?? input.settings.queryProfile.requestTimeoutMs,
    retryBaseDelayMs: input.config?.referenceRetryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
  }
}

/**
 * One try of a reference request: it waits for the model's slot, is not sent when `signal` has aborted by then, and
 * its wait for the slot ends at the abort too (a request whose time has run out leaves the queue, takes no paced slot
 * later and does not hold its caller). Rejects with `timeUp` then. The callers keep their own reading and retries.
 */
function postReferenceAttempt(
  limiter: ReferenceRequestLimiter,
  route: ReferenceRequestRoute,
  body: Parameters<typeof postChatCompletion>[1],
  timeoutMs: number,
  fetchFn: typeof fetch,
  signal: AbortSignal | undefined,
  timeUp: string,
): ReturnType<typeof postChatCompletion> {
  return untilAborted(limiter.run(route.model, async () => {
    if (signal?.aborted) throw new Error(timeUp)
    return postChatCompletion(route, body, timeoutMs, fetchFn, signal)
  }, signal), signal, timeUp)
}

/** One reply of the reference. */
export interface ReferenceReply {
  /** What was sent on the wire. */
  requestBody: Uint8Array
  /** What was asked: the body as the route made it, before a protocol's own rewrite. */
  askedBody: Uint8Array
  /** The answer's status and bytes; null when the request failed. */
  response: { statusCode: number; body: Uint8Array } | null
  /** The provider the answer names; null when it names none. */
  provider: string | null
  attestation?: string
  failure: string | null
  /** Requests sent for this reply, and how many were answered with a rate limit. */
  tries: number
  rateLimited: number
}

/**
 * Asks a bank's reference model to repeat each of `texts`, on the bank's own route (`bankReferenceRoute`), for the
 * echo check (`output-echo.ts`), and returns each answer's raw bytes with the request sent: the check reads them
 * exactly as it reads a seller's. A failed request is asked up to twice more; it never throws for one request.
 */
export async function askReferenceReplies(input: VerifierBuyerProxyOptions & {
  model: string
  settings: KbfReferenceV1
  /** The full user message of each request. */
  contents: readonly string[]
  /**
   * The whole body of each request instead (FLIPS: the same body its sellers get); the route still sets the model,
   * its pin and its own overrides, and each result's `requestBody` is what was sent.
   */
  bodies?: readonly Record<string, unknown>[]
  /**
   * Send `bodies` as they are: the route keeps only its model, transport and provider pin, none of the bank's
   * overrides, omissions, prefill or token floor (FLIPS: the eval's request, exactly).
   */
  plainRoute?: boolean
  maxTokens: number
  config: VerifierCLIConfig | undefined
  catalog?: VerifierModelCatalog | null
  fetchFn?: typeof fetch
  requestLimiter?: ReferenceRequestLimiter
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<{
  upstream: ReferenceUpstreamProvenanceV1
  /** The route serves one provider: a pinned peer that is not asked as an attested one, a provider pin of one, or an endpoint that is not a router. */
  oneProvider: boolean
  /**
   * The route is proven to serve one provider: a pinned Antseed peer (not an attested one), or OpenRouter pinned to one provider. Any other
   * endpoint may be a router, so its unnamed answers are no one provider's (FLIPS).
   */
  provenOneProvider: boolean
  results: ReferenceReply[]
}> {
  const { endpoint, route: bankRoute, limiter, fetchFn, timeoutMs, retryBaseDelayMs } = referenceAskEnvironment(input, 'the echo check')
  const route: ReferenceRequestRoute = input.plainRoute
    ? { ...bankRoute, requestOverrides: {}, requestOmissions: [], assistantPrefill: undefined, minMaxTokens: undefined }
    : bankRoute
  const encoder = new TextEncoder()
  const ask = async (content: string, given: Record<string, unknown> | undefined, paid: () => void) => {
    const body = given ?? { messages: [{ role: 'user', content }], max_tokens: Math.max(input.maxTokens, route.minMaxTokens ?? 0), stream: false }
    const read = (exchange: ReferenceRawExchange) => ({
      rateLimited: false,
      requestBody: encoder.encode(exchange.requestBody),
      askedBody: encoder.encode(exchange.routedBody ?? exchange.requestBody),
      response: { statusCode: exchange.status, body: encoder.encode(exchange.responseBody) },
      provider: answeringProvider(exchange.responseBody),
      ...(exchange.attestation ? { attestation: exchange.attestation } : {}),
      failure: null,
    })
    const timeUp = 'the reference\'s time is up'
    try {
      // The wait for a slot (a cooldown can be long) ends at the abort too, not only the request.
      return read((await postReferenceAttempt(limiter, route, body, timeoutMs, fetchFn, input.signal, timeUp)).exchange)
    } catch (error) {
      if (error instanceof EmptyReferenceResponseError && error.exchange) return read(error.exchange)
      // On the plain route (FLIPS) an answer without usage is still an answer: its bytes are read, never its billing.
      // The cap and echo checks need the count, so for them it is a failed request, asked again unless an attested seller was paid for it.
      if (input.plainRoute && error instanceof ReferenceUsageMissingError) return read(error.completion.exchange)
      if (isPaidUnproven(error) || (error instanceof ReferenceUsageMissingError && error.isPaid)) paid()
      const asked = encoder.encode(JSON.stringify(applyReferenceRouteToBody(route, body)))
      return {
        rateLimited: error instanceof ReferenceEndpointError && error.status === 429,
        requestBody: asked, askedBody: asked, response: null, provider: null, failure: asError(error).message.slice(0, 300),
      }
    }
  }
  const asks: Array<{ content: string; body?: Record<string, unknown> }> = input.bodies
    ? input.bodies.map((body) => ({ content: '', body }))
    : input.contents.map((content) => ({ content }))
  const results = await Promise.all(asks.map(async ({ content, body }) => {
    const { result, tries } = await askUntilAnswered((paid) => ask(content, body, paid), ({ response }) => response !== null, { retryBaseDelayMs, signal: input.signal })
    return { ...result, tries: tries.length, rateLimited: tries.filter(({ rateLimited }) => rateLimited).length }
  }))
  const providers = routeProviders(route)
  return {
    upstream: referenceUpstreamProvenance(endpoint, route),
    oneProvider: providers !== 'several',
    provenOneProvider: providers === 'one',
    results,
  }
}

/** The provider an OpenRouter-style answer names; null when it names none. */
function answeringProvider(responseBody: string): string | null {
  try {
    return optionalString((JSON.parse(responseBody) as { provider?: unknown } | null)?.provider)
  } catch {
    return null
  }
}

/**
 * Calibrates a question set: asks the pinned reference endpoint each batch of each reference exactly
 * as a seller is asked it (`kbfAuditBatches`), at temperature 0 with the bank's recorded thinking
 * suppression and token budget, and treats the replies as a seller audit does: `<think>` blocks
 * stripped, a reply cut off at the token limit unscored, a batch with any answer missing asked again
 * up to twice and the fullest attempt kept. Prompt variants are seeded per batch so that an
 * interrupted run replays its checkpointed answers instead of paying for them twice. The same
 * endpoint, pin and request settings as the bank's enrollment, or it throws.
 */
export async function calibrateReferenceSets(input: VerifierBuyerProxyOptions & {
  model: string
  /** The audit set first, then its extra sets. They come from one bank, so they share its settings. */
  references: readonly KbfReferenceV1[]
  passes: number
  checkpointPath: string
  exchangesPath: string
  config: VerifierCLIConfig | undefined
  catalog?: VerifierModelCatalog | null
  fetchFn?: typeof fetch
  log?: (message: string) => void
  requestLimiter?: ReferenceRequestLimiter
  /** New requests this call may make; an unfinished calibration continues in the next run. */
  maxNewRequests: number
  /** The calibration's total, including earlier runs. */
  maxRequests: number
  now?: () => number
}): Promise<{
  calibrations: KbfReferenceCalibrationV1[]
  exchanges: ReferenceExchangesFileV1
  cost: ReferenceBuildCostV1
  finalize: () => Promise<void>
}> {
  assertPositiveInteger(input.passes, 'calibration passes')
  assertPositiveInteger(input.maxRequests, 'maxRequests')
  const settings = input.references[0]
  if (!settings) throw new Error('calibration needs a reference')
  const catalog = input.catalog ?? null
  const { bankConfig, endpoint, route, recordedPin } = enrolledReferenceRoute({ ...input, settings }, 'calibration')
  const modelConfig = resolveVerifierModelConfig(bankConfig, input.model, catalog)
  const pricing = referenceTargetPricing(modelConfig, catalog)
  if (recordedPin !== undefined && canonicalHashBytes32(recordedPin)
    !== canonicalHashBytes32(route.providerRouting ? { order: route.providerRouting.order, allowFallbacks: false } : null)) {
    throw new Error(`calibration would ask another provider than the one this bank's ${input.model} enrollment pinned`)
  }
  /** What the calibration is, without the route to the bank's source. */
  const calibration = {
    version: 1,
    kind: 'antseed-set-calibration',
    model: normalized(input.model),
    referenceIds: input.references.map((reference) => reference.referenceId),
    passes: input.passes,
  }
  const checkpoint = await ReferenceBuildCheckpoint.open(input.checkpointPath, canonicalHashBytes32({
    ...calibration,
    route: answerSource(route),
  }), undefined, canonicalHashBytes32(calibration))
  if (checkpoint.requestsUsed > 0) input.log?.(`calibration continues from its checkpoint: ${checkpoint.requestsUsed} requests already used`)
  // The limits a calibration sets are those of the source the bank was enrolled on, so no other one answers.
  const sellersOnly = new AttestedSellersOnly(`the ${input.model} calibration`)
  const query = createReferenceQuery({
    timeoutMs: settings.queryProfile.requestTimeoutMs,
    fetchFn: input.fetchFn ?? fetch,
    checkpoint,
    limiter: input.requestLimiter ?? createReferenceRequestLimiter(input.config),
    runBudget: { limit: input.maxNewRequests, used: 0 },
    maxRequests: input.maxRequests,
    retryCount: input.config?.referenceBatchRetryCount ?? DEFAULT_BATCH_RETRY_COUNT,
    retryBaseDelayMs: input.config?.referenceRetryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
    pricingForModel: () => pricing,
    routeForModel: () => {
      sellersOnly.assertOpen()
      return route
    },
    leaveAttestedRoute: async (_model, _purpose, error) => sellersOnly.after(error),
    log: input.log,
  })
  const calibratedAt = new Date(input.now?.() ?? Date.now()).toISOString()
  const calibrations = await allSettledOrThrow(input.references.map(async (reference): Promise<KbfReferenceCalibrationV1> => {
    const auditBatches = kbfAuditBatches(reference.probes)
    const batches: KbfCalibrationBatchV1[] = []
    const answersByPass = await allSettledOrThrow(Array.from({ length: input.passes }, async (_unused, pass) => {
      const seed = `calibration-${reference.referenceId}-${pass}`
      const answers = new Array<number | null>(reference.probes.length).fill(null)
      await allSettledOrThrow(auditBatches.map(async (batch, batchIndex) => {
        const promptVariantId = seededPromptVariantId(seed, batch.probes)
        const asked = await askCalibrationBatch({
          model: modelConfig.upstreamModel, probes: batch.probes, query, seed: `${seed}-${batchIndex}`, promptVariantId,
          maxTokens: settings.queryProfile.maxTokensPerRequest,
        })
        for (const [position, originalIndex] of batch.indexes.entries()) answers[originalIndex] = asked.answers[position] ?? null
        batches.push({
          pass, batchIndex, probeIds: batch.probes.map((probe) => probe.id), promptVariantId, attempts: asked.attempts,
          ...(asked.truncated ? { truncated: true as const } : {}),
        })
      }))
      return answers
    }))
    const outcomes: ReferenceProbeSelfTestV1[] = reference.probes.map((probe, index) => {
      const answers = answersByPass.map((pass) => pass[index] ?? null)
      return { probeId: probe.id, answers, matches: computeMatchVector(answers, answers.map(() => probe)) }
    })
    return {
      version: 1,
      method: KBF_CALIBRATION_METHOD,
      passes: input.passes,
      ...aggregateKbfSelfTestOutcomes(outcomes),
      batches: batches.sort((left, right) => left.pass - right.pass || left.batchIndex - right.batchIndex),
      calibratedAt,
    }
  }))
  const exchanges = await writeReferenceExchanges({
    path: input.exchangesPath,
    model: input.model,
    upstream: referenceUpstreamProvenance(endpoint, route),
    checkpoints: [checkpoint],
  })
  return {
    calibrations,
    exchanges,
    cost: summarizeReferenceCosts(query.paidRequests()),
    finalize: () => checkpoint.remove(),
  }
}

/** One calibration batch under the seller rules of `executeProxyProbeBatch`. */
async function askCalibrationBatch(input: {
  model: string
  probes: readonly KbfProbe[]
  query: ReferenceQuery
  seed: string
  promptVariantId: string
  maxTokens: number
}): Promise<{ answers: Array<number | null>; attempts: number; truncated: boolean }> {
  const { model, probes, query } = input
  const empty = (): Array<number | null> => probes.map(() => null)
  let best = { answers: empty(), truncated: false, scored: -1 }
  let attempts = 0
  while (attempts <= KBF_LOW_COVERAGE_RETRIES) {
    const cacheDomain = attempts === 0 ? input.seed : `${input.seed}-low-coverage-retry-${attempts}`
    attempts += 1
    let content: string | null = null
    let finishReason: string | null | undefined
    try {
      content = await query(model, {
        ...buildKbfChatRequestBody(model, probes, { maxTokens: input.maxTokens, variantId: input.promptVariantId }),
        // No top_p, matching audits and the KBF reference code.
        temperature: 0,
        __antseedReferenceCacheDomain: cacheDomain,
      }, { onUsage: (usage) => { finishReason = usage.finishReason } })
    } catch (error) {
      // The provider's content filter refuses the batch's text again on every ask: it goes unanswered,
      // as a seller's filtered batch does in an audit. So does one whose paid answer is not proven.
      if (isContentFilterRefusal(error) || isPaidUnproven(error)) break
      // A seller's empty or timed-out reply is an unanswered batch, asked again; so is the reference's.
      if (error instanceof EmptyReferenceResponseError) finishReason = error.finishReason
      else if (!isUnansweredBatchError(error)) throw error
    }
    const truncated = isKbfTokenLimitFinishReason(finishReason)
    const answers = content === null || truncated ? empty() : parseKbfAnswers(stripKbfThinkBlocks(content), probes.length)
    const matches = computeMatchVector(answers, [...probes])
    const scored = matches.filter((match) => match !== null).length
    if (scored > best.scored) best = { answers, truncated, scored }
    if (!hasMissingKbfAnswers(computeMatchVector(best.answers, [...probes]))) break
  }
  return { answers: best.answers, attempts, truncated: best.truncated }
}

function referenceContrasts(
  contrastModels: readonly string[],
  collected: CollectedReferenceProbes,
  probes: readonly KbfProbe[],
): ReferenceContrastV1[] {
  const selectedIds = new Set(probes.map((probe) => probe.id))
  return contrastModels.map((model) => ({
    model,
    distinguishingProbeIds: (collected.distinguishingProbeIdsByModel.get(model) ?? [])
      .filter((probeId) => selectedIds.has(probeId)),
  }))
}

function contrastAnsweredProbeIds(
  contrastModels: readonly string[],
  collected: CollectedReferenceProbes,
): Map<string, Set<string>> {
  const answered = new Map(contrastModels.map((model) => [model, new Set<string>()]))
  for (const [probeId, models] of collected.answeredContrastModelsByProbeId ?? []) {
    for (const model of models) answered.get(model)?.add(probeId)
  }
  return answered
}

export async function collectReferenceProbes(input: {
  model: string
  contrastModels: readonly string[]
  excludedDomains?: readonly string[]
  targetCount: number
  query: ReferenceQuery
  candidateCountPerRound?: number
  maxNoProgressRounds?: number
  log?: (message: string) => void
  initial?: CollectedReferenceProbes
  preferredContrastModels?: readonly string[]
  shuffle?: <T>(values: readonly T[]) => T[]
  excludedProbeIds?: ReadonlySet<string>
  /** Question-writing fallback for answers that ran out of tokens; absent means none. */
  candidateWriting?: CandidateWritingPolicy
  /** Called when no batch of a round gave a list: true once another source writes the questions from the next round on. */
  writeElsewhere?: () => Promise<boolean>
}): Promise<CollectedReferenceProbes> {
  assertPositiveInteger(input.targetCount, 'targetCount')
  const candidateCountPerRound = input.candidateCountPerRound ?? Math.max(CANDIDATE_COUNT, input.targetCount * 3)
  const maxNoProgressRounds = input.maxNoProgressRounds ?? DEFAULT_MAX_NO_PROGRESS_ROUNDS
  assertPositiveInteger(candidateCountPerRound, 'candidateCountPerRound')
  assertPositiveInteger(maxNoProgressRounds, 'maxNoProgressRounds')

  const state = input.initial ?? {
    probes: [],
    candidateCount: 0,
    distinguishingProbeIdsByModel: new Map(input.contrastModels.map((model) => [model, [] as string[]])),
    answeredContrastModelsByProbeId: new Map<string, string[]>(),
    generatedProbeIds: new Set<string>(),
    reserveProbes: [],
    generationRound: 0,
  }
  const promote = (probe: KbfProbe): void => {
    state.probes.push(probe)
    const distinguishingModels = (probe.contrast as { distinguishingModels?: string[] } | undefined)
      ?.distinguishingModels ?? []
    for (const model of distinguishingModels) state.distinguishingProbeIdsByModel.get(model)?.push(probe.id)
  }
  const priority = (probe: KbfProbe): number => {
    const models = (probe.contrast as { distinguishingModels?: string[] } | undefined)?.distinguishingModels ?? []
    return input.preferredContrastModels?.filter((model) => models.includes(model)).length ?? 0
  }
  state.reserveProbes.sort((left, right) => priority(right) - priority(left))
  while (state.probes.length < input.targetCount && state.reserveProbes.length > 0) promote(state.reserveProbes.shift()!)
  let noProgressRounds = 0

  while (state.probes.length < input.targetCount) {
    state.generationRound += 1
    input.log?.(`generation round ${state.generationRound}: collecting ${state.probes.length}/${input.targetCount} probes`)
    const writingTally: CandidateWritingTally = { batches: 0, empty: 0 }
    const generated = await generateCandidates(
      input.model,
      candidateCountPerRound,
      state.generationRound,
      input.query,
      input.excludedDomains,
      input.log,
      input.candidateWriting,
      writingTally,
    )
    // Every question-writing batch of the round gave no list, after its retries and any writing fallback: the next round
    // asks the same way and would only pay for the same empty answers, so the build stops here, not at the no-progress
    // limit (a model whose thinking fills every token, for example).
    if (writingTally.batches > 0 && writingTally.empty === writingTally.batches) {
      if (await input.writeElsewhere?.()) continue
      throw new Error(
        `question writing gave no list in any of the ${writingTally.batches} batches of generation round ${state.generationRound}; `
        + `stopping the build after this round (collected ${state.probes.length}/${input.targetCount} probes)`,
      )
    }
    const candidates = generated.filter((probe) => {
      if (state.generatedProbeIds.has(probe.id) || input.excludedProbeIds?.has(probe.id)) return false
      state.generatedProbeIds.add(probe.id)
      return true
    })
    state.candidateCount = state.generatedProbeIds.size
    input.log?.(`generation round ${state.generationRound}: testing ${candidates.length} new candidates for stability`)
    const stable = await certifyStableProbes(input.model, candidates, input.query, input.log, input.shuffle)
    const { outcomes: contrastOutcomes, answered: contrastAnswered } = await queryContrastOutcomes(
      stable,
      input.contrastModels,
      input.query,
      input.log,
    )
    state.answeredContrastModelsByProbeId ??= new Map()
    for (const [probeId, models] of contrastAnswered) state.answeredContrastModelsByProbeId.set(probeId, models)
    const accepted = stable.filter((probe) => input.contrastModels.length === 0
      || (contrastOutcomes.get(probe.id)?.length ?? 0) > 0)
    const prepared = accepted.map((probe) => {
      const distinguishingModels = contrastOutcomes.get(probe.id) ?? []
      return {
        ...probe,
        ...(distinguishingModels.length > 0 ? { contrast: { distinguishingModels } } : {}),
      }
    })
    prepared.sort((left, right) => priority(right) - priority(left))
    const selected = prepared.slice(0, input.targetCount - state.probes.length)
    for (const probe of selected) promote(probe)
    state.reserveProbes.push(...prepared.slice(selected.length))
    input.log?.(
      `generation round ${state.generationRound}: ${stable.length} stable, ${accepted.length} distinguish at least one contrast, `
      + `${state.probes.length}/${input.targetCount} selected`,
    )
    if (selected.length === 0) {
      noProgressRounds += 1
      if (noProgressRounds >= maxNoProgressRounds) {
        throw new Error(
          `reference generation made no progress for ${noProgressRounds} rounds; `
          + `collected ${state.probes.length}/${input.targetCount} probes from ${state.generatedProbeIds.size} unique candidates`,
        )
      }
    } else {
      noProgressRounds = 0
    }
  }

  return state
}

/**
 * KBF layout filter (`layout_filter` in the reference code's `generate_probes.py`). Stability passes
 * ask a candidate next to its own generation round's candidates; audits ask it next to other probes
 * and, here, with a rotating prompt variant. A probe that agrees under the first layout but not the
 * second only inflates the self-test error (and so the DIFF limit) without telling models apart.
 * Each pass asks every given probe once at temperature 0, in shuffled single-domain batches of up to
 * ten with a seeded prompt variant, as an audit would; any probe whose answer misses its label (or
 * is missing) in any pass moved. Callers pass a whole pool, so the batches really hold ten.
 */
async function layoutFilterMovedProbeIds(
  model: string,
  probes: readonly KbfProbe[],
  passes: number,
  query: ReferenceQuery,
  log?: (message: string) => void,
): Promise<Set<string>> {
  const moved = new Set<string>()
  for (let pass = 0; pass < passes; pass += 1) {
    const seed = `layout-filter-${pass}`
    const batches = createDomainHomogeneousKbfBatches(probes, KBF_PROBES_PER_REQUEST, deterministicShuffle(seed))
    await allSettledOrThrow(batches.map(async (batch) => {
      const variantId = seededPromptVariantId(seed, batch.probes)
      const answers = await querySelfTestBatch(model, batch.probes, query, log, seed, variantId)
      const matches = computeMatchVector(answers, [...batch.probes])
      for (const [index, probe] of batch.probes.entries()) {
        if (matches[index] !== 1) moved.add(probe.id)
      }
    }))
  }
  return moved
}

function removeCollectedProbes(collected: CollectedReferenceProbes, probeIds: ReadonlySet<string>): void {
  collected.probes = collected.probes.filter((probe) => !probeIds.has(probe.id))
  collected.reserveProbes = collected.reserveProbes.filter((probe) => !probeIds.has(probe.id))
  for (const [model, ids] of collected.distinguishingProbeIdsByModel) {
    collected.distinguishingProbeIdsByModel.set(model, ids.filter((id) => !probeIds.has(id)))
  }
}

function recordedLayoutFilterPasses(reference: KbfReferenceV1): number {
  const passes = reference.generator.params.layoutFilterPasses
  return typeof passes === 'number' && Number.isInteger(passes) && passes > 0 ? passes : 0
}

async function certifyStableProbes(
  model: string,
  candidates: readonly KbfProbe[],
  query: ReferenceQuery,
  log?: (message: string) => void,
  shuffle?: <T>(values: readonly T[]) => T[],
): Promise<KbfProbe[]> {
  if (candidates.length === 0) return []
  const passes = await allSettledOrThrow(KBF_ENROLLMENT_TEMPERATURES.map((temperature, passIndex) => {
    const passShuffle = shuffle ?? deterministicShuffle(`stability-${passIndex}`)
    return queryDomainGroupedProbeAnswers(
      model,
      candidates,
      temperature,
      `stability-${passIndex}`,
      query,
      log,
      passShuffle,
    )
  }))
  return candidates.flatMap((probe, index) => {
    const values = passes.map((pass) => pass[index] ?? null).filter((value): value is number => value !== null)
    if (values.length !== passes.length) return []
    const consensus = stableConsensus(values, probe)
    if (consensus === null) return []
    if (consensus < probe.range[0] || consensus > probe.range[1]) return []
    const tolerance = canonicalKbfTolerance(probe.domain)
    return [{
      ...probe,
      consensus,
      tolerance,
      enrollmentEvidence: {
        temperatures: [...KBF_ENROLLMENT_TEMPERATURES],
        answers: values,
        rule: tolerance.mode === 'absolute'
          ? 'rounded-exact-agreement'
          : 'relative-maximum-deviation-2-percent',
      },
    }]
  })
}

function stableConsensus(values: readonly number[], probe: KbfProbe): number | null {
  const tolerance = CANONICAL_KBF_DOMAINS.some((definition) => definition.key === probe.domain)
    ? canonicalKbfTolerance(probe.domain)
    : probe.tolerance
  if (tolerance.mode === 'absolute') {
    const rounded = values.map(roundHalfAwayFromZero)
    if (!rounded.every((value) => value === rounded[0])) return null
    const consensus = rounded[0]!
    return matchesTolerance(values[0]!, { ...probe, consensus, tolerance }) ? consensus : null
  }
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  if (mean === 0) return null
  const maximumRelativeSpread = Math.max(...values.map((value) => Math.abs(value - mean) / Math.abs(mean)))
  if (maximumRelativeSpread > 0.02) return null
  // The label is the temperature-0 answer itself, as in the KBF reference code (`generate_probes.py`:
  // "never a mean of three answers or a rounded stand-in"). It is the answer the self-test and audits
  // re-ask for, and it keeps small values exact: a mean rounded to four decimals turned 0.00123 into
  // 0.0012 and anything under 0.00005 into 0.
  return values[0]!
}

/** Rounds halves away from zero, as the KBF reference code does (`_round_half_up`): 16.5 to 17, -38.5 to -39. */
function roundHalfAwayFromZero(value: number): number {
  return value >= 0 ? Math.floor(value + 0.5) : Math.ceil(value - 0.5)
}

async function queryDomainGroupedProbeAnswers(
  model: string,
  probes: readonly KbfProbe[],
  temperature: number,
  cacheDomain: string,
  query: ReferenceQuery,
  log?: (message: string) => void,
  shuffle?: <T>(values: readonly T[]) => T[],
  options: { allowIncomplete?: boolean; recoverTerminalEmptyBatches?: boolean } = {},
): Promise<Array<number | null>> {
  const answers = new Array<number | null>(probes.length).fill(null)
  const batches = createDomainHomogeneousKbfBatches(probes, KBF_PROBES_PER_REQUEST, shuffle)
  const queryBatch = async (batch: (typeof batches)[number]): Promise<void> => {
    const domainAnswers = await queryProbeAnswers(model, batch.probes, temperature, cacheDomain, query, {
      recoverTerminalEmptyBatches: options.recoverTerminalEmptyBatches ?? true,
      stabilityDomain: batch.probes[0]?.domain,
      log,
    })
    for (const [groupIndex, originalIndex] of batch.indexes.entries()) {
      answers[originalIndex] = domainAnswers[groupIndex] ?? null
    }
  }
  if (options.allowIncomplete) {
    let answeredBatches = 0
    let consecutiveEmptyBatches = 0
    for (const batch of batches) {
      let lastError: unknown = null
      for (let attempt = 0; attempt <= CONTRAST_EMPTY_BATCH_RETRIES; attempt += 1) {
        try {
          const domainAnswers = await queryProbeAnswers(
            model,
            batch.probes,
            temperature,
            attempt === 0 ? cacheDomain : `${cacheDomain}:empty-retry-${attempt}`,
            query,
            { recoverTerminalEmptyBatches: false, stabilityDomain: batch.probes[0]?.domain, log },
          )
          for (const [groupIndex, originalIndex] of batch.indexes.entries()) {
            answers[originalIndex] = domainAnswers[groupIndex] ?? null
          }
          lastError = null
          break
        } catch (error) {
          if (!isRecoverableContrastError(error)) throw error
          lastError = error
          if (!isTerminalEmptyReferenceError(error)) break
        }
      }
      if (lastError === null) {
        answeredBatches += 1
        consecutiveEmptyBatches = 0
        continue
      }
      consecutiveEmptyBatches += 1
      // As in the KBF reference code, a batch that fails for a passing reason loses only its own
      // questions. Several in a row, or a refusal of the first batch, mean the model is unavailable.
      const passing = isUnansweredBatchError(lastError)
      if ((!passing && (!isTerminalEmptyReferenceError(lastError) || answeredBatches === 0))
        || consecutiveEmptyBatches >= CONTRAST_MAX_CONSECUTIVE_EMPTY_BATCHES) {
        log?.(`contrast model ${model} unavailable; skipping remaining probe answers: ${asError(lastError).message}`)
        break
      }
      log?.(passing
        ? `contrast model ${model} failed a ${batch.probes.length}-probe batch: ${asError(lastError).message}; continuing with the next batch`
        : `contrast model ${model} returned no text for a ${batch.probes.length}-probe batch after `
          + `${CONTRAST_EMPTY_BATCH_RETRIES + 1} attempts; continuing with the next batch`)
    }
  } else {
    await allSettledOrThrow(batches.map(queryBatch))
  }
  return answers
}

async function queryContrastOutcomes(
  probes: readonly KbfProbe[],
  contrastModels: readonly string[],
  query: ReferenceQuery,
  log?: (message: string) => void,
): Promise<{ outcomes: Map<string, string[]>; answered: Map<string, string[]> }> {
  const outcomes = new Map(probes.map((probe) => [probe.id, [] as string[]]))
  const answered = new Map(probes.map((probe) => [probe.id, [] as string[]]))
  const answersByModel = await allSettledOrThrow(contrastModels.map(async (contrastModel) => {
    log?.(`checking contrast model ${contrastModel}`)
    return queryDomainGroupedProbeAnswers(
      contrastModel,
      probes,
      0,
      `contrast-${contrastModel}`,
      query,
      log,
      identityShuffle,
      { allowIncomplete: true, recoverTerminalEmptyBatches: false },
    )
  }))
  for (const [modelIndex, contrastModel] of contrastModels.entries()) {
    const answers = answersByModel[modelIndex]!
    for (const [index, probe] of probes.entries()) {
      const answer = answers[index] ?? null
      if (answer !== null) answered.get(probe.id)!.push(contrastModel)
      if (answer !== null && !matchesTolerance(answer, probe)) outcomes.get(probe.id)!.push(contrastModel)
    }
  }
  return { outcomes, answered }
}

/** The question-writing batches of one generation round, and how many gave no list. */
interface CandidateWritingTally {
  batches: number
  empty: number
}

async function generateCandidates(
  model: string,
  count: number,
  round: number,
  query: ReferenceQuery,
  excludedDomains: readonly string[] = [],
  log?: (message: string) => void,
  writing?: CandidateWritingPolicy,
  tally: CandidateWritingTally = { batches: 0, empty: 0 },
): Promise<KbfProbe[]> {
  const excluded = new Set(excludedDomains)
  const activeDomains = CANONICAL_KBF_DOMAINS.filter((definition) => !excluded.has(definition.key))
  if (activeDomains.length === 0) throw new Error('reference generation requires at least one enabled canonical KBF domain')
  const baseCount = Math.floor(count / activeDomains.length)
  const remainder = count % activeDomains.length
  const generatedByDomain = await allSettledOrThrow(activeDomains.map(async (definition, domainIndex) => {
    const countPerDomain = baseCount + (domainIndex < remainder ? 1 : 0)
    if (countPerDomain === 0) return []
    const probes: KbfProbe[] = []
    const seen = new Set<string>()
    for (let offset = 0; offset < countPerDomain; offset += CANDIDATE_BATCH_SIZE) {
      const batchSize = Math.min(CANDIDATE_BATCH_SIZE, countPerDomain - offset)
      const theme = definition.themes[(round + domainIndex - 1) % definition.themes.length]!
      const batch = offset / CANDIDATE_BATCH_SIZE + 1
      const prompt = canonicalCandidatePrompt(definition, batchSize, round, batch, theme)
      const body = {
        model,
        temperature: 0.7,
        max_tokens: writing?.maxTokens ?? CANDIDATE_WRITING_MAX_TOKENS,
        messages: [
          { role: 'system', content: 'Create stable numeric factual-recall probes. Output only the requested list.' },
          { role: 'user', content: prompt },
        ],
      }
      let content: string
      tally.batches += 1
      try {
        content = await writeCandidateBatch(model, body, batchSize, definition, query, writing, log)
      } catch (error) {
        tally.empty += 1
        // A candidate batch only proposes questions; nothing is measured from it. A batch that
        // stays empty, or keeps timing out or failing upstream after its retries, is skipped and
        // the next generation round makes up the shortfall (bounded by the no-progress limit).
        if (error instanceof EmptyReferenceResponseError) {
          log?.(`skipping empty candidate batch for ${definition.key}: ${error.message}`)
          continue
        }
        if (!isPaidUnproven(error) && (!isRetryableReferenceError(error) || isUnaskedReferenceError(error))) throw error
        log?.(`skipping failed candidate batch for ${definition.key} after retries: ${asError(error).message}`)
        continue
      }
      const facts = parseCanonicalFacts(content, definition.range)
      if (facts.length === 0) tally.empty += 1
      for (const fact of facts) {
        const probe = createCanonicalKbfProbe({
          domainKey: definition.key,
          name: fact.name,
          consensus: fact.value,
          generationRound: round,
          generationTheme: theme,
        })
        if (!seen.has(probe.id)) {
          seen.add(probe.id)
          probes.push(probe)
        }
      }
    }
    return probes
  }))
  const probes: KbfProbe[] = []
  for (let index = 0; probes.length < count; index += 1) {
    let added = false
    for (const domainProbes of generatedByDomain) {
      const probe = domainProbes[index]
      if (!probe) continue
      probes.push(probe)
      added = true
      if (probes.length >= count) break
    }
    if (!added) break
  }
  return probes
}

/**
 * One question-writing request. With a writing policy, an answer that ran out of tokens without a
 * list is asked again with a little thinking allowed (see `candidate-writing.ts`). Without one,
 * this is exactly the single request it always was.
 */
async function writeCandidateBatch(
  model: string,
  body: Record<string, unknown> & { max_tokens: number },
  requestedCount: number,
  definition: (typeof CANONICAL_KBF_DOMAINS)[number],
  query: ReferenceQuery,
  writing: CandidateWritingPolicy | undefined,
  log?: (message: string) => void,
): Promise<string> {
  if (!writing) return query(model, body)
  const askWithFallback = async (strategy: ThinkingDiscoveryStrategy): Promise<string | null> => {
    try {
      const content = await query(model, body, { thinkingStrategy: strategy })
      writing.observeFallbackAnswer(parseCanonicalFacts(content, definition.range).length * 2 >= requestedCount)
      return content
    } catch (error) {
      if (error instanceof ReferenceEndpointError && error.status >= 400 && error.status < 500 && error.status !== 429) {
        writing.refuseFallback(`HTTP ${error.status}`)
        return null
      }
      if (error instanceof EmptyReferenceResponseError) {
        writing.observeFallbackAnswer(false)
        return null
      }
      throw error
    }
  }
  const batch = await writing.beginBatch()
  try {
    if (batch.strategy) {
      const content = await askWithFallback(batch.strategy)
      if (content !== null) return content
    }
    let outputTokens = 0
    let maxTokens = body.max_tokens
    let content: string | null
    let emptyError: EmptyReferenceResponseError | null = null
    try {
      content = await query(model, body, { onUsage: (usage) => {
        outputTokens = usage.outputTokens
        maxTokens = Math.max(maxTokens, usage.maxTokens ?? 0)
      } })
    } catch (error) {
      // Thinking that filled every token can also come back as no text at all.
      if (!(error instanceof EmptyReferenceResponseError) || normalized(error.finishReason ?? '') !== 'length') throw error
      emptyError = error
      content = null
      outputTokens = error.outputTokens
    }
    const factCount = content === null ? 0 : parseCanonicalFacts(content, definition.range).length
    const retry = writing.observeRecordedAnswer(isRamblingCandidateAnswer({
      factCount, requestedCount, outputTokens, maxTokens,
    }), batch.trial)
    if (retry) {
      log?.(`candidate batch for ${definition.key} ran out of tokens with ${factCount}/${requestedCount} facts; asking again with '${retry}'`)
      const recovered = await askWithFallback(retry)
      if (recovered !== null) return recovered
    }
    if (content === null) throw emptyError!
    return content
  } finally {
    if (batch.trial) writing.endTrialBatch()
  }
}

function canonicalCandidatePrompt(
  definition: (typeof CANONICAL_KBF_DOMAINS)[number],
  count: number,
  round: number,
  batch: number,
  theme: string,
): string {
  return [
    `Generate exactly ${count} facts in canonical KBF domain ${definition.key} for generation round ${round}, batch ${batch}.`,
    `List ${definition.generationSubject}.`,
    `Focus on: ${theme}.`,
    difficultyInstruction(round),
    'Use only facts with one stable, defensible, finite numeric answer.',
    'Put units and scale in the fact name so the answer is only the number.',
    'Format every line exactly as: fact_name | numeric_value',
    'Output only the list. Do not choose a range or tolerance.',
  ].join('\n')
}

function difficultyInstruction(round: number): string {
  if (round <= 1) return 'Choose specialist-level facts and avoid textbook examples.'
  if (round === 2) return 'Choose very obscure facts unlikely to appear in general references.'
  return 'Choose frontier-obscure facts from specialist reference material.'
}

function parseCanonicalFacts(text: string, range: readonly [number, number]): Array<{ name: string; value: number }> {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as Array<{ name?: unknown; consensus?: unknown; value?: unknown }>
      return parsed.flatMap((entry) => {
        const value = typeof entry.consensus === 'number' ? entry.consensus : entry.value
        return typeof entry.name === 'string'
          && entry.name.trim().length > 0
          && entry.name.length <= 240
          && typeof value === 'number'
          && Number.isFinite(value)
          && value >= range[0]
          && value <= range[1]
          ? [{ name: entry.name.trim(), value }]
          : []
      })
    } catch {
      return []
    }
  }
  const facts: Array<{ name: string; value: number }> = []
  for (const rawLine of text.replace(/<think>[\s\S]*?<\/think>/gi, '').split('\n')) {
    const line = rawLine.trim().replace(/^\d+[.)]\s*/, '').replace(/^[-*]\s*/, '')
    const separator = line.lastIndexOf('|')
    if (separator <= 0) continue
    const name = line.slice(0, separator).trim().replaceAll('**', '')
    const numeric = line.slice(separator + 1).trim().replace(/[,_\s]/g, '').replace(/[−–]/g, '-')
    if (!name || name.length > 240 || !/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(numeric)) continue
    const value = Number(numeric)
    if (!Number.isFinite(value) || value < range[0] || value > range[1]) continue
    facts.push({ name, value })
  }
  return facts
}

/** A build ran out of requests, for this run or in total; never a finding about a route or model. */
export class ReferenceRequestBudgetError extends Error {
  override name = 'ReferenceRequestBudgetError'
}

/** While a request's seller was checked, its model went on to another source: nothing was sent, and nothing taken from the budget. */
class RouteLeftError extends Error {
  override name = 'RouteLeftError'
}

/** New requests one build call may make; `used` counts them across the call's queries. */
interface RunRequestBudget {
  limit: number
  used: number
}

function createReferenceQuery(input: {
  timeoutMs: number
  fetchFn: typeof fetch
  checkpoint: ReferenceBuildCheckpoint
  limiter: ReferenceRequestLimiter
  /** The build's total, including the checkpoint's earlier runs. */
  maxRequests: number
  /** New requests this call may make, shared by the build's queries; null: only the total applies. */
  runBudget?: RunRequestBudget | null
  retryCount: number
  retryBaseDelayMs: number
  pricingForModel: (model: string, purpose: ReferenceBuildCostPurposeV1['purpose']) => VerifierModelPricingConfig
  /** Rejects when no source may be asked any more. */
  routeForModel: (model: string, purpose: ReferenceBuildCostPurposeV1['purpose']) => ReferenceRequestRoute
  /** Told of a request that failed for good on an attested route; true once `routeForModel` gives another source to ask. */
  leaveAttestedRoute?: (model: string, purpose: ReferenceBuildCostPurposeV1['purpose'], error: unknown) => Promise<boolean>
  /** Ends once it is known which source goes on for a model whose attested route just failed; null when that is known. */
  takeoverUnderway?: (model: string, purpose: ReferenceBuildCostPurposeV1['purpose']) => Promise<void> | null
  /** The attested route of a model whose questions count alike whichever source wrote them: a paid list is found again on both. */
  attestedRouteForModel?: (model: string) => ReferenceRequestRoute | null
  /** The output limit for writing questions when `referenceEndpoint` answers instead of an attested seller. */
  unattestedWritingMaxTokens?: () => number
  log?: (message: string) => void
}): ReferenceQuery {
  assertNonNegativeInteger(input.maxRequests, 'maxRequests')
  assertNonNegativeInteger(input.retryCount, 'referenceBatchRetryCount')
  assertPositiveInteger(input.retryBaseDelayMs, 'referenceRetryBaseDelayMs')
  // Every physical request counts toward this call's new requests and the build's total.
  const reserve = async (): Promise<void> => {
    if (input.runBudget) {
      if (input.runBudget.used >= input.runBudget.limit) {
        throw new ReferenceRequestBudgetError(
          `reference build request budget exhausted for this run (${input.runBudget.limit} new requests); `
          + 'the next run continues from the checkpoint',
        )
      }
      input.runBudget.used += 1
    }
    await input.checkpoint.reserveRequest(input.maxRequests)
  }
  const providersByModel = new Map<string, string[]>()
  const recordProvider = (model: string, provider: string | null | undefined): void => {
    if (!provider) return
    const key = normalized(model)
    const seen = providersByModel.get(key) ?? []
    if (seen.includes(provider)) return
    if (seen.length > 0) {
      input.log?.(
        `warning: reference provider for ${model} changed mid-build from ${seen.at(-1)} to ${provider}`,
      )
    }
    seen.push(provider)
    providersByModel.set(key, seen)
  }
  const cachedCost = (
    model: string,
    purpose: ReferenceBuildCostPurposeV1['purpose'],
    inputTokens: number,
    outputTokens: number,
    charged?: ChargedReply,
  ): ReferenceCachedCostV1 => {
    const pricing = charged ?? input.pricingForModel(model, purpose)
    return {
      model,
      purpose,
      inputTokens,
      outputTokens,
      inputUsdPerMillion: pricing.inputUsdPerMillion,
      outputUsdPerMillion: pricing.outputUsdPerMillion,
      costUsdMicros: charged?.costUsdMicros ?? String(Math.ceil(inputTokens * pricing.inputUsdPerMillion + outputTokens * pricing.outputUsdPerMillion)),
    }
  }
  /** Counts what an answer cost that is refused or has no text, and whose question may be asked again. */
  const chargeUnused = async (model: string, purpose: ReferenceBuildCostPurposeV1['purpose'], error: unknown): Promise<void> => {
    const usage = error instanceof EmptyReferenceResponseError ? error : error instanceof UnprovenAnswerError ? error.usage : undefined
    if (!usage || !isRetryableReferenceError(error)) return
    const { inputTokens, outputTokens, charged } = usage
    await input.checkpoint.addUncounted(cachedCost(model, purpose, inputTokens, outputTokens, charged))
  }
  /** Keeps what a request was paid for, so that it is never bought again: the raw exchange, then its answer, or why it has none. */
  const keepAnswer = async (
    { cacheKey, model, purpose, unattested, found }: {
      cacheKey: string; model: string; purpose: ReferenceBuildCostPurposeV1['purpose']; unattested: { unattested?: true }
      found?: Pick<ReferenceCachedSuccessV1, 'question' | 'hasNumbers'>
    },
    answer: ReferenceCompletion | EmptyReferenceResponseError | UnprovenAnswerError,
  ): Promise<void> => {
    const { inputTokens = 0, outputTokens = 0, charged } = answer instanceof UnprovenAnswerError ? answer.usage ?? {} : answer
    const paid = { ...cachedCost(model, purpose, inputTokens, outputTokens, charged), ...unattested }
    if (answer instanceof UnprovenAnswerError) {
      const unproven: ReferenceCachedUnprovenV1 = { outcome: 'unproven', ...paid, detail: answer.message }
      await input.checkpoint.set(cacheKey, unproven)
      return
    }
    // Kept only when the reply reported a count: a replay of one that did not has an unknown count, not 0.
    const reasoning = purpose === 'thinking-discovery' && answer.reasoningTokens !== null ? { reasoningTokens: answer.reasoningTokens } : {}
    const kept: ReferenceCachedResponseV1 = answer instanceof EmptyReferenceResponseError ? {
      outcome: 'terminal-empty', ...paid, ...reasoning,
      finishReason: answer.finishReason, nativeFinishReason: answer.nativeFinishReason, detail: answer.detail,
    } : {
      outcome: 'success', ...paid, ...reasoning,
      content: answer.content, finishReason: answer.finishReason ?? null, ...(answer.provider ? { provider: answer.provider } : {}),
      ...found,
    }
    if (answer.exchange) {
      await input.checkpoint.appendExchange({ cacheKey, model, purpose, ...answer.exchange, receivedAt: new Date().toISOString() })
    }
    await input.checkpoint.set(cacheKey, kept)
  }
  // Without its source and its purpose: a paid answer that is lost stays lost, whoever is asked again, and for whatever.
  const lostQuestionKey = (model: string, { __antseedReferenceCacheDomain: _purpose, ...body }: Record<string, unknown>): string =>
    canonicalHashBytes32({ model, body, unproven: true })
  const ask = async (model: string, body: Record<string, unknown>, options?: ReferenceQueryOptions): Promise<string> => {
    const { __antseedReferenceCacheDomain, ...requestBody } = body
    const purpose = referenceRequestPurpose(__antseedReferenceCacheDomain)
    const baseRoute = input.routeForModel(model, purpose)
    const withStrategy = (on: ReferenceRequestRoute): ReferenceRequestRoute =>
      options?.thinkingStrategy ? routeWithThinkingStrategy(on, options.thinkingStrategy) : on
    const attestedRoute = input.attestedRouteForModel?.(model)
    const unattested = attestedRoute && !baseRoute.tee ? { unattested: true as const } : {}
    const asked = withStrategy(baseRoute)
    const writingLimit = attestedRoute && !baseRoute.tee && purpose === 'candidate-generation' && input.unattestedWritingMaxTokens
      ? Math.max(input.unattestedWritingMaxTokens(), asked.minMaxTokens ?? 0) : undefined
    const route = writingLimit === undefined ? asked : { ...asked, minMaxTokens: writingLimit }
    const asks = { model, cacheDomain: __antseedReferenceCacheDomain ?? null, body: requestBody }
    // Who wrote a question decides nothing, so a list is found again from both sources. An answer is only its own source's.
    const isShared = attestedRoute && (baseRoute.tee || purpose === 'candidate-generation')
    const cacheKey = canonicalHashBytes32({ ...asks, route: answerSource(isShared ? withStrategy(attestedRoute) : route) })
    const unprovenKey = lostQuestionKey(model, body)
    // A contrast model's answers have no attested route in common: what its seller answered before is found by the question.
    const question = attestedRoute ? undefined : canonicalHashBytes32(asks)
    const cached = input.checkpoint.get(cacheKey)
      ?? (question && !route.tee ? input.checkpoint.answerTo(question) : undefined)
      ?? input.checkpoint.get(unprovenKey)
    /** Asks for the list again with room to think, when the audited model's attested seller spent the whole limit before writing any of it. */
    const askWithRoom = (empty: EmptyReferenceResponseError): Promise<string> | null => {
      if (!attestedRoute || purpose !== 'candidate-generation' || Number(requestBody.max_tokens) >= CANDIDATE_WRITING_THINKING_MAX_TOKENS
        || ![empty.finishReason, empty.nativeFinishReason].some(isKbfTokenLimitFinishReason)) return null
      return ask(model, { ...body, max_tokens: CANDIDATE_WRITING_THINKING_MAX_TOKENS }, {
        ...options, onUsage: (usage) => options?.onUsage?.({ ...usage, maxTokens: CANDIDATE_WRITING_THINKING_MAX_TOKENS }),
      })
    }
    if (cached?.outcome === 'unproven') throw new UnprovenAnswerError(cached.detail)
    if (cached !== undefined) {
      recordProvider(model, cached.provider)
      if (cached.outcome === 'terminal-empty') {
        const empty = new EmptyReferenceResponseError(
          cached.finishReason,
          cached.nativeFinishReason,
          cached.detail,
          cached.inputTokens,
          cached.outputTokens,
        )
        const again = cached.unattested ? null : askWithRoom(empty)
        if (again) return again
        throw empty
      }
      options?.onUsage?.({ outputTokens: cached.outputTokens, finishReason: cached.finishReason, maxTokens: writingLimit })
      return cached.content
    }
    /** The attested route failed for another question while this one waited, so it is not asked there any more. */
    const hasLeftRoute = (): boolean => Boolean(route.tee) && (Boolean(input.takeoverUnderway?.(model, purpose)) || !input.routeForModel(model, purpose).tee)
    const assertOnRoute = (): void => {
      if (hasLeftRoute()) throw new RouteLeftError()
    }
    /** Asks the source in use now. `error`: why the attested route gave no answer, when it was asked. */
    const askInstead = (error?: unknown): Promise<string> => ask(model, body, options).catch((next: unknown) => {
      // Neither source could be asked: that says nothing about the question, so it is not lost.
      throw isUnaskedReferenceError(error) && isUnreachable(next) ? error : next
    })
    let attempt = 0
    let failure: unknown
    for (;;) {
      attempt += 1
      // An attested seller is found and checked first: a request that was never sent takes nothing from the budget.
      if (!route.tee) await reserve()
      let requestStartedAt = Date.now()
      try {
        const response = await input.limiter.run(model, async () => {
          if (hasLeftRoute()) return null
          requestStartedAt = Date.now()
          return postChatCompletion(
            route,
            requestBody,
            purpose === 'candidate-generation'
              ? Math.max(input.timeoutMs, CANDIDATE_GENERATION_TIMEOUT_MS)
              : input.timeoutMs,
            input.fetchFn,
            undefined,
            route.tee ? { reserve, assertOnRoute } : undefined,
          ).catch((error: unknown) => {
            if (error instanceof RouteLeftError) return null
            return paidAnswerOf(error)
          })
        })
        if (!response) {
          // Without a slot: the takeover may need one.
          await input.takeoverUnderway?.(model, purpose)
          return askInstead(failure)
        }
        const hasNumbers = attestedRoute && route.tee && options?.questionCount !== undefined
          && parseKbfAnswers(stripKbfThinkBlocks(response.content), options.questionCount).some((answer) => answer !== null)
        await keepAnswer({
          cacheKey, model, purpose, unattested, found: { ...(route.tee && question ? { question } : {}), ...(hasNumbers ? { hasNumbers } : {}) },
        }, response)
        // `referenceEndpoint` answers all questions since this one was sent: two sources may not label one bank.
        if (isShared && purpose !== 'candidate-generation' && hasLeftRoute()) {
          await input.takeoverUnderway?.(model, purpose)
          return askInstead()
        }
        recordProvider(model, response.provider)
        input.limiter.recordSuccess(model)
        options?.onUsage?.({ outputTokens: response.outputTokens, finishReason: response.finishReason, maxTokens: writingLimit })
        return response.content
      } catch (error) {
        if (error instanceof AttestedReferencePendingError) throw error
        if (isTerminalEmptyReferenceError(error)) await keepAnswer({ cacheKey, model, purpose, unattested }, error)
        if (isPaidUnproven(error)) await keepAnswer({ cacheKey: unprovenKey, model, purpose, unattested }, error)
        const again = route.tee && isTerminalEmptyReferenceError(error) ? askWithRoom(error) : null
        if (again) {
          input.log?.(`question writing for ${model} spent ${requestBody.max_tokens} tokens without writing; asking again with up to ${CANDIDATE_WRITING_THINKING_MAX_TOKENS}`)
          return again
        }
        await chargeUnused(model, purpose, error)
        const retryable = isRetryableReferenceError(error)
        const elapsedSeconds = ((Date.now() - requestStartedAt) / 1000).toFixed(1)
        if (!retryable || attempt >= input.retryCount + 1) {
          input.log?.(`reference request failed for ${model} (${purpose}) after ${elapsedSeconds}s, attempt ${attempt}/${input.retryCount + 1}: ${asError(error).message}`)
          const failed = !(error instanceof ReferenceRequestBudgetError || error instanceof EmptyReferenceResponseError)
          // A seller that charged for an error was dropped: the next questions go to another one while there is one.
          const search = error instanceof BilledFailureError ? teeSearchOf(route) : null
          const left = route.tee && failed && !(search && await hasOtherTeeSeller(search, input.fetchFn)) && await input.leaveAttestedRoute?.(model, purpose, error)
          // A paid question goes to no other source, only the ones after it do.
          if (!left || isPaidUnproven(error)) throw error
          return askInstead(error)
        }
        failure = error
        const delayMs = retryDelayMs(error, input.retryBaseDelayMs, attempt)
        input.log?.(`reference request retry ${attempt}/${input.retryCount + 1} for ${model} (${purpose}, took ${elapsedSeconds}s) in ${delayMs}ms: ${asError(error).message}`)
        await sleep(delayMs)
      }
    }
  }
  /** The last request of each question an attested seller is still asked, or whose attestation is still looked up. */
  const undecided = new Map<string, Promise<string>>()
  const query = async (model: string, body: Record<string, unknown>, options?: ReferenceQueryOptions): Promise<string> => {
    const key = lostQuestionKey(model, body)
    const before = undecided.get(key)
    if (!before && !input.routeForModel(model, referenceRequestPurpose(body.__antseedReferenceCacheDomain)).tee) return ask(model, body, options)
    // The same question again waits, without a slot, until the answer before it counts or is lost: a lost one is not asked again.
    const answer = (before ?? Promise.resolve()).then(() => {}, () => {}).then(() => ask(model, body, options))
    undecided.set(key, answer)
    try {
      return await answer
    } finally {
      if (undecided.get(key) === answer) undecided.delete(key)
    }
  }
  const probeThinking: ReferenceQuery['probeThinking'] = async (model, route, maxTokens) => {
    const body = {
      ...buildKbfChatRequestBody(model, THINKING_DISCOVERY_PROBES, { maxTokens }),
      temperature: 0,
    }
    const cacheKey = canonicalHashBytes32({ model, cacheDomain: 'thinking-discovery', body, route: answerSource(route) })
    // A lost check is not made again on its source, however that is reached. Another source has a setting of its own.
    const unprovenKey = canonicalHashBytes32({
      model, cacheDomain: 'thinking-discovery', body: applyReferenceRouteToBody(route, body), upstream: route.tee?.upstream ?? null, unproven: true,
    })
    const unattested = !route.tee && input.attestedRouteForModel?.(model) ? { unattested: true as const } : {}
    const cached = input.checkpoint.get(cacheKey) ?? input.checkpoint.get(unprovenKey)
    if (cached?.outcome === 'unproven') return { ok: false, status: null, failure: cached.detail }
    if (cached !== undefined) {
      const replayed = replayedThinkingDiscovery(cached)
      if (replayed) return replayed
      await input.checkpoint.delete(cacheKey)
    }
    // As in the reference code: 429 waits, 5xx and network errors retry up to three
    // times, and any other 4xx means this strategy is refused.
    let failure: { status: number | null; failure: string } = { status: null, failure: 'not attempted' }
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (!route.tee) await reserve()
      try {
        const response = await input.limiter.run(model, () => (
          postChatCompletion(route, body, input.timeoutMs, input.fetchFn, undefined, route.tee ? { reserve } : undefined).catch(paidAnswerOf)
        ))
        await keepAnswer({ cacheKey, model, purpose: 'thinking-discovery', unattested }, response)
        return {
          ok: true,
          content: response.content,
          reasoningTokens: response.reasoningTokens ?? null,
          truncated: isKbfTokenLimitFinishReason(response.finishReason),
        }
      } catch (error) {
        if (error instanceof EmptyReferenceResponseError) {
          await keepAnswer({ cacheKey, model, purpose: 'thinking-discovery', unattested }, error)
          return { ok: true, content: null, reasoningTokens: error.reasoningTokens ?? null }
        }
        if (error instanceof ReferenceRequestBudgetError) throw error
        if (isPaidUnproven(error)) await keepAnswer({ cacheKey: unprovenKey, model, purpose: 'thinking-discovery', unattested }, error)
        await chargeUnused(model, 'thinking-discovery', error)
        if (error instanceof ReferenceEndpointError) {
          failure = { status: error.status, failure: error.detail }
          if (error.status !== 429 && error.status < 500) return { ok: false, ...failure }
        } else {
          failure = { status: null, failure: asError(error).message }
          if (error instanceof TeeReferenceError && !error.retryable) return { ok: false, ...failure }
        }
        if (attempt < 3) {
          await sleep(isThrottleError(error) ? retryDelayMs(error, 5_000 * attempt, 1) : Math.min(30_000, input.retryBaseDelayMs * 3 * attempt))
        }
      }
    }
    return { ok: false, ...failure }
  }
  return Object.assign(query, {
    // Also what earlier runs paid for and this one had no reason to ask again.
    paidRequests: () => [...input.checkpoint.answers, ...input.checkpoint.uncounted],
    probeThinking,
    servedProviders: (model: string) => [...(providersByModel.get(normalized(model)) ?? [])],
  })
}

export class ReferenceBuildCheckpoint {
  private saveChain = Promise.resolve()

  private exchangeChain = Promise.resolve()

  /** The answers of contrast models' attested sellers, by `question`. */
  private readonly byQuestion = new Map<string, ReferenceCachedSuccessV1>()

  private constructor(
    private readonly path: string,
    private readonly value: ReferenceBuildCheckpointV1,
  ) {
    for (const response of this.answers) this.index(response)
  }

  private index(response: ReferenceCachedResponseV1): void {
    if ('question' in response && response.question && !this.byQuestion.has(response.question)) this.byQuestion.set(response.question, response)
  }

  /**
   * Raw exchanges live in a JSONL sidecar so the checkpoint itself stays small. It records
   * every answered request (failed HTTP calls are not recorded), including ones later retried.
   */
  get exchangesPath(): string {
    return this.path.replace(/\.json$/, '') + '.exchanges.jsonl'
  }

  /** Where the unfinished build at `path` started, once it has paid answers that count; undefined for another epoch or a build that recorded none. */
  static async startOf(path: string, epoch: string | null): Promise<ReferenceBuildStart | undefined> {
    const saved = await readJsonIfExists<Partial<ReferenceBuildCheckpointV1>>(path)
    const answered = Object.values(saved?.responses ?? {}).some(({ outcome }) => outcome !== 'unproven')
    return saved?.start?.epoch === epoch && answered ? saved.start : undefined
  }

  /** The requests the build `buildHash` has used by the checkpoint at `path`, whichever source it asked. */
  static async requestsUsedBy(path: string, buildHash: string): Promise<number> {
    const saved = await readJsonIfExists<Partial<ReferenceBuildCheckpointV1>>(path)
    return saved?.buildHash === buildHash ? nonNegativeInteger(saved.requestsUsed) ?? 0 : 0
  }

  /** The contrast models of the build `buildHash` that went on at `referenceEndpoint`, by the checkpoint at `path`. */
  static async contrastFallbacksOf(path: string, buildHash: string): Promise<Record<string, ReferenceContrastFallbackV1>> {
    const saved = await readJsonIfExists<Partial<ReferenceBuildCheckpointV1>>(path)
    return saved?.buildHash === buildHash ? validContrastFallbacks(saved.contrastFallbacks) : {}
  }

  /**
   * The checkpoint at `path`, or a new one when that is of another build or asks other sources (`compatibilityHash`).
   * A new one for the same build (`buildHash`) keeps its request count, its lost questions and what was paid: another
   * source or timeout is no new allowance. The other answers are only of the source that gave them (`answerSource`).
   */
  static async open(path: string, compatibilityHash: string, start?: ReferenceBuildStart, buildHash?: string): Promise<ReferenceBuildCheckpoint> {
    let kept: Pick<ReferenceBuildCheckpointV1, 'requestsUsed' | 'responses' | 'uncounted'> = { requestsUsed: 0, responses: {} }
    const saved = await readJsonIfExists<Partial<ReferenceBuildCheckpointV1>>(path)
    if (saved?.version === 1
      && saved.kind === 'antseed-reference-build-checkpoint'
      && saved.compatibilityHash === compatibilityHash
      && Number.isInteger(saved.requestsUsed)
      && saved.requestsUsed! >= 0
      && saved.responses
      && typeof saved.responses === 'object'
      && Object.values(saved.responses).every(isReferenceCachedResponse)
      && (saved.uncounted === undefined || (Array.isArray(saved.uncounted) && saved.uncounted.every(isReferenceCachedCost)))) {
      return new ReferenceBuildCheckpoint(path, { ...saved as ReferenceBuildCheckpointV1, ...(buildHash ? { buildHash } : {}) })
    }
    if (saved && buildHash !== undefined && saved.buildHash === buildHash) kept = ReferenceBuildCheckpoint.withoutAnswers(saved)
    const checkpoint = new ReferenceBuildCheckpoint(path, {
      version: 1,
      kind: 'antseed-reference-build-checkpoint',
      compatibilityHash,
      ...(buildHash ? { buildHash } : {}),
      ...(start ? { start } : {}),
      ...kept,
    })
    await removeIfExists(checkpoint.exchangesPath)
    await checkpoint.save()
    return checkpoint
  }

  /** What stays of a build whose answers no longer count: its request count, its lost questions and what was paid. */
  private static withoutAnswers(saved: Partial<ReferenceBuildCheckpointV1>): Pick<ReferenceBuildCheckpointV1, 'requestsUsed' | 'responses' | 'uncounted'> {
    const answers = Object.entries(saved.responses ?? {}).filter(([, response]) => isReferenceCachedResponse(response))
    const uncounted = [
      ...(Array.isArray(saved.uncounted) ? saved.uncounted.filter(isReferenceCachedCost) : []),
      ...answers.flatMap(([, response]) => response.outcome === 'unproven' ? [] : [costOnly(response)]),
    ]
    return {
      requestsUsed: nonNegativeInteger(saved.requestsUsed) ?? 0,
      responses: Object.fromEntries(answers.filter(([, response]) => response.outcome === 'unproven')),
      ...(uncounted.length > 0 ? { uncounted } : {}),
    }
  }

  /** The build failed on the answers it has: the next run asks anew, within the same limit, and buys no lost question again. */
  async dropAnswers(): Promise<void> {
    Object.assign(this.value, ReferenceBuildCheckpoint.withoutAnswers(this.value))
    this.byQuestion.clear()
    await this.save()
    await this.exchangeChain
    await removeIfExists(this.exchangesPath)
  }

  get(key: string): ReferenceCachedResponseV1 | undefined {
    return this.value.responses[key]
  }

  /** What a contrast model's attested seller answered to `question`, on whichever route. */
  answerTo(question: string): ReferenceCachedResponseV1 | undefined {
    return this.byQuestion.get(question)
  }

  async reserveRequest(maxRequests: number): Promise<void> {
    await this.enqueue(async () => {
      if (this.value.requestsUsed >= maxRequests) {
        throw new ReferenceRequestBudgetError(
          `reference build request budget exhausted (${maxRequests}): the build's total, including earlier runs; `
          + 'raise verifier.referenceMaxRequestsPerBuild to continue it',
        )
      }
      this.value.requestsUsed += 1
      await writeJsonAtomic(this.path, this.value)
    })
  }

  async set(key: string, response: ReferenceCachedResponseV1): Promise<void> {
    this.replaceResponse(key, response)
    await this.save()
  }

  async delete(key: string): Promise<void> {
    if (!(key in this.value.responses)) return
    this.replaceResponse(key)
    await this.save()
  }

  /** Puts `response` in the place of the answer of `key`, or removes that one without it: it was still paid for. */
  private replaceResponse(key: string, response?: ReferenceCachedResponseV1): void {
    const paid = this.value.responses[key]
    if (paid) this.charge(costOnly(paid))
    if (paid && 'question' in paid && paid.question && this.byQuestion.get(paid.question) === paid) this.byQuestion.delete(paid.question)
    if (response) {
      this.value.responses[key] = response
      this.index(response)
    } else delete this.value.responses[key]
  }

  private charge(cost: ReferenceCachedCostV1): void {
    this.value.uncounted ??= []
    this.value.uncounted.push(cost)
  }

  get requestsUsed(): number {
    return this.value.requestsUsed
  }

  get uncounted(): readonly ReferenceCachedCostV1[] {
    return this.value.uncounted ?? []
  }

  async addUncounted(cost: ReferenceCachedCostV1): Promise<void> {
    this.charge(cost)
    await this.save()
  }

  /** Replies of the audited model that `referenceEndpoint` gave instead of an attested seller: answers, lists of questions and checks of its setting. */
  get unattestedReplies(): number {
    return this.answers.filter((response) => response.unattested).length
  }

  /** Where the `unattestedReplies` came from. */
  async unattestedUrls(): Promise<string[]> {
    return (await this.readExchanges()).filter(({ cacheKey }) => this.value.responses[cacheKey]?.unattested).map(({ url }) => url)
  }

  /** Whether `referenceEndpoint` answered a question of the bank instead of an attested seller. */
  get hasUnattestedAnswers(): boolean {
    return this.answers.some(({ purpose, unattested }) => unattested && (purpose === 'target-model' || purpose === 'self-test'))
  }

  /** Whether an attested seller gave a number for a question of the bank. */
  get hasAttestedNumbers(): boolean {
    return this.answers.some((response) => 'hasNumbers' in response && response.hasNumbers)
  }

  async keepContrastFallbacks(fallbacks: Record<string, ReferenceContrastFallbackV1>): Promise<void> {
    if (Object.keys(fallbacks).length === 0) return
    this.value.contrastFallbacks = fallbacks
    await this.save()
  }

  /**
   * `referenceEndpoint` answers on `route` from now on. What it answered with another provider or other settings counts no more,
   * but stays paid; its checks of a setting stay, because each is of the route it was made on.
   */
  async useFallback(route: ReferenceRequestRoute): Promise<void> {
    const fallback = fallbackRouteHash(route)
    if (this.value.fallback === fallback) return
    const dropped = new Set(Object.entries(this.value.responses)
      .filter(([, { unattested, purpose }]) => unattested && purpose !== 'thinking-discovery').map(([key]) => key))
    if (dropped.size > 0) {
      const exchanges = (await this.readExchanges()).filter(({ cacheKey }) => !dropped.has(cacheKey))
      await writeTextAtomic(this.exchangesPath, exchanges.map((exchange) => `${JSON.stringify(exchange)}\n`).join(''))
    }
    for (const key of dropped) this.replaceResponse(key)
    this.value.fallback = fallback
    await this.save()
  }

  /** Whether an attested seller was paid to write questions, whatever came of it. */
  get hasAttestedWriting(): boolean {
    return this.answers.some(({ purpose, unattested }) => purpose === 'candidate-generation' && !unattested)
  }

  get answers(): ReferenceCachedResponseV1[] {
    return Object.values(this.value.responses)
  }

  async appendExchange(exchange: ReferenceExchangeV1): Promise<void> {
    const run = this.exchangeChain.then(async () => {
      await mkdir(dirname(this.exchangesPath), { recursive: true })
      await appendFile(this.exchangesPath, `${JSON.stringify(exchange)}\n`, 'utf8')
    })
    this.exchangeChain = run.catch(() => {})
    await run
  }

  /** Every exchange this build recorded, in the order received. */
  async readExchanges(): Promise<ReferenceExchangeV1[]> {
    await this.exchangeChain
    const exchanges: ReferenceExchangeV1[] = []
    let raw: string
    try {
      raw = await readFile(this.exchangesPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return exchanges
      throw error
    }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        const exchange = JSON.parse(line) as ReferenceExchangeV1
        if (typeof exchange.cacheKey === 'string') exchanges.push(exchange)
      } catch {
        // A crash can leave a torn last line; that response is simply not published.
      }
    }
    return exchanges
  }

  async remove(): Promise<void> {
    await removeIfExists(this.path)
    await this.exchangeChain
    await removeIfExists(this.exchangesPath)
  }

  private async save(): Promise<void> {
    await this.enqueue(() => writeJsonAtomic(this.path, this.value))
  }

  /**
   * Serialize writes. Each task runs after the previous one settles, so a
   * failed write is reported to its own caller without poisoning the chain.
   */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.saveChain.then(task)
    this.saveChain = run.catch(() => {})
    return run
  }
}

class AdaptiveRequestLimiter implements ReferenceRequestLimiter {
  private active = 0
  private limit: number
  private successesSinceThrottle = 0
  private readonly activeByModel = new Map<string, number>()
  private readonly maximumByModelOverride = new Map<string, number>()
  private readonly minimumIntervalMsByModel = new Map<string, number>()
  private readonly nextAllowedAtByModel = new Map<string, number>()
  private readonly waiters: Array<{ model: string; resolve: () => void }> = []
  private static readonly cancelled = 'the request was cancelled while it waited for a slot'
  private wakeTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly maximum: number,
    private readonly maximumPerModel: number,
    private readonly newAccountMinimumRequestIntervalMs: number,
    private readonly newAccountRateLimitCooldownMs: number,
  ) {
    assertPositiveInteger(maximum, 'referenceMaxConcurrentRequests')
    assertPositiveInteger(maximumPerModel, 'referenceMaxConcurrentRequestsPerModel')
    assertPositiveInteger(newAccountMinimumRequestIntervalMs, 'newAccountMinimumRequestIntervalMs')
    assertPositiveInteger(newAccountRateLimitCooldownMs, 'newAccountRateLimitCooldownMs')
    this.limit = maximum
  }

  async run<T>(model: string, execute: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(model, signal)
    try {
      return await execute()
    } catch (error) {
      throw this.recordThrottle(error, model)
    } finally {
      this.active -= 1
      this.activeByModel.set(model, (this.activeByModel.get(model) ?? 1) - 1)
      this.drain()
    }
  }

  private recordThrottle(error: unknown, model: string): unknown {
    if (!isThrottleError(error)) return error
    this.limit = Math.max(1, Math.floor(this.limit / 2))
    this.successesSinceThrottle = 0
    if (isNewAccountRateLimit(error)) {
      const cooldownMs = Math.max(error.retryAfterMs ?? 0, this.newAccountRateLimitCooldownMs)
      this.maximumByModelOverride.set(model, 1)
      this.minimumIntervalMsByModel.set(model, this.newAccountMinimumRequestIntervalMs)
      this.nextAllowedAtByModel.set(
        model,
        Math.max(this.nextAllowedAtByModel.get(model) ?? 0, Date.now() + cooldownMs),
      )
      return new ReferenceEndpointError(error.status, cooldownMs, error.detail)
    }
    return error
  }

  recordSuccess(_model: string): void {
    this.successesSinceThrottle += 1
    if (this.limit < this.maximum && this.successesSinceThrottle >= this.limit * 10) {
      this.limit += 1
      this.successesSinceThrottle = 0
      this.drain()
    }
  }

  private async acquire(model: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error(AdaptiveRequestLimiter.cancelled)
    if (this.canRun(model)) {
      this.reserve(model)
      return
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        // A cancelled job leaves the queue: it takes no paced slot later, and an empty queue keeps no timer.
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        if (this.waiters.length === 0 && this.wakeTimer !== null) {
          clearTimeout(this.wakeTimer)
          this.wakeTimer = null
        }
        reject(new Error(AdaptiveRequestLimiter.cancelled))
      }
      const waiter = {
        model,
        resolve: () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        },
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
      this.scheduleDrain()
    })
  }

  private drain(): void {
    while (this.active < this.limit) {
      const index = this.waiters.findIndex(({ model }) => this.canRun(model))
      if (index < 0) {
        this.scheduleDrain()
        return
      }
      const waiter = this.waiters.splice(index, 1)[0]!
      this.reserve(waiter.model)
      waiter.resolve()
    }
    this.scheduleDrain()
  }

  private canRun(model: string): boolean {
    const maximumPerModel = this.maximumByModelOverride.get(model) ?? this.maximumPerModel
    return this.active < this.limit
      && (this.activeByModel.get(model) ?? 0) < maximumPerModel
      && Date.now() >= (this.nextAllowedAtByModel.get(model) ?? 0)
  }

  private reserve(model: string): void {
    this.active += 1
    this.activeByModel.set(model, (this.activeByModel.get(model) ?? 0) + 1)
    const minimumIntervalMs = this.minimumIntervalMsByModel.get(model)
    if (minimumIntervalMs !== undefined) this.nextAllowedAtByModel.set(model, Date.now() + minimumIntervalMs)
  }

  private scheduleDrain(): void {
    if (this.wakeTimer !== null || this.waiters.length === 0) return
    const now = Date.now()
    const delayMs = Math.min(...this.waiters.map(({ model }) => Math.max(
      0,
      (this.nextAllowedAtByModel.get(model) ?? now) - now,
    )))
    if (delayMs <= 0) return
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null
      this.drain()
    }, delayMs)
  }
}

async function queryProbeAnswers(
  model: string,
  probes: readonly KbfProbe[],
  temperature: number,
  cacheDomain: string,
  query: ReferenceQuery,
  options: {
    recoverTerminalEmptyBatches?: boolean
    stabilityDomain?: string
    log?: (message: string) => void
    variantId?: string
  } = {},
): Promise<Array<number | null>> {
  const answers: Array<number | null> = []
  for (let offset = 0; offset < probes.length; offset += KBF_PROBES_PER_REQUEST) {
    const batch = probes.slice(offset, offset + KBF_PROBES_PER_REQUEST)
    const body = {
      ...buildKbfChatRequestBody(model, batch, { maxTokens: MAX_TOKENS, variantId: options.variantId }),
      // No top_p, matching audits and the KBF reference code.
      temperature,
      __antseedReferenceCacheDomain: cacheDomain,
    }
    try {
      const content = await query(model, body, { questionCount: batch.length })
      // As audits and the KBF reference code do before parsing: `<think>…</think>` blocks are not answers.
      answers.push(...parseKbfAnswers(stripKbfThinkBlocks(content), batch.length))
    } catch (error) {
      if (options.recoverTerminalEmptyBatches
        && (isTerminalEmptyReferenceError(error) || isContentFilterRefusal(error) || isUnansweredBatchError(error))) {
        const domain = options.stabilityDomain ? ` in domain ${options.stabilityDomain}` : ''
        options.log?.(`skipping ${batch.length}-probe stability batch for ${model}${domain}: ${asError(error).message}`)
        answers.push(...new Array<number | null>(batch.length).fill(null))
        continue
      }
      throw error
    }
  }
  return answers
}

/**
 * Self-test the given probes: each run shuffles them into single-domain batches of
 * up to ten and asks every batch with a prompt variant, so the honest-error baseline
 * includes order and wording effects. The caller passes one size step's new probes
 * at a time, so after the first step most batches hold one or two probes, not the
 * batches an audit asks. Shuffles and variant picks are seeded per run so a resumed
 * build reuses its checkpointed responses. Answers are scored like target
 * answers: a missing, refused, or unreadable answer is unscored (null), as in
 * the KBF paper (v3) and its reference code. A batch with more than half its
 * answers unscored is asked again (up to twice) and the best attempt is kept.
 */
async function querySelfTestOutcomes(
  model: string,
  probes: readonly KbfProbe[],
  runs: number,
  query: ReferenceQuery,
  log?: (message: string) => void,
): Promise<ReferenceProbeSelfTestV1[]> {
  const answersByRun = await allSettledOrThrow(Array.from({ length: runs }, async (_unused, run) => {
    const seed = `self-test-${run}`
    const answers = new Array<number | null>(probes.length).fill(null)
    const batches = createDomainHomogeneousKbfBatches(probes, KBF_PROBES_PER_REQUEST, deterministicShuffle(seed))
    for (const batch of batches) {
      const variantId = seededPromptVariantId(seed, batch.probes)
      const batchAnswers = await querySelfTestBatchWithRetries(model, batch.probes, query, log, seed, variantId)
      for (const [batchIndex, originalIndex] of batch.indexes.entries()) {
        answers[originalIndex] = batchAnswers[batchIndex] ?? null
      }
    }
    return answers
  }))
  return probes.map((probe, index) => {
    const answers = answersByRun.map((runAnswers) => runAnswers[index] ?? null)
    return { probeId: probe.id, answers, matches: computeMatchVector(answers, answers.map(() => probe)) }
  })
}

function seededPromptVariantId(seed: string, probes: readonly KbfProbe[]): string {
  const hash = canonicalHashBytes32({ seed, probeIds: probes.map((probe) => probe.id) })
  return KBF_PROMPT_VARIANT_IDS[Number.parseInt(hash.slice(2, 10), 16) % KBF_PROMPT_VARIANT_IDS.length]!
}

function identityShuffle<T>(values: readonly T[]): T[] {
  return [...values]
}

function deterministicShuffle(seed: string): <T>(values: readonly T[]) => T[] {
  return <T>(values: readonly T[]): T[] => {
    const shuffled = [...values]
    let state = Number.parseInt(canonicalHashBytes32({ seed, length: values.length }).slice(2, 10), 16) >>> 0
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
      const swapIndex = state % (index + 1)
      ;[shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex]!, shuffled[index]!]
    }
    return shuffled
  }
}

async function querySelfTestBatchWithRetries(
  model: string,
  probes: readonly KbfProbe[],
  query: ReferenceQuery,
  log: ((message: string) => void) | undefined,
  seed: string,
  variantId: string,
): Promise<Array<number | null>> {
  let best: Array<number | null> | null = null
  let bestScored = -1
  for (let attempt = 0; attempt <= KBF_LOW_COVERAGE_RETRIES; attempt += 1) {
    // The first attempt keeps the original cache domain, so checkpointed builds resume unchanged.
    const cacheDomain = attempt === 0 ? seed : `${seed}-low-coverage-retry-${attempt}`
    const answers = await querySelfTestBatch(model, probes, query, log, cacheDomain, variantId)
    const matches = computeMatchVector(answers, [...probes])
    const scored = matches.filter((match) => match !== null).length
    if (scored > bestScored) {
      best = answers
      bestScored = scored
    }
    if (!isLowCoverageKbfBatch(matches)) break
    if (attempt < KBF_LOW_COVERAGE_RETRIES) {
      log?.(`self-test batch for ${model} had ${probes.length - scored}/${probes.length} unscoreable answers; asking again`)
    }
  }
  return best!
}

async function querySelfTestBatch(
  model: string,
  probes: readonly KbfProbe[],
  query: ReferenceQuery,
  log: ((message: string) => void) | undefined,
  cacheDomain: string,
  variantId: string,
): Promise<Array<number | null>> {
  try {
    return await queryProbeAnswers(model, probes, 0, cacheDomain, query, { variantId })
  } catch (error) {
    if (isUnansweredBatchError(error)) {
      log?.(`skipping ${probes.length}-probe self-test batch: ${asError(error).message}`)
      return probes.map(() => null)
    }
    // A content filter refusal is split like an empty refusal, so only the filtered questions go unscored.
    if (!isTerminalEmptyReferenceError(error) && !isContentFilterRefusal(error)) throw error
    if (probes.length === 1) {
      log?.(`skipping refused self-test probe ${probes[0]!.id}: ${asError(error).message}`)
      return [null]
    }
    const splitAt = Math.ceil(probes.length / 2)
    log?.(`splitting refused ${probes.length}-probe self-test batch into ${splitAt} and ${probes.length - splitAt}`)
    const left = await querySelfTestBatch(model, probes.slice(0, splitAt), query, log, cacheDomain, variantId)
    const right = await querySelfTestBatch(model, probes.slice(splitAt), query, log, cacheDomain, variantId)
    return [...left, ...right]
  }
}

interface ReferenceRawExchange {
  url: string
  protocol: ReferenceUpstreamProtocol
  requestBody: string
  /** The body as the route made it, before a protocol's own rewrite (Anthropic Messages): what was asked. */
  routedBody?: string
  status: number
  responseBody: string
  attestation?: string
}

interface ReferenceCompletion {
  content: string
  inputTokens: number
  outputTokens: number
  /** Hidden reasoning tokens the endpoint reported; null when it reports none. */
  reasoningTokens: number | null
  provider: string | null
  /** `length` when the reply stopped at the token limit (Anthropic `max_tokens` is mapped to it). */
  finishReason?: string | null
  /** What an attested seller charged: its configured price is only a limit. */
  charged?: ChargedReply
  exchange: ReferenceRawExchange
}

async function postChatCompletion(
  route: ReferenceRequestRoute,
  body: Record<string, unknown>,
  timeoutMs: number,
  fetchFn: typeof fetch,
  /** Stops the request early, besides its own timeout. */
  signal?: AbortSignal,
  /**
   * For an attested seller, once it is found and checked: `reserve` takes the request from the budget, once, and
   * `assertOnRoute` rejects each time the question would be sent when another source answers by then.
   */
  beforeSend?: { reserve: () => Promise<void>; assertOnRoute?: () => void },
): Promise<ReferenceCompletion> {
  const anthropic = route.protocol === 'anthropic-messages'
  const baseUrl = route.baseUrl.replace(/\/+$/, '')
  const url = anthropic ? `${baseUrl}/messages` : `${baseUrl}/chat/completions`
  const routedBody = applyReferenceRouteToBody(route, body)
  const requestBody = JSON.stringify(anthropic ? toAnthropicMessagesBody(routedBody) : routedBody)
  const search = teeSearchOf(route)
  let tee: TeeReferenceRoute | null = null
  let approved: Awaited<ReturnType<typeof attestReference>> | null = null
  let peerId = route.peerId
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  const limit = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
  // The attestation checks count toward the request's time, and end with it. Before the question is sent, that is no
  // timeout of an answer: the seller was asked nothing.
  const inTime = <T>(check: Promise<T>, late: () => Error): Promise<T> => check.catch((error: unknown) => {
    throw controller.signal.aborted ? late() : error
  })
  const unasked = (): Error => new TeeReferenceError(`choosing and checking the reference seller timed out after ${timeoutMs}ms`, { retryable: true })
  let reply: ReceivedReply | null = null
  try {
    if (search) {
      tee = await inTime(findTeeSeller(search, fetchFn, limit), unasked)
      peerId = tee.peerId
      approved = await inTime(attestReference(tee, fetchFn, limit), unasked)
    }
    beforeSend?.assertOnRoute?.()
    await beforeSend?.reserve()
    const request = (): RequestInit => ({
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(route.apiKey
          ? anthropic
            ? { 'x-api-key': route.apiKey, 'anthropic-version': ANTHROPIC_VERSION }
            : { authorization: `Bearer ${route.apiKey}` }
          : anthropic ? { 'anthropic-version': ANTHROPIC_VERSION } : {}),
        ...(peerId ? { 'x-antseed-pin-peer': peerId } : {}),
        ...(search ? {
          [ANTSEED_REQUIRE_TEE_HEADER]: '1',
          // It can raise its price after it was chosen.
          [ANTSEED_MAX_INPUT_PRICE_HEADER]: String(search.maxPrice.inputUsdPerMillion),
          [ANTSEED_MAX_OUTPUT_PRICE_HEADER]: String(search.maxPrice.outputUsdPerMillion),
        } : {}),
        ...(approved ? {
          [ANTSEED_EXPECTED_SERVICE_PROTOCOL_HEADER]: approved.upstream.protocol,
          [ANTSEED_EXPECTED_TEE_ATTESTATION_HEADER]: approved.nonce,
        } : {}),
      },
      body: requestBody,
      signal: limit,
    })
    const send = async (): Promise<Response> => {
      try {
        return await fetchFn(url, request())
      } catch (error) {
        if (controller.signal.aborted) throw new ReferenceTimeoutError(timeoutMs)
        if (route.type !== 'antseed') throw error
        throw new Error(
          `Antseed reference route unavailable for peer ${peerId} service ${route.model}: ${asError(error).message}`,
          { cause: error },
        )
      }
    }
    let response = await send()
    if (tee && await isOtherRound(response)) {
      // The seller was asked nothing: it was attested again meanwhile, and that attestation is judged first.
      recheckReference(tee)
      approved = await inTime(attestReference(tee, fetchFn, limit), unasked)
      beforeSend?.assertOnRoute?.()
      response = await send()
    }
    reply = { body: '', headers: response.headers }
    let responseBody: string
    try {
      responseBody = await response.text()
      reply.body = responseBody
    } catch (error) {
      // OpenRouter sends 200 and keep-alive padding at once, so a slow answer times out here.
      if (controller.signal.aborted) throw new ReferenceTimeoutError(timeoutMs)
      throw error
    }
    const nonce = response.headers.get(ANTSEED_TEE_ATTESTATION_HEADER)
    const cover = { nonce, protocol: response.headers.get(ANTSEED_SERVICE_PROTOCOL_HEADER) }
    let attestation: string | undefined
    if (tee && response.ok) {
      attestation = await assertPaidAnswer(tee, cover, fetchFn, limit)
    } else if (tee && nonce) {
      attestation = await inTime(assertAttestedAnswer(tee, cover, fetchFn, limit), () => new ReferenceTimeoutError(timeoutMs))
    }
    if (!response.ok) {
      const head = responseBody.slice(0, 200)
      const detail = !head.includes('"model_not_found"') && responseBody.includes('"model_not_found"') ? `${head} … "model_not_found"` : head
      const failure = new ReferenceEndpointError(
        response.status,
        parseRetryAfterMs(response.headers.get('retry-after')),
        route.type === 'antseed'
          ? `Antseed peer ${peerId} service ${route.model}: ${detail}`
          : detail,
        // A payment that the buyer could not complete yet (5xx) is no failure of the seller either; a refused price (409) is.
        tee !== null && (response.headers.get(ANTSEED_FAULT_ATTRIBUTION_HEADER)?.toLowerCase() === 'buyer'
          || (response.headers.has(ANTSEED_BUYER_REPLY_HEADER) && response.status >= 500)),
      )
      // The buyer proxy says whose fault a request that it tried to send was.
      const isTried = nonce !== null || response.headers.has(ANTSEED_FAULT_ATTRIBUTION_HEADER)
      if (!tee || isTried || !isSellerFailure(failure) || failure.status === 429) throw failure
      // It refused the seller before it sent the question: the seller does not qualify now.
      recheckReference(tee)
      throw new TeeReferenceError(failure.message, { retryable: isRetryableReferenceError(failure) })
    }
    const exchange: ReferenceRawExchange = {
      url,
      protocol: anthropic ? 'anthropic-messages' : 'openai-chat-completions',
      requestBody,
      routedBody: JSON.stringify(routedBody),
      status: response.status,
      responseBody,
      ...(attestation ? { attestation } : {}),
    }
    let parsed: ReturnType<typeof parseCompletion>
    try {
      parsed = parseCompletion(anthropic, responseBody)
      reply.completion = parsed
    } catch (error) {
      // A 200 whose body is not JSON, such as OpenRouter's whitespace keep-alive padding left
      // alone when the upstream drops, is a broken gateway response: retry it like a 502.
      throw new ReferenceEndpointError(
        502,
        null,
        `HTTP ${response.status} body (${responseBody.length} bytes) was not valid JSON: ${asError(error).message}`,
      )
    }
    if (parsed.upstreamError) {
      // OpenRouter sends 200 and padding first, so an upstream failure such as xAI's "at capacity"
      // arrives as an `error` object in a 200 body. It's a failed request, not an empty answer.
      throw new ReferenceEndpointError(parsed.upstreamError.status, null, parsed.upstreamError.message)
    }
    assertPinnedProvider(route, parsed.provider)
    // A reply of an attested seller that reports no usage was still billed, also when it has no text.
    const inputTokens = parsed.inputTokens ?? (tee ? billedTokens(response.headers, INPUT_TOKENS_HEADER) : 0)
    const outputTokens = parsed.outputTokens ?? (tee ? billedTokens(response.headers, OUTPUT_TOKENS_HEADER) : 0)
    if (parsed.content === null) {
      throw new EmptyReferenceResponseError(
        parsed.finishReason,
        parsed.nativeFinishReason,
        parsed.emptyDetail,
        inputTokens,
        outputTokens,
        exchange,
        parsed.reasoningTokens,
        tee ? chargedPrice(response.headers) : undefined,
      )
    }
    const completion: ReferenceCompletion = {
      content: parsed.content,
      inputTokens,
      outputTokens,
      reasoningTokens: parsed.reasoningTokens,
      provider: parsed.provider,
      finishReason: parsed.finishReason,
      ...(tee ? { charged: chargedPrice(response.headers) } : {}),
      exchange,
    }
    if (parsed.inputTokens === null || parsed.outputTokens === null) {
      throw new ReferenceUsageMissingError(route.model, completion, tee !== null)
    }
    return completion
  } catch (error) {
    // Whatever became of the reply for its client, the buyer proxy says what it was billed.
    const usage = tee && reply ? paidUsage(anthropic, reply) : undefined
    if (error instanceof UnprovenAnswerError) error.usage = usage
    // A caller that stopped says nothing about the seller.
    const failure = search && tee && !signal?.aborted ? afterSellerFailure(search, tee, error) : error
    const isAnswer = error instanceof UnprovenAnswerError || error instanceof EmptyReferenceResponseError || error instanceof ReferenceUsageMissingError
    if (!usage || !reply || isAnswer || !isCharged(usage, reply.headers)) throw failure
    // Also after a refusal of the question, which another seller may answer: this one could charge for every next one too.
    if (search && tee && !signal?.aborted && !isContentFilterRefusal(error)) dropTeeSeller(search, tee)
    const billed = new BilledFailureError(`the seller charged for a reply that is no answer: ${asError(error).message}`)
    billed.usage = usage
    throw billed
  } finally {
    clearTimeout(timeout)
  }
}

/** A reply as far as it has been received; `completion` once its body has been parsed. */
interface ReceivedReply { body: string; headers: Headers; completion?: ReturnType<typeof parseCompletion> }

/** A seller's prices, and what the buyer pays for one reply: cached input can cost less, and a free allowance nothing. */
type ChargedReply = VerifierModelPricingConfig & { costUsdMicros?: string }

/** The prices and the cost the buyer proxy names for its answer. */
function chargedPrice(headers: Headers): ChargedReply | undefined {
  const read = (name: string): number => Number.parseFloat(headers.get(name) ?? '')
  const cost = read(ESTIMATED_COST_HEADER)
  const input = read(INPUT_PRICE_HEADER)
  const output = read(OUTPUT_PRICE_HEADER)
  return Number.isFinite(input) && Number.isFinite(output) ? {
    inputUsdPerMillion: input, outputUsdPerMillion: output,
    ...(cost >= 0 ? { costUsdMicros: String(Math.round(cost * 1_000_000)) } : {}),
  } : undefined
}

/** The tokens the buyer proxy billed an answer by: an estimate when the answer reports none; 0 when no buyer proxy names them. */
function billedTokens(headers: Headers, name: string): number {
  return nonNegativeInteger(Number(headers.get(name))) ?? 0
}

/** Whether the buyer was charged for a reply: by the cost the buyer proxy names, or when it names none, by the tokens. */
function isCharged({ inputTokens, outputTokens }: { inputTokens: number; outputTokens: number }, headers: Headers): boolean {
  const cost = Number.parseFloat(headers.get(ESTIMATED_COST_HEADER) ?? '')
  return Number.isFinite(cost) ? cost > 0 : inputTokens + outputTokens > 0
}

/** What an attested seller's reply used and cost, whether or not it counts. */
function paidUsage(anthropic: boolean, { body, headers, completion }: ReceivedReply): NonNullable<UnprovenAnswerError['usage']> {
  const charged = chargedPrice(headers)
  let usage: { inputTokens: number | null; outputTokens: number | null } = { inputTokens: null, outputTokens: null }
  try {
    usage = completion ?? parseCompletion(anthropic, body)
  } catch {
    // Unreadable: only what it was billed by is known.
  }
  return {
    inputTokens: usage.inputTokens ?? billedTokens(headers, INPUT_TOKENS_HEADER),
    outputTokens: usage.outputTokens ?? billedTokens(headers, OUTPUT_TOKENS_HEADER),
    ...(charged ? { charged } : {}),
  }
}

function parseCompletion(anthropic: boolean, responseBody: string): {
  content: string | null
  inputTokens: number | null
  outputTokens: number | null
  provider: string | null
  reasoningTokens: number | null
  finishReason: string | null
  nativeFinishReason: string | null
  emptyDetail: string
  upstreamError?: { status: number; message: string }
} {
  if (anthropic) {
    const parsed = JSON.parse(responseBody) as {
      content?: Array<{ type?: unknown; text?: unknown }>
      stop_reason?: unknown
      usage?: { input_tokens?: unknown; output_tokens?: unknown }
    }
    const text = (parsed.content ?? [])
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('')
    const stopReason = optionalString(parsed.stop_reason)
    const finishReason = stopReason === 'max_tokens' ? 'length' : stopReason
    const outputTokens = nonNegativeInteger(parsed.usage?.output_tokens)
    return {
      content: text.trim() ? text : null,
      inputTokens: nonNegativeInteger(parsed.usage?.input_tokens),
      outputTokens,
      provider: null,
      reasoningTokens: null,
      finishReason,
      nativeFinishReason: stopReason,
      emptyDetail: JSON.stringify({ finishReason, nativeFinishReason: stopReason, completionTokens: outputTokens }),
    }
  }
  const parsed = JSON.parse(responseBody) as {
    provider?: unknown
    choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown; native_finish_reason?: unknown }>
    error?: { code?: unknown; message?: unknown }
    usage?: {
      prompt_tokens?: unknown
      completion_tokens?: unknown
      completion_tokens_details?: { reasoning_tokens?: unknown }
    }
  }
  const choice = parsed.choices?.[0]
  const finishReason = optionalString(choice?.finish_reason)
  const nativeFinishReason = optionalString(choice?.native_finish_reason)
  const upstreamError = parsed.error && !choice
    ? {
      status: typeof parsed.error.code === 'number' ? parsed.error.code : 502,
      message: optionalString(parsed.error.message) ?? JSON.stringify(parsed.error),
    }
    : undefined
  return {
    ...(upstreamError ? { upstreamError } : {}),
    content: completionText(choice?.message?.content),
    inputTokens: nonNegativeInteger(parsed.usage?.prompt_tokens),
    outputTokens: nonNegativeInteger(parsed.usage?.completion_tokens),
    provider: optionalString(parsed.provider),
    reasoningTokens: nonNegativeInteger(parsed.usage?.completion_tokens_details?.reasoning_tokens),
    finishReason,
    nativeFinishReason,
    emptyDetail: JSON.stringify({
      finishReason,
      nativeFinishReason,
      completionTokens: parsed.usage?.completion_tokens ?? null,
      reasoningTokens: parsed.usage?.completion_tokens_details?.reasoning_tokens ?? null,
    }),
  }
}

/** Converts an OpenAI chat body to the Anthropic Messages API: system prompts move to `system`. */
function toAnthropicMessagesBody(body: Record<string, unknown>): Record<string, unknown> {
  const { messages, max_tokens: maxTokens, ...rest } = body
  const system: string[] = []
  const turns: Array<{ role: string; content: unknown }> = []
  for (const message of (messages ?? []) as Array<{ role: string; content: unknown }>) {
    if (message.role === 'system' && typeof message.content === 'string') system.push(message.content)
    else turns.push({ role: message.role, content: message.content })
  }
  return {
    ...rest,
    ...(system.length > 0 ? { system: system.join('\n\n') } : {}),
    messages: turns,
    max_tokens: maxTokens ?? MAX_TOKENS,
  }
}

/**
 * OpenRouter providers whose reported name is not their tag's provider part, as its `/providers`
 * list pairs them. Kept here rather than read from a listing because a bank that is extended keeps
 * its recorded pin without one.
 */
const PROVIDER_NAMES_BY_TAG: Readonly<Record<string, string>> = {
  'claude-on-aws': 'Claude Platform on AWS',
  'google-vertex': 'Google',
  mancer: 'Mancer 2',
  sakana: 'Sakana AI',
}

/**
 * OpenRouter pins a provider by endpoint tag (`alibaba/prime`, `amazon-bedrock`) and enforces the
 * pin itself (`allow_fallbacks: false`), but reports only the provider name (`Alibaba`, `Amazon
 * Bedrock`). So the served name matches a pin when it equals the tag, the tag's provider part, or
 * the name OpenRouter gives that provider (`google-vertex/global` is served by `Google`).
 */
function providerKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function assertPinnedProvider(route: ReferenceRequestRoute, provider: string | null): void {
  if (!route.providerRouting || provider === null) return
  const served = providerKey(provider)
  const matches = route.providerRouting.order.some((pin) => {
    const tagProvider = pin.trim().toLowerCase().split('/')[0] ?? ''
    return [pin, tagProvider, PROVIDER_NAMES_BY_TAG[tagProvider]]
      .some((name) => name !== undefined && providerKey(name) === served)
  })
  if (!matches) {
    throw new PinnedProviderMismatchError(route.model, provider, route.providerRouting.order)
  }
}

function completionText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() === '' ? null : value
  if (!Array.isArray(value)) return null
  const text = value.flatMap((part) => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return []
    const record = part as Record<string, unknown>
    return typeof record.text === 'string' ? [record.text] : []
  }).join('')
  return text.trim() === '' ? null : text
}

export function resolveReferenceRequestOverrides(
  model: string,
  catalog: VerifierModelCatalog | null,
): Record<string, unknown> {
  const reasoning = catalog?.get(normalized(model))?.reasoning
  if (reasoning?.mandatory !== true) return DISABLED_REASONING_REQUEST_OVERRIDES
  const effort = reasoning.supportedEfforts === null
    ? 'minimal'
    : REASONING_EFFORT_ASCENDING.find((candidate) => reasoning.supportedEfforts!.includes(candidate))
  if (!effort) throw new Error(`mandatory reasoning model ${model} exposes no supported reasoning effort`)
  return { reasoning: { effort, exclude: true } }
}

/**
 * The provider's content filter refused the question text (Alibaba's `data_inspection_failed`). It's
 * about one batch of candidates, and asking again gets the same answer, so that batch is skipped
 * rather than ending the build.
 */
function isContentFilterRefusal(error: unknown): boolean {
  return error instanceof ReferenceEndpointError && error.message.includes('data_inspection_failed')
}

/**
 * A reference request passed its time limit. The model was still thinking, or the upstream stalled.
 * Asked again it often answers, so it's retried; once the retries are spent the batch goes
 * unanswered, as in the KBF reference code (`query_api` returns None), instead of ending the build.
 */
/** An attested seller charged for a reply that is an error: as for a paid answer that is not proven, its question is not asked again. */
class BilledFailureError extends UnprovenAnswerError {
  override name = 'BilledFailureError'
}

/** An answer without token usage: no count of its own (`completion` has the billed one, if any), but it stays readable (`askReferenceReplies`). */
class ReferenceUsageMissingError extends Error {
  /** `isPaid`: an attested seller gave it, and the buyer paid for it by an estimate. */
  constructor(model: string, readonly completion: ReferenceCompletion, readonly isPaid: boolean) {
    super(`reference endpoint omitted token usage for ${model}`)
  }
}

/** For a question of which only the answer's text counts: one an attested seller was paid for counts without token usage too. */
function paidAnswerOf(error: unknown): ReferenceCompletion {
  if (error instanceof ReferenceUsageMissingError && error.isPaid) return error.completion
  throw error
}

export class ReferenceTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`reference request timed out after ${timeoutMs}ms`)
    this.name = 'ReferenceTimeoutError'
  }
}

export class ReferenceEndpointError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number | null,
    readonly detail: string,
    /** Of an attested seller's request: the buyer proxy says that it failed itself, not the seller. */
    readonly buyerFault = false,
  ) {
    super(`reference endpoint ${status}: ${detail}`)
  }
}

class EmptyReferenceResponseError extends Error {
  constructor(
    readonly finishReason: string | null,
    readonly nativeFinishReason: string | null,
    readonly detail = '',
    readonly inputTokens = 0,
    readonly outputTokens = 0,
    readonly exchange?: ReferenceRawExchange,
    readonly reasoningTokens: number | null = null,
    readonly charged?: ChargedReply,
  ) {
    super(`reference endpoint returned no text content${detail ? `: ${detail}` : ''}`)
  }
}

function summarizeReferenceCosts(responses: readonly ReferenceCachedCostV1[]): ReferenceBuildCostV1 {
  const byModel = new Map<string, ReferenceBuildCostModelV1>()
  const byPurpose = new Map<string, ReferenceBuildCostPurposeV1>()
  let totalUsdMicros = 0n
  for (const response of responses) {
    totalUsdMicros += BigInt(response.costUsdMicros)
    const key = normalized(response.model)
    const current = byModel.get(key) ?? {
      model: response.model,
      requestCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      inputUsdPerMillion: response.inputUsdPerMillion,
      outputUsdPerMillion: response.outputUsdPerMillion,
      costUsdMicros: '0',
    }
    current.requestCount += 1
    current.inputTokens += response.inputTokens
    current.outputTokens += response.outputTokens
    current.costUsdMicros = String(BigInt(current.costUsdMicros) + BigInt(response.costUsdMicros))
    byModel.set(key, current)
    const purposeKey = `${response.purpose}:${key}`
    const purpose = byPurpose.get(purposeKey) ?? {
      purpose: response.purpose,
      model: response.model,
      requestCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      inputUsdPerMillion: response.inputUsdPerMillion,
      outputUsdPerMillion: response.outputUsdPerMillion,
      costUsdMicros: '0',
    }
    purpose.requestCount += 1
    purpose.inputTokens += response.inputTokens
    purpose.outputTokens += response.outputTokens
    purpose.costUsdMicros = String(BigInt(purpose.costUsdMicros) + BigInt(response.costUsdMicros))
    byPurpose.set(purposeKey, purpose)
  }
  return {
    totalUsdMicros: totalUsdMicros.toString(),
    requestCount: responses.length,
    models: [...byModel.values()].sort((left, right) => left.model.localeCompare(right.model)),
    purposes: [...byPurpose.values()].sort((left, right) => (
      left.purpose.localeCompare(right.purpose) || left.model.localeCompare(right.model)
    )),
  }
}

function referenceRequestPurpose(value: unknown): ReferenceBuildCostPurposeV1['purpose'] {
  if (typeof value === 'string' && value.startsWith('self-test')) return 'self-test'
  if (typeof value === 'string' && value.startsWith('calibration-')) return 'calibration'
  if (typeof value === 'string' && value.startsWith('contrast-')) return 'contrast-model'
  if (typeof value === 'string' && value.startsWith('stability-')) return 'target-model'
  if (typeof value === 'string' && value.startsWith('layout-filter-')) return 'target-model'
  return 'candidate-generation'
}

function referenceTargetPricing(
  resolved: ResolvedVerifierModelConfig,
  catalog: VerifierModelCatalog | null,
): VerifierModelPricingConfig {
  const pricing = resolved.referenceRoute?.pricing
    ?? resolved.pricing
    ?? catalog?.get(normalized(resolved.upstreamModel))?.pricing
  if (!pricing) throw new Error(`no reference pricing is available for ${resolved.upstreamModel}`)
  return pricing
}

function referencePricingByModel(
  config: VerifierCLIConfig | undefined,
  resolved: ResolvedVerifierModelConfig,
  catalog: VerifierModelCatalog | null,
): Map<string, VerifierModelPricingConfig> {
  const prices = new Map<string, VerifierModelPricingConfig>()
  prices.set(normalized(resolved.upstreamModel), referenceTargetPricing(resolved, catalog))
  for (const contrastModel of resolved.contrastModels) {
    const catalogPricing = catalog?.get(normalized(contrastModel))?.pricing
    const configuredPricing = Object.values(config?.referenceEndpoint?.contrastModelBank ?? {})
      .find((candidate) => normalized(candidate.upstreamModel) === normalized(contrastModel))?.pricing
    const auditedPricing = auditedVerifierModels(config)
      .find(([, candidate]) => normalized(candidate.upstreamModel) === normalized(contrastModel))?.[1].pricing
    const pricing = catalogPricing ?? configuredPricing ?? auditedPricing
    if (!pricing) throw new Error(`no reference pricing is available for ${contrastModel}`)
    prices.set(normalized(contrastModel), pricing)
  }
  return prices
}

function resolveReferenceRequestRoute(input: VerifierBuyerProxyOptions & {
  endpoint: VerifierReferenceEndpointConfig
  model: string
  apiKey: string | undefined
  catalog: VerifierModelCatalog | null
  referenceRoute?: ResolvedVerifierModelConfig['referenceRoute']
  referenceProvider?: ResolvedVerifierModelConfig['referenceProvider']
  upstream?: { name: string; model?: string; config: VerifierUpstreamConfig | undefined }
}): ReferenceRequestRoute {
  if (input.upstream && input.referenceRoute?.type !== 'antseed') {
    const config = input.upstream.config
    if (!config) throw new Error(`verifier.upstreams.${input.upstream.name} is not configured`)
    if (config.type === 'antseed') throw new Error(`antseed upstream ${input.upstream.name} must resolve to a referenceRoute`)
    const apiKey = (config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined) ?? config.apiKey
    if (!apiKey) {
      throw new Error(
        `verifier.upstreams.${input.upstream.name} has no API key`
        + (config.apiKeyEnv ? `; set ${config.apiKeyEnv}` : ''),
      )
    }
    const model = (input.upstream.model ?? input.model).trim()
    return {
      type: 'direct',
      baseUrl: config.baseUrl.replace(/\/+$/, ''),
      model,
      apiKey,
      requestOverrides: config.type === 'openrouter'
        ? resolveReferenceRequestOverrides(input.model, input.catalog)
        : {},
      requestOmissions: config.type === 'anthropic' ? ['top_p'] : [],
      upstream: { name: input.upstream.name, type: config.type },
      ...(config.type === 'anthropic' ? { protocol: 'anthropic-messages' as const } : {}),
      ...(input.referenceProvider && config.type === 'openrouter' ? {
        providerRouting: {
          order: input.referenceProvider.order.map((provider) => provider.trim()),
          allow_fallbacks: false as const,
        },
      } : {}),
    }
  }
  if (input.referenceRoute?.type === 'antseed') {
    const { buyerProxyPort: port, buyerDataDir: dataDir } = input
    if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error('buyer.proxyPort must be configured to use an Antseed reference route')
    }
    let tee: ReferenceRequestRoute['tee']
    if (input.referenceRoute.requireTee) {
      if (!dataDir) throw new Error('an attested Antseed reference route needs the data directory of the buyer proxy')
      tee = { upstreamModel: input.model, dataDir }
    }
    return {
      type: 'antseed',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: input.referenceRoute.service.trim(),
      ...(input.referenceRoute.peerId ? { peerId: normalized(input.referenceRoute.peerId) } : {}),
      ...(tee ? { tee } : {}),
      pricing: input.referenceRoute.pricing,
      requestOverrides: {},
      // An attested seller is asked at the temperatures its answers are recorded with.
      requestOmissions: tee ? [] : ['temperature', 'top_p'],
      ...(input.upstream ? { upstream: { name: input.upstream.name, type: 'antseed' as const } } : {}),
    }
  }
  return {
    type: 'direct',
    baseUrl: input.endpoint.baseUrl.replace(/\/+$/, ''),
    model: input.model,
    apiKey: input.apiKey,
    peerId: input.endpoint.antseedPeerId,
    requestOverrides: resolveReferenceRequestOverrides(input.model, input.catalog),
    requestOmissions: [],
    ...(input.referenceProvider ? {
      providerRouting: {
        order: input.referenceProvider.order.map((provider) => provider.trim()),
        allow_fallbacks: false,
      },
    } : {}),
  }
}

/**
 * An OpenRouter route without the pinned providers OpenRouter no longer lists for its model
 * (`listedProviderOrder`), so a provider that left does not stop a new bank's build. When the listing
 * can't be read, the pin stays as it is.
 */
async function withListedProviders(
  route: ReferenceRequestRoute,
  fetchFn: typeof fetch,
  log: ((message: string) => void) | undefined,
): Promise<ReferenceRequestRoute> {
  const pinned = route.providerRouting?.order
  if (route.type !== 'direct' || !pinned?.length
    || !(route.upstream ? route.upstream.type === 'openrouter' : isOpenRouterUrl(route.baseUrl))) return route
  let order: string[]
  try {
    order = listedProviderOrder(pinned, await loadOpenRouterEndpoints(route.baseUrl, route.model, route.apiKey, fetchFn))
  } catch (error) {
    log?.(`could not read which providers OpenRouter lists for ${route.model} (${asError(error).message}); keeping the pin ${pinned.join(', ')}`)
    return route
  }
  if (order.length === pinned.length && order.every((provider, index) => provider === pinned[index])) return route
  const dropped = pinned.filter((provider) => !order.includes(provider))
  log?.(`OpenRouter no longer lists ${dropped.join(', ')} for ${route.model}; pinning ${order.join(', ')} instead`)
  return { ...route, providerRouting: { ...route.providerRouting!, order } }
}

function applyReferenceRouteToBody(
  route: ReferenceRequestRoute,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const routed: Record<string, unknown> = {
    ...body,
    ...route.requestOverrides,
    ...(route.providerRouting ? { provider: route.providerRouting } : {}),
    model: route.model,
  }
  for (const field of route.requestOmissions) delete routed[field]
  if (route.assistantPrefill && route.protocol !== 'anthropic-messages' && Array.isArray(routed.messages)) {
    routed.messages = [...routed.messages as unknown[], { role: 'assistant', content: route.assistantPrefill }]
  }
  if (route.minMaxTokens && typeof routed.max_tokens === 'number' && routed.max_tokens < route.minMaxTokens) {
    routed.max_tokens = route.minMaxTokens
  }
  return routed
}

export interface ReferenceThinkingDiscoveryEntryV1 {
  model: string
  strategy: ThinkingDiscoveryStrategy
  attempts: ThinkingDiscoveryAttemptV1[]
}

/** Recorded in `generator.params.thinkingDiscovery` of references built with discovery. */
export interface ReferenceThinkingDiscoveryRecordV1 {
  version: 1
  method: 'kbf-reference-code-2026-09-30'
  /** `audit-thinking-table-v1` when the target's setting came from the audit rules' table; absent for discovery. */
  rule?: typeof THINKING_TABLE_RULE
  target?: ReferenceThinkingDiscoveryEntryV1
  contrasts: Record<string, ReferenceThinkingDiscoveryEntryV1>
}

/** Whether the thinking table applies to a reference route: OpenRouter, with a provider pin (`auditThinkingForBank`). */
function tableRoute(route: ReferenceRequestRoute): boolean {
  return route.type === 'direct' && route.providerRouting !== undefined && route.providerRouting !== null
    && (route.upstream ? route.upstream.type === 'openrouter' : isOpenRouterUrl(route.baseUrl))
}

/** The route with exactly one thinking strategy applied, replacing catalog-based reasoning fields. */
function routeWithThinkingStrategy(route: ReferenceRequestRoute, strategy: ThinkingDiscoveryStrategy): ReferenceRequestRoute {
  const request = thinkingStrategyRequest(strategy)
  const {
    assistantPrefill: _prefill,
    minMaxTokens: _minMaxTokens,
    reasoningStrategy: _strategy,
    ...base
  } = route
  return {
    ...base,
    requestOverrides: request.overrides,
    reasoningStrategy: strategy,
    ...(request.assistantPrefill ? { assistantPrefill: request.assistantPrefill } : {}),
    ...(request.maxTokens ? { minMaxTokens: request.maxTokens } : {}),
  }
}

/** Applies the request settings a bank recorded, so a top-up measures probes the same way. */
function withRecordedEndpointRequest(
  route: ReferenceRequestRoute,
  recorded: ReferenceEndpointRequestV1,
  initial: KbfReferenceV1,
): ReferenceRequestRoute {
  if (route.type === 'antseed') return route
  const {
    assistantPrefill: _prefill,
    minMaxTokens: _minMaxTokens,
    reasoningStrategy: _strategy,
    ...base
  } = route
  return {
    ...base,
    requestOverrides: recorded.requestOverrides ?? route.requestOverrides,
    requestOmissions: recorded.requestOmissions ?? route.requestOmissions,
    ...(recorded.reasoningStrategy ? { reasoningStrategy: recorded.reasoningStrategy } : {}),
    ...(recorded.assistantPrefill ? { assistantPrefill: recorded.assistantPrefill } : {}),
    ...(initial.queryProfile.maxTokensPerRequest > MAX_TOKENS ? { minMaxTokens: initial.queryProfile.maxTokensPerRequest } : {}),
  }
}

/** A bank's route as enrolled: its recorded request settings when it has them, else the route as resolved. */
function withRecordedSettings(route: ReferenceRequestRoute, reference: KbfReferenceV1): ReferenceRequestRoute {
  const recorded = recordedReferenceEndpointRequest(reference)
  return recorded ? withRecordedEndpointRequest(route, recorded, reference) : route
}

/**
 * A checkpointed thinking-discovery reply as the discovery saw it first, including whether it
 * stopped at the token limit. Null for a reply cached before its finish reason was kept: it can't
 * say whether it was cut off, so it is asked again instead of being replayed as a clean reply.
 */
export function replayedThinkingDiscovery(
  cached: Exclude<ReferenceCachedResponseV1, ReferenceCachedUnprovenV1>,
): { ok: true; content: string | null; reasoningTokens: number | null; truncated: boolean } | null {
  if (cached.outcome !== 'terminal-empty' && cached.finishReason === undefined) return null
  return {
    ok: true,
    content: cached.outcome === 'terminal-empty' ? null : cached.content,
    reasoningTokens: cached.reasoningTokens ?? null,
    truncated: isKbfTokenLimitFinishReason(cached.finishReason),
  }
}

/**
 * What tells a route's answers from those of another source: for an attested one its upstream and the request settings. Where
 * the buyer proxy runs, and the most a seller may charge, change no answer.
 */
function answerSource(route: ReferenceRequestRoute): ReferenceRequestRoute {
  return route.tee ? { ...route, baseUrl: '', pricing: undefined, tee: { ...route.tee, dataDir: '' } } : route
}

/** What `referenceEndpoint` is asked with on a route, as a hash. */
function fallbackRouteHash({ apiKey: _apiKey, ...route }: ReferenceRequestRoute): string {
  return canonicalHashBytes32(route)
}

function validContrastFallbacks(value: unknown): Record<string, ReferenceContrastFallbackV1> {
  if (!value || typeof value !== 'object') return {}
  return Object.fromEntries(Object.entries(value as Record<string, ReferenceContrastFallbackV1 | null>).flatMap(([key, saved]) => {
    if (typeof saved?.route !== 'string') return []
    const { route, discovery } = saved
    const isKnown = typeof discovery?.model === 'string' && Array.isArray(discovery.attempts) && DISCOVERY_STRATEGIES.includes(discovery.strategy)
    return [[key, { route, discovery: isKnown ? discovery : null }]]
  }))
}

function costOnly({ model, purpose, inputTokens, outputTokens, inputUsdPerMillion, outputUsdPerMillion, costUsdMicros }: ReferenceCachedCostV1): ReferenceCachedCostV1 {
  return { model, purpose, inputTokens, outputTokens, inputUsdPerMillion, outputUsdPerMillion, costUsdMicros }
}

function isReferenceCachedCost(value: unknown): value is ReferenceCachedCostV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const response = value as Record<string, unknown>
  return typeof response.model === 'string'
    && typeof response.purpose === 'string'
    && ['candidate-generation', 'target-model', 'contrast-model', 'self-test', 'thinking-discovery', 'calibration'].includes(response.purpose)
    && nonNegativeInteger(response.inputTokens) !== null
    && nonNegativeInteger(response.outputTokens) !== null
    && typeof response.inputUsdPerMillion === 'number'
    && Number.isFinite(response.inputUsdPerMillion)
    && response.inputUsdPerMillion >= 0
    && typeof response.outputUsdPerMillion === 'number'
    && Number.isFinite(response.outputUsdPerMillion)
    && response.outputUsdPerMillion >= 0
    && typeof response.costUsdMicros === 'string'
    && /^\d+$/.test(response.costUsdMicros)
}

function isReferenceCachedResponse(value: unknown): value is ReferenceCachedResponseV1 {
  if (!isReferenceCachedCost(value)) return false
  const response = value as unknown as Record<string, unknown>
  if (response.reasoningTokens !== undefined && nonNegativeInteger(response.reasoningTokens) === null) return false
  if (response.outcome === 'unproven') return typeof response.detail === 'string'
  if (response.outcome === 'terminal-empty') {
    return (typeof response.finishReason === 'string' || response.finishReason === null)
      && (typeof response.nativeFinishReason === 'string' || response.nativeFinishReason === null)
      && typeof response.detail === 'string'
  }
  return (response.outcome === undefined || response.outcome === 'success')
    && typeof response.content === 'string'
    && (response.finishReason === undefined || response.finishReason === null || typeof response.finishReason === 'string')
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** Whether another seller of the same upstream may answer the question that failed with `error`. A 400 or 422 refuses the question itself. */
function isSellerFailure(error: unknown): boolean {
  if (error instanceof ReferenceEndpointError) return !error.buyerFault && ((error.status !== 400 && error.status !== 422) || error.detail.includes('model_not_found'))
  return !(error instanceof EmptyReferenceResponseError || error instanceof ReferenceUsageMissingError
    || (error instanceof UnprovenAnswerError && !error.refused) || error instanceof ReferenceRequestBudgetError || error instanceof RouteLeftError
    || error instanceof AttestedReferencePendingError)
}

function isRetryableReferenceError(error: unknown): boolean {
  if (error instanceof ReferenceEndpointError) return error.status === 429 || error.status >= 500
  if (error instanceof EmptyReferenceResponseError) return !isTerminalEmptyReferenceError(error)
  if (error instanceof ReferenceTimeoutError) return true
  if (error instanceof TeeReferenceError) return error.retryable
  if (error instanceof Error && error.name === 'AbortError') return true
  const retryableCodes = new Set([
    'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTDOWN', 'EHOSTUNREACH', 'ENETDOWN', 'ENETRESET',
    'ENETUNREACH', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
  ])
  let current: unknown = error
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const code = (current as NodeJS.ErrnoException).code
    if (typeof code === 'string' && retryableCodes.has(code)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

function isTerminalEmptyReferenceError(error: unknown): error is EmptyReferenceResponseError {
  return error instanceof EmptyReferenceResponseError
    && [error.finishReason, error.nativeFinishReason]
      .some((reason) => reason !== null && TERMINAL_EMPTY_FINISH_REASONS.has(normalized(reason)))
}

function isRecoverableContrastError(error: unknown): boolean {
  return error instanceof ReferenceEndpointError
    || error instanceof EmptyReferenceResponseError
    || isUnansweredBatchError(error)
}

/**
 * A failure that outlasted its retries and says nothing about the questions: a timeout, a server
 * error, a dropped connection. The KBF reference code leaves such a batch unanswered (`query_api`
 * returns None) and drops its questions. A rate limit stays an error, so a throttled build stops
 * instead of quietly losing questions.
 */
function isUnansweredBatchError(error: unknown): boolean {
  return isPaidUnproven(error) || (isRetryableReferenceError(error) && !isThrottleError(error) && !isUnaskedReferenceError(error))
}

/** The question was paid for and its answer cannot count: it stays unanswered, because asking again would pay twice. */
function isPaidUnproven(error: unknown): error is UnprovenAnswerError {
  return error instanceof UnprovenAnswerError && !error.retryable
}

/** The request never got to a source: no connection to it, rather than an answer that is late or no use. */
function isUnreachable(error: unknown): boolean {
  return isUnansweredBatchError(error)
    && !(error instanceof ReferenceTimeoutError || error instanceof ReferenceEndpointError
      || error instanceof EmptyReferenceResponseError || error instanceof UnprovenAnswerError)
}

/**
 * No attested seller could be asked: none qualifies now, or the buyer failed itself. That says nothing about a question,
 * so a build stops and goes on later from its checkpoint, as for a rate limit, instead of losing questions.
 */
function isUnaskedReferenceError(error: unknown): boolean {
  return error instanceof TeeReferenceError || (error instanceof ReferenceEndpointError && error.buyerFault)
}

function isThrottleError(error: unknown): error is ReferenceEndpointError {
  return error instanceof ReferenceEndpointError && error.status === 429
}

function isNewAccountRateLimit(error: unknown): boolean {
  return error instanceof ReferenceEndpointError
    && error.status === 429
    && normalized(error.detail).includes('new-account-rpm')
}

/** How long to wait before retry `attempt` (1-based) of a reference request that failed with `error`. */
export function retryDelayMs(error: unknown, baseDelayMs: number, attempt: number): number {
  if (error instanceof ReferenceEndpointError && error.retryAfterMs !== null) return error.retryAfterMs
  if (isNewAccountRateLimit(error)) return NEW_ACCOUNT_MINIMUM_REQUEST_INTERVAL_MS
  const doubling = 2 ** Math.max(0, attempt - 1)
  if (isThrottleError(error)) return Math.min(REFERENCE_THROTTLE_MAX_DELAY_MS, REFERENCE_THROTTLE_BASE_DELAY_MS * doubling)
  return Math.min(30_000, baseDelayMs * doubling)
}

function parseRetryAfterMs(value: string | null): number | null {
  if (!value) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null
}

async function allSettledOrThrow<T>(promises: readonly Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(promises)
  const rejection = results.find((result) => result.status === 'rejected')
  if (rejection?.status === 'rejected') throw rejection.reason
  return results.map((result) => (result as PromiseFulfilledResult<T>).value)
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`)
}

function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`)
}

function referencePath(referencesDir: string, model: string): string {
  return join(referencesDir, `${safeServiceSlug(model)}.json`)
}

function referenceExchangesPath(referencesDir: string, model: string): string {
  return join(referencesDir, `${safeServiceSlug(model)}.exchanges.json`)
}

function referenceReasoningStrategy(route: ReferenceRequestRoute): ReferenceEndpointRequestV1['reasoningStrategy'] {
  if (route.reasoningStrategy) return route.reasoningStrategy
  if (route.type === 'antseed') return BARE_REASONING_STRATEGY
  if ('reasoning' in route.requestOverrides) return MINIMUM_SUPPORTED_REASONING_STRATEGY
  if ('reasoning_effort' in route.requestOverrides) return DISABLED_REASONING_STRATEGY
  return BARE_REASONING_STRATEGY
}

/** Builds from different upstreams get different source ids, so their probes never share a bank. */
function referenceSourceId(endpoint: VerifierReferenceEndpointConfig, route: ReferenceRequestRoute): string {
  if (route.tee) {
    if (!route.tee.upstream) throw new Error('An attested reference route names no upstream')
    const { endpoint: attestedEndpoint, model } = route.tee.upstream
    // Not the seller: whoever is attested to ask this upstream for this model gives the same reference.
    return `${endpoint.sourceId}:antseed-tee:${attestedEndpoint}:${model}`
  }
  if (route.type === 'antseed') return `${endpoint.sourceId}:antseed:${route.peerId}:${route.model}`
  if (route.upstream) return `upstream:${route.upstream.name}:${route.upstream.type}:${route.model}`
  return endpoint.sourceId
}

/** `upstream` with the number of replies in `checkpoint` that `referenceEndpoint` gave instead of an attested seller, if any, and its address when all came from there. */
async function withUnattestedReplies(upstream: ReferenceUpstreamProvenanceV1, endpoint: VerifierReferenceEndpointConfig, checkpoint: ReferenceBuildCheckpoint): Promise<ReferenceUpstreamProvenanceV1> {
  const answers = checkpoint.unattestedReplies
  if (answers === 0) return upstream
  const isOneAddress = (await checkpoint.unattestedUrls()).every((url) => url.startsWith(`${endpoint.baseUrl.replace(/\/+$/, '')}/`))
  return { ...upstream, unattested: { ...(isOneAddress ? { sourceId: endpoint.sourceId, baseUrl: endpoint.baseUrl } : {}), answers } }
}

function referenceUpstreamProvenance(
  endpoint: VerifierReferenceEndpointConfig,
  route: ReferenceRequestRoute,
): ReferenceUpstreamProvenanceV1 {
  const type: ReferenceUpstreamType = route.type === 'antseed'
    ? 'antseed'
    : route.upstream?.type ?? (/openrouter\.ai/i.test(endpoint.baseUrl) ? 'openrouter' : 'openai')
  return {
    name: route.upstream?.name ?? 'referenceEndpoint',
    type,
    baseUrl: route.baseUrl,
    model: route.model,
    protocol: route.protocol ?? 'openai-chat-completions',
    request: {
      overrides: route.requestOverrides,
      omissions: [...route.requestOmissions],
      ...(route.assistantPrefill ? { assistantPrefill: route.assistantPrefill } : {}),
      ...(route.minMaxTokens ? { minMaxTokens: route.minMaxTokens } : {}),
    },
    providerPin: route.providerRouting ? [...route.providerRouting.order] : null,
    ...(route.peerId ? { peerId: route.peerId } : {}),
    ...(route.tee?.upstream ? { attested: route.tee.upstream } : {}),
  }
}

async function writeReferenceExchanges(input: {
  path: string
  model: string
  upstream: ReferenceUpstreamProvenanceV1
  checkpoints: readonly ReferenceBuildCheckpoint[]
}): Promise<ReferenceExchangesFileV1> {
  const exchanges = (await Promise.all(input.checkpoints.map((checkpoint) => checkpoint.readExchanges()))).flat()
  const requestCount = input.checkpoints.reduce((total, checkpoint) => total + checkpoint.requestsUsed, 0)
  const document: ReferenceExchangesV1 = {
    version: 1,
    kind: 'antseed-reference-exchanges',
    model: input.model,
    upstream: input.upstream,
    requestCount,
    exchangeCount: exchanges.length,
    exchanges,
  }
  const bytes = Buffer.from(canonicalJsonStringify(document), 'utf8')
  await writeTextAtomic(input.path, bytes.toString('utf8'))
  return {
    path: input.path,
    sha256: `sha256:${sha256Hex(bytes)}`,
    upstream: input.upstream,
    exchangeCount: exchanges.length,
    requestCount,
  }
}

async function removeIfExists(path: string): Promise<void> {
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
}
