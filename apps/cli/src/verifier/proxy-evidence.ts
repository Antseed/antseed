import { mkdir, open, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import {
  canonicalHashBytes32,
  canonicalJsonStringify,
  type FingerprintStats,
  type FingerprintVerdict,
  type KbfCoverageRule,
  type KbfProbe,
  type KbfReferenceCalibrationV1,
  type MatchVector,
  type ReferenceProbeSelfTestV1,
  type ReferenceQueryProfileV1,
} from '@antseed/fingerprints'
import type { StoredResponseAuth } from '@antseed/node'
import type { VerificationOutcomeReasonV1 } from './outcome-reason.js'
import { TELEMETRY_HEADERS } from '../proxy/telemetry-headers.js'
import { safeServiceSlug } from './slug.js'
import type { ThinkingDiscoveryAttemptV1, ThinkingDiscoveryRuleId, ThinkingDiscoveryStrategy } from './thinking-suppression.js'
import type { AuditCheckId, CheckRecords } from './audit-checks.js'

export type ExportedResponseAuthRecord = Omit<StoredResponseAuth, 'requestPreimage' | 'responsePreimage'>

export interface SignedResponseAuthPreimagesV1 {
  encoding: 'antseed-http-codec-v1'
  signatureEncoding: 'antseed-response-auth-signing-v1'
  hashAlgorithm: 'keccak256'
  requestBase64: string
  responseBase64: string
  responseAuthSigningBase64: string
  requestHash: string
  responseHash: string
}

export interface ProxyAuditEvidenceExchange {
  batchIndex: number
  attemptCount: number
  requestIds: string[]
  probeIds: string[]
  /** KBF prompt variant used for this batch; absent on evidence predating prompt variants. */
  promptVariantId?: string
  /** Sampling fields left out after the seller refused them; absent when the canonical body was sent. */
  omittedSamplingFields?: string[]
  /** True when the seller refused the reference's thinking suppression and the batch was sent without it. */
  omittedThinkingSuppression?: true
  request: {
    method: 'POST'
    url: string
    headers: Record<string, string>
    bodyBase64: string
    hash: string
  }
  response: {
    statusCode: number
    headers: Record<string, string>
    bodyBase64: string
    hash: string
  } | null
  timing: {
    startedAt: number
    completedAt: number
    responseLatencyMs: number
  }
  answers: Array<number | null>
  matches: MatchVector
  status: 'succeeded' | 'failed'
  failureReason: string | null
}

export interface ProxyAuditEvidenceExchangeV1 extends ProxyAuditEvidenceExchange {
  cost: ProxyAuditExchangeCostV1 | null
  attemptCosts?: ProxyAuditExchangeCostV1[]
  outcomeReason?: VerificationOutcomeReasonV1 | null
  responseAuth: {
    requestId: string | null
    status: 'verified' | 'missing' | 'invalid'
    record: ExportedResponseAuthRecord | null
    signedPreimages: SignedResponseAuthPreimagesV1 | null
    failureReason: string | null
  }
}

/** One discovery request sent to the seller, with every try's request ID and cost. */
export interface SellerThinkingDiscoveryAttemptV1 extends ThinkingDiscoveryAttemptV1 {
  requestIds: string[]
  attemptCosts: ProxyAuditExchangeCostV1[]
  /**
   * Under the thinking table (`audit-thinking-table-v1`), the request the seller signed for the answered try: its
   * ResponseAuth status, whether that request carries the setting it was asked with, and the signed bytes. Absent for a
   * try with no answer and in evidence made before.
   */
  signedRequest?: {
    status: 'verified' | 'missing' | 'invalid' | 'pending' | string
    carriesSetting: boolean | null
    signedPreimages: SignedResponseAuthPreimagesV1 | null
  }
}

/**
 * How hidden reasoning is turned off for this seller. As in the KBF reference code
 * (`discover_thinking_strategy`, run for every endpoint it queries), each strategy is tried on the
 * seller with a fixed ten-question batch; the first giving at least 5 answers with zero reasoning
 * tokens is used (`bare` may think), else `bare-expanded` with 50x the token budget.
 */
export interface SellerThinkingDiscoveryV1 {
  method: 'kbf-reference-code-2026-09-30'
  /**
   * The discovery rule it was made under (`THINKING_DISCOVERY_RULE`): this build's tries the reference's setting first.
   * Absent in evidence made before, which was made under `kbf-discovery-least-reasoning-v1`.
   */
  rule?: ThinkingDiscoveryRuleId
  /** Strategy this audit's batches use; null when discovery found none and the reference's suppression was sent. */
  strategy: ThinkingDiscoveryStrategy | null
  /** `max_tokens` of each batch request. */
  maxTokens: number
  attempts: SellerThinkingDiscoveryAttemptV1[]
  /** Why discovery found no strategy (strategy is then null). */
  failure?: string
  /** An earlier audit of this seller and service in the same run discovered it; its cost is counted there. */
  reused?: true
}

export interface ProxyAuditExchangeCostV1 {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  inputUsdPerMillion: number
  outputUsdPerMillion: number
  estimatedCostUsd: number
  tokenSource: string | null
  provider: string | null
  service: string | null
  /**
   * Cached input tokens of the answer, as the buyer proxy billed them (`x-antseed-cached-input-tokens`). Absent when
   * the proxy sent no such header, so evidence stored before it keeps its bytes.
   */
  cachedInputTokens?: number
  /** The cached input price the answer was billed at (`x-antseed-cached-input-usd-per-million`); absent likewise. */
  cachedInputUsdPerMillion?: number
}

export interface AuditCostSummaryV1 {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  estimatedCostUsd: number
  pricedExchangeCount: number
  missingCostExchangeCount: number
}

export type VerificationSkipCode =
  | 'missing_response_auth'
  | 'reputation_below_minimum'
  | 'price_above_reference'
  | 'policy_rejected'
  | 'stale_model_advertisement'
  | 'upstream_credentials_invalid'
  | 'request_profile_incompatible'

/**
 * The evidence of a seller skipped at a request. Each test that ran before the skipped request is stored under its
 * slot (`CheckRecords`); a slot is absent when none ran.
 */
export interface ProxyAuditSkipEvidenceV1 extends Partial<CheckRecords> {
  version: 1
  kind: 'antseed-buyer-proxy-target-skip'
  evidenceLevel: 'proxy-observation-no-payment-evidence'
  createdAt: string
  buyerProxy: {
    baseUrl: string
    statePath: string
    pid: number
  }
  target: {
    peerId: string
    displayName: string | null
    agentId: string | null
    service: string
  }
  reference: {
    referenceId: string
    referenceModel: string
  }
  sellerThinking?: SellerThinkingDiscoveryV1
  exchange: ProxyAuditEvidenceExchangeV1
  result: {
    status: 'SKIPPED'
    code: VerificationSkipCode
    reason: string
    outcomeReason?: VerificationOutcomeReasonV1
    /** What the tokenizer pre-check's requests cost, when one ran before the seller was skipped. */
    cost?: AuditCostSummaryV1
  }
}

/**
 * The evidence of one seller's audit. Each test's record is stored under its slot, a member of `CheckRecords`, where
 * each is described; a slot is absent when its test did not run.
 */
export interface ProxyAuditEvidenceV1 extends Partial<CheckRecords> {
  version: 1
  kind: 'antseed-buyer-proxy-kbf-audit'
  evidenceLevel: 'proxy-observation-with-verified-response-auth-no-payment-evidence'
  createdAt: string
  buyerProxy: {
    baseUrl: string
    statePath: string
    pid: number
  }
  target: {
    peerId: string
    displayName: string | null
    agentId: string | null
    service: string
  }
  reference: {
    referenceId: string
    referenceModel: string
    queryProfileHash: string
    queryProfile: ReferenceQueryProfileV1
    statisticalPower: number
    statisticalPowerEvidence: Record<string, unknown>
    selfTest: {
      hamming: number
      total: number
      coverage: number
      errorRate: number
      outcomes?: ReferenceProbeSelfTestV1[]
    }
    /** The trials `result.stats` takes its limit from; absent on audits judged on the self-test. */
    calibration?: KbfReferenceCalibrationV1
    probes: KbfProbe[]
  }
  /** Absent on audits that sent the reference's thinking suppression without asking the seller. */
  sellerThinking?: SellerThinkingDiscoveryV1
  /**
   * Set on an audit that answered another auditor's waiting DIFF: the checks that flagged it there, which ran to
   * their end here.
   */
  confirming?: { checks: AuditCheckId[]; /** The chain time of the report it answers. */ reportedAt?: number }
  /**
   * The evidence format: `all-tests-v1`, every test runs and none ends the audit; `result` is the questions' own,
   * and the audit's verdict is derived from it and the test records (`audit-checks.ts` `verdictOf`).
   */
  tests?: 'all-tests-v1'
  /**
   * The tests that kept no record because the run had none of them for the model (`noRecordEntries`): the test's
   * reference switched it off for the whole model, or it did not run for the model. By slot, with the reason. These are
   * not active (`inactiveChecks`), so they never block a SAME. A seller's own failure is never here. Absent when there
   * is none, and on evidence written before it.
   */
  noRecord?: Array<{ slot: string; reason: string }>
  exchanges: ProxyAuditEvidenceExchangeV1[]
  resume?: {
    parentAuditId: string
    reservationAuditId?: string
    parentEvidenceHash: string
    reusedBatchIndexes: number[]
  }
  result: {
    selectedProbeCount: number
    parsedProbeCount: number
    matchVector: MatchVector
    matchVectorHash: string
    stats: FingerprintStats
    verdict: Exclude<FingerprintVerdict, 'UNKNOWN'>
    verdictReason: string | null
    outcomeReason?: VerificationOutcomeReasonV1 | null
    /**
     * The questions were not finished: the seller was skipped at this batch (another test may still have flagged).
     * A reader takes it only when that batch is stored and did not succeed; the questions are then undecided.
     */
    unfinished?: { batchIndex: number; reason: string }
    /**
     * The coverage rule this set's look was decided by (`kbf-coverage-v1`: under the coverage a DIFF needs, still DIFF
     * at p ≤ 1e-6 over at least 50 scored answers). Absent on sets from before it: they keep the plain coverage rule.
     * Every reader judges the set by the rule it names, never by a newer one.
     */
    coverageRule?: KbfCoverageRule['id']
    cost: AuditCostSummaryV1
    cumulativeCost?: AuditCostSummaryV1
  }
}

interface ProxyAuditEvidencePackManifestV1 {
  version: 1
  kind: 'antseed-verifier-evidence-pack'
  auditId: string
  createdAt: string
  evidenceHash: string
  evidenceLevel: ProxyAuditEvidenceV1['evidenceLevel']
  scope: {
    responseAuthentication: 'seller-signed-response-auth'
    exactSignedPreimages: boolean
    paymentEvidence: false
    onChainInclusionProof: false
  }
  files: Array<{
    path: string
    hash: string
    purpose: string
  }>
}

export function emptyAuditCostSummary(): AuditCostSummaryV1 {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    pricedExchangeCount: 0,
    missingCostExchangeCount: 0,
  }
}

export function addAuditCostSummaries(...summaries: AuditCostSummaryV1[]): AuditCostSummaryV1 {
  return summaries.reduce((total, summary) => ({
    inputTokens: total.inputTokens + summary.inputTokens,
    outputTokens: total.outputTokens + summary.outputTokens,
    totalTokens: total.totalTokens + summary.totalTokens,
    estimatedCostUsd: total.estimatedCostUsd + summary.estimatedCostUsd,
    pricedExchangeCount: total.pricedExchangeCount + summary.pricedExchangeCount,
    missingCostExchangeCount: total.missingCostExchangeCount + summary.missingCostExchangeCount,
  }), emptyAuditCostSummary())
}

/** One paid request, for cost and request counts: its tries (`requestCount`) and what each priced try cost. */
export interface PaidRequest {
  requestCount: number
  attemptCosts: readonly ProxyAuditExchangeCostV1[]
}

/**
 * Converts stored request records into paid-request accounting entries in order,
 * omitting entries with zero dispatched request IDs (stopped before leaving the limiter).
 */
export function paidDispatchedRequests(
  requests: ReadonlyArray<{ requestIds: readonly string[]; attemptCosts: readonly ProxyAuditExchangeCostV1[] }>,
): PaidRequest[] {
  return requests
    .filter((request) => request.requestIds.length > 0)
    .map((request) => ({ requestCount: request.requestIds.length, attemptCosts: request.attemptCosts }))
}

/** What these requests cost, in their order (the float sums follow it). A request with no priced try is missing its cost. */
export function costOfRequests(requests: readonly PaidRequest[]): AuditCostSummaryV1 {
  const priced = requests.flatMap((request) => request.attemptCosts)
  return {
    inputTokens: priced.reduce((total, cost) => total + cost.inputTokens, 0),
    outputTokens: priced.reduce((total, cost) => total + cost.outputTokens, 0),
    totalTokens: priced.reduce((total, cost) => total + cost.totalTokens, 0),
    estimatedCostUsd: priced.reduce((total, cost) => total + cost.estimatedCostUsd, 0),
    pricedExchangeCount: requests.filter((request) => request.attemptCosts.length > 0).length,
    missingCostExchangeCount: requests.filter((request) => request.attemptCosts.length === 0).length,
  }
}

/** The requests sent, counting tries. */
export function requestCountOf(requests: readonly PaidRequest[]): number {
  return requests.reduce((total, request) => total + request.requestCount, 0)
}

export function summarizeAuditExchangeCosts(
  exchanges: ProxyAuditEvidenceExchangeV1[],
): AuditCostSummaryV1 {
  // One exchange can carry several priced attempts (retries): it is one request, so exchanges are counted, not attempts.
  return costOfRequests(exchanges.map((exchange) => ({
    requestCount: 1,
    attemptCosts: exchange.attemptCosts ?? (exchange.cost ? [exchange.cost] : []),
  })))
}

export function parseProxyAuditExchangeCost(
  headers: Record<string, string>,
): ProxyAuditExchangeCostV1 | null {
  const inputTokens = parseNonNegativeInteger(headers[TELEMETRY_HEADERS.inputTokens])
  const outputTokens = parseNonNegativeInteger(headers[TELEMETRY_HEADERS.outputTokens])
  const totalTokens = parseNonNegativeInteger(headers[TELEMETRY_HEADERS.totalTokens])
  const inputUsdPerMillion = parseNonNegativeNumber(headers[TELEMETRY_HEADERS.inputPrice])
  const outputUsdPerMillion = parseNonNegativeNumber(headers[TELEMETRY_HEADERS.outputPrice])
  const estimatedCostUsd = parseNonNegativeNumber(headers[TELEMETRY_HEADERS.estimatedCost])
  if (
    inputTokens === null
    || outputTokens === null
    || totalTokens === null
    || inputUsdPerMillion === null
    || outputUsdPerMillion === null
    || estimatedCostUsd === null
  ) return null
  // Optional, each on its own: a missing or malformed one leaves no key and drops nothing else.
  const cachedInputTokens = parseNonNegativeInteger(headers[TELEMETRY_HEADERS.cachedInputTokens])
  const cachedInputUsdPerMillion = parseNonNegativeNumber(headers[TELEMETRY_HEADERS.cachedInputPrice])
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    inputUsdPerMillion,
    outputUsdPerMillion,
    estimatedCostUsd,
    tokenSource: nonEmptyHeader(headers[TELEMETRY_HEADERS.tokenSource]),
    provider: nonEmptyHeader(headers[TELEMETRY_HEADERS.provider]),
    service: nonEmptyHeader(headers[TELEMETRY_HEADERS.service]),
    ...(cachedInputTokens !== null ? { cachedInputTokens } : {}),
    ...(cachedInputUsdPerMillion !== null ? { cachedInputUsdPerMillion } : {}),
  }
}

export function proxyAuditEvidenceHash(evidence: ProxyAuditEvidenceV1): string {
  return canonicalHashBytes32(evidence)
}

export function deriveProxyAuditId(input: {
  targetPeerId: string
  referenceId: string
  completedAt: number
  evidenceHash: string
}): string {
  return canonicalHashBytes32({
    domain: 'antseed-buyer-proxy-audit-id-v1',
    targetPeerId: input.targetPeerId.toLowerCase(),
    referenceId: input.referenceId,
    completedAt: input.completedAt,
    evidenceHash: input.evidenceHash.toLowerCase(),
  })
}

export async function writeProxyAuditEvidence(
  evidenceDir: string,
  auditId: string,
  evidence: ProxyAuditEvidenceV1,
): Promise<{ path: string; evidenceHash: string }> {
  const evidenceHash = proxyAuditEvidenceHash(evidence)
  const packDirectory = join(evidenceDir, safeServiceSlug(evidence.target.peerId))
  const exchangesDirectory = join(packDirectory, 'exchanges')
  await mkdir(exchangesDirectory, { recursive: true })
  const path = join(packDirectory, 'evidence.json')
  const writtenFiles: ProxyAuditEvidencePackManifestV1['files'] = []
  writtenFiles.push(await writeEvidencePackJson(path, evidence, 'Canonical complete audit evidence'))
  for (const exchange of evidence.exchanges) {
    const exchangePath = join('exchanges', `${String(exchange.batchIndex).padStart(3, '0')}.json`)
    writtenFiles.push(await writeEvidencePackJson(
      join(packDirectory, exchangePath),
      exchange,
      `Captured batch ${exchange.batchIndex} with seller-signed ResponseAuth and exact P2P preimages`,
      exchangePath,
    ))
  }
  const manifest: ProxyAuditEvidencePackManifestV1 = {
    version: 1,
    kind: 'antseed-verifier-evidence-pack',
    auditId,
    createdAt: evidence.createdAt,
    evidenceHash,
    evidenceLevel: evidence.evidenceLevel,
    scope: {
      responseAuthentication: 'seller-signed-response-auth',
      exactSignedPreimages: evidence.exchanges.every((exchange) => exchange.status !== 'succeeded'
        || exchange.responseAuth.signedPreimages !== null),
      paymentEvidence: false,
      onChainInclusionProof: false,
    },
    files: writtenFiles,
  }
  await writeEvidencePackJson(join(packDirectory, 'manifest.json'), manifest, 'Evidence pack manifest')
  await writeTextAtomic(join(packDirectory, 'README.md'), evidencePackReadme(manifest, evidence.reference.referenceId))
  return { path, evidenceHash }
}

async function writeEvidencePackJson(
  path: string,
  value: unknown,
  purpose: string,
  relativePath = path.split('/').at(-1)!,
): Promise<ProxyAuditEvidencePackManifestV1['files'][number]> {
  await writeTextAtomic(path, canonicalJsonStringify(value))
  return { path: relativePath, hash: canonicalHashBytes32(value), purpose }
}

async function writeTextAtomic(path: string, value: string): Promise<void> {
  const bytes = new TextEncoder().encode(value)
  const temporaryPath = `${path}.tmp-${process.pid}-${Date.now()}`
  const handle = await open(temporaryPath, 'wx')
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temporaryPath, path)
}

function evidencePackReadme(
  manifest: ProxyAuditEvidencePackManifestV1,
  referenceId: string,
): string {
  return `# Antseed Verifier Evidence Pack\n\n`
    + `Audit: ${manifest.auditId}\n\n`
    + `- evidence.json: canonical complete audit evidence; hash ${manifest.evidenceHash}\n`
    + `- exchanges/: one file per request batch, including the signed ResponseAuth record and exact Antseed codec preimages\n`
    + `- manifest.json: hashes and evidence scope\n\n`
    + `Reference probe integrity is stored once for reference ${referenceId} in the model's references directory.\n\n`
    + `The local HTTP capture hash and signed P2P hash intentionally use different representations. `
    + `Recompute signed hashes from responseAuth.signedPreimages using Keccak-256, then verify the seller signature `
    + `against responseAuth.signedPreimages.responseAuthSigningBase64. `
    + `This pack contains seller-signed response authentication, but no payment or on-chain inclusion proof.\n`
}

export async function writeProxyAuditSkipEvidence(
  evidenceDir: string,
  _auditId: string,
  evidence: ProxyAuditSkipEvidenceV1,
): Promise<{ path: string; evidenceHash: string }> {
  const evidenceHash = canonicalHashBytes32(evidence)
  const bytes = new TextEncoder().encode(canonicalJsonStringify(evidence))
  const packDirectory = join(evidenceDir, safeServiceSlug(evidence.target.peerId))
  await mkdir(packDirectory, { recursive: true })
  const path = join(packDirectory, 'skip.json')
  const temporaryPath = `${path}.tmp-${process.pid}-${Date.now()}`
  const handle = await open(temporaryPath, 'wx')
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temporaryPath, path)
  return { path, evidenceHash }
}

export async function verifyProxyAuditEvidenceFile(
  path: string,
  expectedHash: string,
): Promise<ProxyAuditEvidenceV1> {
  const bytes = await readFile(path)
  const parsed = JSON.parse(bytes.toString('utf8')) as ProxyAuditEvidenceV1
  if (parsed.kind !== 'antseed-buyer-proxy-kbf-audit' || parsed.version !== 1) {
    throw new Error('unsupported proxy audit evidence schema')
  }
  if (parsed.evidenceLevel !== 'proxy-observation-with-verified-response-auth-no-payment-evidence') {
    throw new Error('invalid proxy audit evidence v1 level')
  }
  const canonical = new TextEncoder().encode(canonicalJsonStringify(parsed))
  if (!Buffer.from(bytes).equals(Buffer.from(canonical))) throw new Error('evidence file is not canonical JSON')
  if (proxyAuditEvidenceHash(parsed).toLowerCase() !== expectedHash.toLowerCase()) {
    throw new Error('evidence file hash mismatch')
  }
  return parsed
}

function parseNonNegativeInteger(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

function parseNonNegativeNumber(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function nonEmptyHeader(value: string | undefined): string | null {
  const normalized = value?.trim()
  return normalized ? normalized : null
}
