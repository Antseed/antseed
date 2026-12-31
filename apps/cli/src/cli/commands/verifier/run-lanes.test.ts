import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import nodeModule from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { Command } from 'commander'
import { computeKbfVerdict, createReferenceQueryProfile, queryProfileHash } from '@antseed/fingerprints'
import { DEFAULT_IPFS_GATEWAYS } from '@antseed/model-verifier'
import type { PeerInfo } from '@antseed/node'
import { ReceiptWaitTimeoutError, modelHash, serviceHash, verifierVerdict } from '@antseed/node/payments'
import type { AuditEpochWindow } from '../../../verifier/audit-epoch.js'
import { NODE_ERROR, UNKNOWN_AGENT } from '../../../verifier/own-agents.test-support.js'
import type { V2ReportSource } from '../../../verifier/run-chain.js'
import type { PublishedFlagReader } from '../../../verifier/same-check.js'
import type { RunOptions, VerifierRoundOutcome } from './run.js'

/**
 * Drives the real `runVerifierRound`. Everything that reaches the chain, the buyer, a reference or a
 * seller is replaced; planning, the lanes, status, manifests and audit windows are the real ones.
 */
type Fakes = Record<string, (...args: never[]) => unknown>
const FAKE_EXPORTS: Readonly<Record<string, readonly string[]>> = {
  'cli/payment-utils.js': ['createDepositsClient', 'createVerificationSuite', 'loadCryptoContext', 'openChannelStore', 'requireCryptoConfig', 'requireVerificationSuite'],
  'cli/commands/verifier/submit-v2.js': ['prepareV2Submission', 'submitV2'],
  'cli/commands/verifier/auditor-identity.js': ['resolveAuditorAddress', 'resolveAuditorSigner'],
  'verifier/pending-confirmations.js': ['confirmationTargetsByModel', 'loadEpochAuditEvents', 'pendingConfirmations'],
  'verifier/same-check.js': ['attachFirstFlags'],
  'config/loader.js': ['loadConfig'],
  'config/effective.js': ['resolveEffectiveBuyerConfig'],
  'verifier/audit-epoch.js': ['resolveAuditEpochWindow'],
  'verifier/audit-price.js': ['resolveAuditPriceCaps'],
  'verifier/ensure-auditable-reference.js': ['ensureEpochQuestionSet'],
  'verifier/model-audit.js': ['prepareModelAudits'],
  'verifier/model-consensus-evidence.js': ['writeModelProbeConsensusEvidence', 'writeModelAuditManifest'],
  'verifier/model-run.js': ['classifyScheduledTarget', 'classifyVerificationTargetServices', 'loadBuyerProxySnapshot', 'verifyModelTarget'],
  'verifier/probe-bank.js': [
    'epochSetCalibrationProblem', 'loadEpochQuestionSet', 'missingBankReferenceExchanges',
    'reserveExtensionReference', 'reserveModelAuditReference', 'voidModelAuditReference', 'isRetiredEpochQuestionSetReference',
    'loadModelAuditReservation',
  ],
  'verifier/response-auth-reader.js': ['openResponseAuthReader'],
  'verifier/proxy-evidence.js': ['verifyProxyAuditEvidenceFile'],
}
const sourceRoot = new URL('../../../', import.meta.url).href
const fakeHolder = globalThis as unknown as { laneFakes: Fakes }

const { registerHooks } = nodeModule as unknown as {
  registerHooks(hooks: {
    load(url: string, context: unknown, nextLoad: (url: string, context: unknown) => unknown): unknown
  }): void
}
registerHooks({
  load(url, context, nextLoad) {
    const names = url.startsWith(sourceRoot) ? FAKE_EXPORTS[url.slice(sourceRoot.length).replace(/\.ts$/, '.js')] : undefined
    if (!names) return nextLoad(url, context)
    // A module's own exports win over `export *`, so only the named exports are replaced.
    const fakes = names.map((name) => `export const ${name} = (...args) => globalThis.laneFakes.${name}(...args)`)
    return { format: 'module', shortCircuit: true, source: [`export * from '${url}?real'`, ...fakes].join('\n') }
  },
})

const { prepareModelAudits } = await import(`${sourceRoot}verifier/model-audit.js?real`) as { prepareModelAudits: Fakes[string] }
const { prepareV2Submission, submitV2 } = await import(`${sourceRoot}cli/commands/verifier/submit-v2.js?real`) as Record<'prepareV2Submission' | 'submitV2', Fakes[string]>
const { resultTimeKey } = await import('../../../verifier/model-audit.js')
const { setAuditedModelsForTesting } = await import('../../../verifier/audited-models.js')
const { registerVerifierRunCommand, runVerifierRound, updateRetryGiveUps } = await import('./run.js')
const { epochHealth, isRpcError, readVerifierHealth, recordRunHealth, recordSubmitHealth, updateVerifierHealth, warnUnsentPreviousEpoch } = await import('../../../verifier/health.js')
const { unsentEpochRuns } = await import('../../../verifier/epoch-submission-record.js')
const { checkVerifier } = await import('../../../gateway/alerts/verifier.js')
const { registerVerifierSubmitCommand } = await import('./submit.js')
const { readVerifierStatus } = await import('../../../verifier/audit-artifacts.js')
const { emptyAuditCostSummary } = await import('../../../verifier/proxy-evidence.js')
const { WINDOW_WAIT_SECONDS, auditWindowSellersLeft, readAuditWindow } = await import('../../../verifier/audit-window.js')
const {
  AUDITOR_FAILURE_ATTEMPTS, CONFIRMATION_ATTEMPTS, CONFIRMATION_RECHECK_SPACING_SECONDS, SELLER_RETRY_SPACING_SECONDS, epochCellKey, loadEpochState, readRetryGiveUps,
  reportCellKey, reportKey,
} = await import('../../../verifier/epoch-plan.js')
const { FLIPS_AUDITOR_FAILURE, FLIPS_WAITING_FOR_REFERENCE } = await import('../../../verifier/methods/flips/flips.js')

setAuditedModelsForTesting({
  'model-a': { upstreamModel: 'vendor/model-a', contrastModels: [] },
  'model-b': { upstreamModel: 'vendor/model-b', contrastModels: [] },
})
console.log = () => undefined
console.warn = () => undefined

const EPOCH = '7'
const AUDITOR = '0x1111111111111111111111111111111111111111'
const nowSeconds = Math.floor(Date.now() / 1_000)
const OUTCOME_REASON = { code: 'policy_rejected', summary: 'refused', retryable: false, source: 'policy', affectedBatchCount: 0, totalBatchCount: 0, nextAction: 'none' }

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function seller(peerId: string, models: string[], refusedModels: string[] = []): PeerInfo {
  return {
    peerId, displayName: null, models, refusedModels, lastSeen: Date.now(),
    providerPricing: { openai: { services: Object.fromEntries(models.map((model) => [model, {}])) } },
  } as unknown as PeerInfo
}

function snapshot(peers: PeerInfo[]): { startedAt?: number; baseUrl: string; statePath: string; pid: number; peers: PeerInfo[]; settings: unknown } {
  return {
    baseUrl: 'http://127.0.0.1:1', statePath: 'buyer.state.json', pid: 1, peers,
    settings: { minPeerReputation: 0, maxPricing: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 } },
  }
}

interface Scenario {
  dir: string
  evidenceDir: string
  /** What happened, in order. */
  log: string[]
  window: AuditEpochWindow
  /** The buyer's snapshot for each read; the last one repeats. */
  snapshots: Array<ReturnType<typeof snapshot>>
  build: (model: string) => Promise<void>
  audit: (model: string, peerId: string, context: { proxy: unknown }) => Promise<void>
  /** For each audit, whether the run marked it the auditor's last attempt at the seller (`lastAuditorAttempt`). */
  lastAuditorAttempts: boolean[]
  /** What a seller's first audit returns; a SKIPPED result when unset. */
  firstResult?: (model: string, peerId: string) => Record<string, unknown>
  /** Audit IDs whose question reservation was voided. */
  voided: string[]
  /** Reservations and voids in the order they were made ('reserve <auditId> <referenceId>', 'void <auditId>'). */
  reservationLog: string[]
  /** A new reservation fails (the bank cannot reserve). */
  reserveFails?: boolean
  /** Extra-set reservations written, as `<model> <seller>`. */
  extensionReservations: string[]
  /** The first audit's reference each extra-set reservation was asked for. */
  extensionFirstReferenceIds: string[]
  /** References of question sets a submit has retired. */
  retiredReferenceIds: Set<string>
  /** What `loadModelAuditReservation` returns on its n-th call (from 0); not found when unset. */
  reservation?: (call: number) => { reference: unknown; retired: boolean }
  reservationReads: number
  questionSets: Set<string>
  maxConcurrentModels?: number
  /** Models whose summary can't be written. */
  brokenModels: Set<string>
  /** The confirmations waiting for this auditor, as model and seller agent id. Needs `confirm: true`. */
  confirmations: Array<{ model: string; agentId: string }>
  /** The waiting reports are a DIFF, so the run marks its results `confirmsDiff`. */
  confirmationsWaitOnDiff?: boolean
  /** The chain time of the waiting report (0 by default: long enough ago to be confirmed). */
  firstReportedAt?: number
  /** The waiting reports are younger than an hour, so none is confirmed yet. */
  confirmationsWait?: boolean
  /** The tests the waiting report names; the questions when unset. */
  firstChecks?: string[]
  /** The billing audits are configured, and the same sellers' FAULT waits there too: on `service` (the model's own name when unset). */
  billingWaits?: { service?: string; firstChecks: string[]; firstReportedAt: number }
  /** The billing audits are configured, but in no verification registry slot. */
  billingDetached?: boolean
  /** The roles the auditor holds on the auditor registry; every role when unset. */
  roles?: number[]
  /** For each audit, the report it was made to confirm. */
  confirmed: Array<{ service: string; checks: string[]; reportedAt: number | undefined } | null>
  /** Run the auditor's assigned models (no `--all`); the auditor is the only one on the auditor registry. */
  assigned: boolean
  /** Further auditors on the auditor registry. */
  otherAuditors: string[]
  /** The verification contracts are configured even without confirmations. */
  clientAvailable: boolean
  /** Simulate KBF detached from the verification registry (`moduleSlotPlusOne === 0`, `assertWiring` throws). */
  kbfDetached?: boolean
  testPublication?: { directory: string; gatewayUrl: string }
  /** Seller agents whose service has a recorded DIFF, with the epoch it was recorded in (`serviceStatusByHash`). */
  recordedDiffs: Map<number, bigint>
  /** Owner of each seller agent, or why its read failed; any other agent is unknown. */
  agentOwners: Map<number, string | Error>
  /** Payout address of an address, when it is not the address itself. */
  payouts: Map<string, string>
  /** Whether the auditor registry lets the auditor act now (`canActAt`); counted in `approvalReads`. */
  approved: () => Promise<boolean>
  approvalReads: number
  /** Number of times `kbf.queryServiceAudits` was called (e.g. for overview disputes). */
  serviceAuditReads: number
  /** Agents with a report on model-a since the last epoch began, with its verdict (1 SAME, 2 DIFF, 3 UNDETERMINED); an error fails the read. */
  auditedBefore: Array<[agentId: number, verdict: number]> | Error
  /** The same on the billing audits, which are configured then. */
  billedBefore?: Scenario['auditedBefore']
  run(options?: Partial<RunOptions>): Promise<VerifierRoundOutcome>
}

async function withScenario(body: (scenario: Scenario) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-run-lanes-'))
  const evidenceDir = join(dir, 'evidence')
  const scenario: Scenario = {
    dir,
    evidenceDir,
    log: [],
    window: { epoch: EPOCH, startedAt: nowSeconds - 3_600, endsAt: nowSeconds + 86_400, source: 'onchain' },
    snapshots: [snapshot([seller('aa'.repeat(20), ['model-a', 'model-b'])])],
    build: async () => undefined,
    audit: async () => undefined,
    lastAuditorAttempts: [],
    questionSets: new Set(['model-a', 'model-b']),
    brokenModels: new Set(),
    confirmations: [],
    confirmed: [],
    assigned: false,
    otherAuditors: [],
    clientAvailable: false,
    recordedDiffs: new Map(),
    agentOwners: new Map(),
    payouts: new Map(),
    approved: async () => true,
    approvalReads: 0,
    serviceAuditReads: 0,
    auditedBefore: [],
    voided: [],
    reservationLog: [],
    extensionReservations: [],
    extensionFirstReferenceIds: [],
    retiredReferenceIds: new Set(),
    reservationReads: 0,
    async run(options = {}) {
      const command = new Command().option('--data-dir <path>').option('--config <path>')
      command.setOptionValue('dataDir', dir)
      command.setOptionValue('config', join(dir, 'config.json'))
      return runVerifierRound(undefined, {
        ...(scenario.assigned ? {} : { all: true }), confirm: false, skipVersionCheck: true, ...options,
      }, command)
    },
  }
  let snapshotReads = 0
  let reservationsMade = 0
  const realNow = Date.now
  fakeHolder.laneFakes = {
    prepareModelAudits,
    prepareV2Submission,
    submitV2,
    requireCryptoConfig: () => ({ rpcUrl: 'http://localhost:8545' }),
    // The deposit check before a run: no open channels and a deposit that covers new ones.
    loadCryptoContext: async () => ({ address: AUDITOR }),
    openChannelStore: () => ({ getActiveChannelsByBuyer: () => [], close: () => undefined }),
    createDepositsClient: () => ({ getBuyerBalance: async () => ({ available: 10n ** 12n }) }),
    createVerificationSuite: () => ({
      provider: { getBlock: async () => null },
      addresses: {
        kbfAuditsV2: '0x2222222222222222222222222222222222222222',
        ...(scenario.billingWaits || scenario.billingDetached || scenario.billedBefore ? { integrityAudits: '0x3333333333333333333333333333333333333333' } : {}),
      },
      assertWiring: async () => {
        if (scenario.kbfDetached) throw new Error('kbfAuditsV2 is in no verification registry slot')
      },
      assertRewardsWiring: async () => {},
      integrityAttached: async () => !scenario.billingDetached,
      firstBlockAtOrAfter: async () => 1n,
      registry: {
        latestBlockNumber: async () => 20n,
        moduleSlotPlusOne: async () => (scenario.kbfDetached ? 0 : 1),
      },
      auditorRegistry: {
        auditorsAt: async (_epoch: bigint, role: number) => (scenario.roles?.includes(role) === false ? [] : [AUDITOR, ...scenario.otherAuditors]),
        canActAt: async (_auditor: string, _epoch: bigint, role: number) => {
          scenario.approvalReads += 1
          return scenario.roles?.includes(role) === false ? false : scenario.approved()
        },
        payoutOfAt: async (auditor: string) => scenario.payouts.get(auditor) ?? auditor,
      },
      integrity: !scenario.billingWaits && !scenario.billingDetached && !scenario.billedBefore ? null : {
        checkConfigs: async () => [],
        deploymentBlock: 0,
        observeChecks: async () => 0,
        latestBlockNumber: async () => 1n,
        reportRound: async () => 0n,
        queryServiceIntegrityAudits: async () => [],
        queryIntegrityModelAudits: async () => [],
      },
      agentOwners: async (ids: readonly bigint[]) => ids.map((id) => scenario.agentOwners.get(Number(id)) ?? UNKNOWN_AGENT),
      kbf: {
        requiredReports: async () => 2,
        deploymentBlock: 0,
        reportRound: async () => 0n,
        queryServiceAudits: async () => {
          scenario.serviceAuditReads += 1
          return []
        },
        queryModelAudits: async () => [],
        // VERIFIER_VERDICT: 2 is DIFF, 0 no verdict.
        serviceStatus: async (agentId: bigint) => {
          const epoch = scenario.recordedDiffs.get(Number(agentId))
          return { modelHash: '0x', diffChecks: 0, updatedAt: 0n, ...(epoch === undefined ? { verdict: 0, epoch: 0n } : { verdict: 2, epoch }) }
        },
      },
    }),
    resolveAuditorAddress: () => ({ address: AUDITOR, source: 'flag' }),
    loadEpochAuditEvents: async ({ reader, epochStartedAt }: { reader: V2ReportSource; epochStartedAt: number }) => {
      // Only the read that goes back to the last epoch.
      if (epochStartedAt >= scenario.window.startedAt) return []
      const before = reader.label === 'billing' ? scenario.billedBefore ?? [] : scenario.auditedBefore
      if (before instanceof Error) throw before
      return before.map(([agentId, verdict]) => ({ agentId: BigInt(agentId), modelHash: modelHash('model-a'), verdict }))
    },
    pendingConfirmations: () => [],
    // The first auditor's DIFF was flagged by its questions, long enough ago to be confirmed.
    attachFirstFlags: (
      targets: Map<string, Map<string, { service: string; waiting: Array<{ verdict: string }>; firstChecks?: string[]; firstReportedAt?: number }>>,
      input: { reader: { checkFlags?: (check: string) => number } },
    ) => {
      // The billing audits' reader has no bit for the questions.
      const billing = input.reader.checkFlags?.('kbf') === 0 ? scenario.billingWaits : undefined
      for (const agents of targets.values()) {
        if (scenario.confirmationsWait) agents.clear()
        for (const target of agents.values()) {
          if (!target.waiting.some((tally) => tally.verdict === 'DIFF')) continue
          if (billing) {
            Object.assign(target, { firstChecks: billing.firstChecks, firstReportedAt: billing.firstReportedAt, ...(billing.service ? { service: billing.service } : {}) })
            continue
          }
          target.firstChecks = scenario.firstChecks ?? ['kbf']
          target.firstReportedAt = scenario.firstReportedAt ?? 0
        }
      }
    },
    confirmationTargetsByModel: () => {
      const targets = new Map<string, Map<string, unknown>>()
      for (const { model, agentId } of scenario.confirmations) {
        const waiting = scenario.confirmationsWaitOnDiff ? [{ verdict: 'DIFF', reports: 1, required: 2 }] : []
        targets.set(model, new Map([[agentId, { agentId: BigInt(agentId), service: model, waiting, ownReportedAt: null }]]))
      }
      return targets
    },
    loadConfig: () => ({
      buyer: { proxyPort: 1 },
      ...(scenario.confirmations.length > 0 || scenario.assigned || scenario.clientAvailable ? { payments: { crypto: {} } } : {}),
      verifier: {
        evidenceDir, banksDir: join(dir, 'banks'), referencesDir: join(dir, 'references'),
        auditMaxConcurrentModels: scenario.maxConcurrentModels,
        testPublication: scenario.testPublication,
      },
    }),
    resolveEffectiveBuyerConfig: () => ({ minPeerReputation: 0, maxPricing: { defaults: {} } }),
    resolveAuditEpochWindow: () => ({ window: scenario.window, warning: null }),
    resolveAuditPriceCaps: (_config: unknown, models: string[]) => ({
      caps: new Map(models.map((model) => [model, {
        model, source: 'configured', ratio: 1, reference: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      }])),
      unpriced: new Map(),
    }),
    ensureEpochQuestionSet: async (input: { model: string }) => {
      scenario.log.push(`build ${input.model}`)
      await scenario.build(input.model)
      scenario.log.push(`built ${input.model}`)
    },
    writeModelProbeConsensusEvidence: (input: { model: string }) => {
      if (scenario.brokenModels.has(input.model)) throw new Error(`disk full for ${input.model}`)
      return { referenceIntegrityPaths: [] }
    },
    writeModelAuditManifest: () => undefined,
    classifyVerificationTargetServices: (peer: { models: string[]; refusedModels: string[] }, services: string[]) => {
      const service = services.find((entry) => peer.models.includes(entry))
      if (!service) return { eligible: false, code: 'model_not_advertised', service: null, reason: 'not advertised' }
      return peer.refusedModels.includes(service)
        ? { eligible: false, code: 'policy_rejected', service, reason: 'refused' }
        : { eligible: true, service }
    },
    classifyScheduledTarget: (
      peer: unknown,
      extensionService: string | null | undefined,
      fullServices: () => readonly string[],
      policy: Record<string, unknown>,
      chatOnlyWork?: string,
    ) => {
      const classify = fakeHolder.laneFakes.classifyVerificationTargetServices as (
        target: unknown,
        services: readonly string[],
        targetPolicy: Record<string, unknown>,
      ) => { eligible: boolean; service: string | null }
      if (extensionService) {
        const match = classify(peer, [extensionService], { ...policy, work: chatOnlyWork ?? 'extension' })
        if (match.eligible && match.service?.toLowerCase() === extensionService.toLowerCase()) return match
      }
      return classify(peer, fullServices(), { ...policy, work: 'full' })
    },
    loadBuyerProxySnapshot: async () => {
      const entry = scenario.snapshots[Math.min(snapshotReads, scenario.snapshots.length - 1)]!
      snapshotReads += 1
      return entry
    },
    verifyModelTarget: async (input: {
      target: { peerId: string }; service: string; context: { proxy: unknown }; extension?: boolean; resume?: unknown; auditId: string
      confirming?: { checks: readonly string[]; reportedAt?: number }
      lastAuditorAttempt?: boolean
    }) => {
      scenario.lastAuditorAttempts.push(input.lastAuditorAttempt === true)
      scenario.confirmed.push(input.confirming ? { service: input.service, checks: [...input.confirming.checks], reportedAt: input.confirming.reportedAt } : null)
      const label = `${input.service} ${input.target.peerId.slice(0, 2)}${input.extension ? ' extension' : ''}${input.resume ? ' resume' : ''}`
      scenario.log.push(`audit ${label}`)
      await scenario.audit(input.service, input.target.peerId, input.context)
      scenario.log.push(`audited ${label}`)
      // As `verifyModelTarget` does: a confirmation's result names the report it confirms.
      const confirmingFields = input.confirming
        ? { confirming: [...input.confirming.checks], ...(input.confirming.reportedAt !== undefined ? { confirmingReportedAt: input.confirming.reportedAt } : {}) }
        : {}
      if (!input.extension && scenario.firstResult) return { ...scenario.firstResult(input.service, input.target.peerId), ...confirmingFields, auditId: input.auditId }
      return {
        status: 'SKIPPED', peerId: input.target.peerId, displayName: null, agentId: null, service: input.service,
        code: 'policy_rejected', reason: 'refused', outcomeReason: OUTCOME_REASON, source: 'runtime',
        auditId: null, evidencePath: null, evidenceHash: null,
      }
    },
    epochSetCalibrationProblem: () => null,
    loadEpochQuestionSet: (input: { model: string }) => (scenario.questionSets.has(input.model) ? {} : null),
    missingBankReferenceExchanges: () => [],
    reserveExtensionReference: (input: { model: string; sellerPeerId: string; extensionIndex: number; firstReferenceId: string }) => {
      scenario.extensionReservations.push(`${input.model} ${input.sellerPeerId.slice(0, 2)}`)
      scenario.extensionFirstReferenceIds.push(input.firstReferenceId)
      return {
        auditId: `extension-${input.model}-${input.sellerPeerId}-${input.extensionIndex}`,
        reference: { referenceId: `extension-reference-${input.model}`, probes: [] },
      }
    },
    // Every reservation gets its own audit ID, as the real one (it includes the time it was made).
    reserveModelAuditReference: (input: { model: string; sellerPeerId: string }) => {
      if (scenario.reserveFails) throw new Error('the bank cannot reserve')
      const reserved = { auditId: `audit-${input.model}-${input.sellerPeerId}-${++reservationsMade}`, reference: { referenceId: `reference-${input.model}` } }
      scenario.reservationLog.push(`reserve ${reserved.auditId} ${reserved.reference.referenceId}`)
      return reserved
    },
    voidModelAuditReference: (input: { auditId: string }) => {
      scenario.voided.push(input.auditId)
      scenario.reservationLog.push(`void ${input.auditId}`)
    },
    openResponseAuthReader: () => ({ close: () => undefined }),
    // A first audit's evidence names the reference it was asked, here one per evidence file.
    verifyProxyAuditEvidenceFile: (path: string) => {
      if (!basename(path).startsWith('first-audit-')) throw new Error(`no evidence at ${path}`)
      return {
        reference: { referenceId: `first-reference:${basename(path)}`, queryProfileHash: FIXTURE_QUERY_PROFILE_HASH, probes: [{ id: 'p1' }] },
        exchanges: [],
        // As every evidence file: when it was written (the planner orders a confirmation by it), in the all-tests format.
        createdAt: new Date().toISOString(),
        tests: 'all-tests-v1',
      }
    },
    loadModelAuditReservation: (input: { auditId: string }) => {
      const call = scenario.reservationReads++
      if (!scenario.reservation) throw new Error(`active audit reservation ${input.auditId} not found`)
      return scenario.reservation(call)
    },
    isRetiredEpochQuestionSetReference: async (input: { referenceId: string }) => scenario.retiredReferenceIds.has(input.referenceId),
  } as unknown as Fakes
  try {
    await body(scenario)
  } finally {
    Date.now = realNow
    process.exitCode = undefined
    await rm(dir, { recursive: true, force: true })
  }
}

const status = async (scenario: Scenario) => {
  const value = await readVerifierStatus(scenario.evidenceDir)
  assert.ok(value)
  return value
}
const runManifests = async (scenario: Scenario) => (await loadEpochState(scenario.evidenceDir, EPOCH)).manifests

const LANE_TIMEOUT = { timeout: 15_000 }

/** The reader `verifier run` gives to confirmation planning, and the gateway `verifier submit` hands on, under `flags`. */
async function ipfsReads(scenario: Scenario, flags: string[]): Promise<{ reader: PublishedFlagReader; submitGateway: string | undefined }> {
  const { registerVerifierRunCommand } = await import('./run.js')
  const { registerVerifierSubmitCommand } = await import('./submit.js')
  const readers: PublishedFlagReader[] = []
  const submits: Array<{ ipfsGateway?: string }> = []
  scenario.clientAvailable = true
  fakeHolder.laneFakes['attachFirstFlags'] = (_targets: unknown, input: { reader: PublishedFlagReader }) => { readers.push(input.reader) }
  fakeHolder.laneFakes['requireVerificationSuite'] = () => ({ assertWiring: async () => undefined })
  fakeHolder.laneFakes['prepareV2Submission'] = async () => ({ window: { epoch: BigInt(EPOCH) }, submission: {} })
  fakeHolder.laneFakes['submitV2'] = async (input: { ipfsGateway?: string }) => {
    submits.push(input)
    return { tally: null, billing: [], dropped: [] }
  }
  const { loadConfig } = fakeHolder.laneFakes
  fakeHolder.laneFakes['loadConfig'] = async () => loadConfig!()
  const globals = ['--data-dir', scenario.dir, '--config', join(scenario.dir, 'config.json')]
  const invoke = async (args: string[]) => {
    const verifier = new Command('verifier').option('--data-dir <path>').option('--config <path>').exitOverride()
    registerVerifierRunCommand(verifier)
    registerVerifierSubmitCommand(verifier)
    await verifier.parseAsync([...globals, ...args, '--skip-version-check', ...flags], { from: 'user' })
  }
  await invoke(['run', 'model-a', '--max-rounds', '1'])
  assert.equal(readers.length, 1)
  await invoke(['submit', '--dry-run', '--run-id', 'run-1', '--auditor', AUDITOR])
  assert.equal(submits.length, 1)
  return { reader: readers[0]!, submitGateway: submits[0]!.ipfsGateway }
}

test('run and submit use only --ipfs-gateway and reject altered evidence and rate limits', LANE_TIMEOUT, (t) => withScenario(async (scenario) => {
  const { firstFlagReader } = await import('../../../verifier/same-check.js')
  const gateway = 'https://gateway.example.com/ipfs'
  const requests: string[] = []
  let limited = false
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url)
    if (limited) return new Response(null, { status: 429 })
    return Response.json(url.endsWith('/publication.json')
      ? { kind: 'antseed-verifier-ipfs-publication', evidencePath: 'audit.json' }
      : { kind: 'antseed-verifier-model-audit-evidence', results: [] })
  })
  const report = {
    auditor: AUDITOR, modelHash: 'model', blockNumber: 10, logIndex: 0, transactionHash: 'tx',
    agentId: 1n, serviceHash: 'service', verdict: 2 as const, round: 0, reports: 1, required: 2,
  }
  const { reader, submitGateway } = await ipfsReads(scenario, ['--ipfs-gateway', gateway + '/'])
  assert.equal(submitGateway, gateway)
  reader.modelAudits = async () => [{ ...report, epoch: 7n, evidenceUri: 'ipfs://bafytest', evidenceHash: '0x00', resultCount: 1 }]
  await assert.rejects(firstFlagReader(reader)(report, report.agentId, report.serviceHash), /does not hash to what it submitted/)
  assert.deepEqual(requests.splice(0), [`${gateway}/bafytest/publication.json`, `${gateway}/bafytest/audit.json`])
  limited = true
  await assert.rejects(reader.fetchText('bafytest/publication.json'), /HTTP 429/)
  assert.deepEqual(requests.splice(0), [`${gateway}/bafytest/publication.json`])
}))

test('run and submit try the public gateways in order when --ipfs-gateway is omitted', LANE_TIMEOUT, (t) => withScenario(async (scenario) => {
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url)
    return new Response(null, { status: 429 })
  })
  const { reader, submitGateway } = await ipfsReads(scenario, [])
  assert.equal(submitGateway, undefined)
  await assert.rejects(reader.fetchText('bafytest/publication.json'), /HTTP 429/)
  assert.deepEqual(requests.splice(0), DEFAULT_IPFS_GATEWAYS.map((gateway) => `${gateway}/bafytest/publication.json`))
}))

test('run and submit keep test publications on the local gateway despite --ipfs-gateway', LANE_TIMEOUT, (t) => withScenario(async (scenario) => {
  const gatewayUrl = 'http://127.0.0.1:8099'
  scenario.testPublication = { directory: scenario.dir, gatewayUrl }
  t.mock.method(globalThis, 'fetch', async (url: string) => new Response(url))
  const { reader, submitGateway } = await ipfsReads(scenario, ['--ipfs-gateway', 'https://gateway.example.com/ipfs'])
  assert.equal(submitGateway, gatewayUrl)
  assert.equal(await reader.fetchText('bafytest/publication.json'), `${gatewayUrl}/bafytest/publication.json`)
}))

test('one slow build does not delay another model\'s audit', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const otherAudited = deferred()
  // model-a's build ends only once model-b has been audited, so a run that waits for it never ends.
  scenario.build = async (model) => { if (model === 'model-a') await otherAudited.promise }
  scenario.audit = async (model) => { if (model === 'model-b') otherAudited.resolve() }

  const outcome = await scenario.run()

  assert.ok(scenario.log.indexOf('audited model-b aa') < scenario.log.indexOf('built model-a'), scenario.log.join('\n'))
  assert.ok(scenario.log.includes('audited model-a aa'))
  assert.equal(outcome.enrollmentFailures?.size, 0)
  const [manifest] = await runManifests(scenario)
  assert.deepEqual(manifest!.modelOrder, ['model-a', 'model-b'])
  const final = await status(scenario)
  assert.equal(final.state, 'completed')
  assert.equal(final.modelsCompleted, 2)
  assert.equal(final.queuedAudits, 0)
  for (const model of ['model-a', 'model-b']) assert.ok(await readAuditWindow(scenario.evidenceDir, EPOCH, model))
}))

test('a finished model is on record while another model\'s build still runs, so a stopped run keeps it', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const otherAudited = deferred()
  let recordedDuringBuild: { state: string; models: string[] } | null = null
  // model-a's build waits until model-b's audits are recorded, as a build that takes hours would.
  scenario.build = async (model) => {
    if (model !== 'model-a') return
    await otherAudited.promise
    for (let attempt = 0; attempt < 500 && !recordedDuringBuild; attempt += 1) {
      const [manifest] = await runManifests(scenario)
      if (manifest) recordedDuringBuild = { state: manifest.state, models: manifest.modelOrder }
      else await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  scenario.audit = async (model) => { if (model === 'model-b') otherAudited.resolve() }

  await scenario.run()

  assert.deepEqual(recordedDuringBuild, { state: 'running', models: ['model-b'] })
  const [manifest] = await runManifests(scenario)
  assert.equal(manifest!.state, 'completed')
  assert.deepEqual(manifest!.modelOrder, ['model-a', 'model-b'])
}))

test('a seller skipped after a paid pre-check: its cost is in its model\'s total, and the models add up to the run\'s', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const paid = { ...emptyAuditCostSummary(), inputTokens: 300, outputTokens: 40, totalTokens: 340, estimatedCostUsd: 0.004, pricedExchangeCount: 4 }
  // model-a's seller answers its pre-check, then is skipped while it is asked its questions; model-b's is skipped first.
  scenario.firstResult = (model, peerId) => ({
    status: 'SKIPPED', peerId, displayName: null, agentId: null, service: model,
    code: 'policy_rejected', reason: 'refused', outcomeReason: OUTCOME_REASON, source: 'runtime',
    evidencePath: null, evidenceHash: null,
    ...(model === 'model-a' ? { cost: paid } : {}),
  })

  await scenario.run()

  const final = await status(scenario)
  assert.equal(final.skipped, 2)
  assert.deepEqual(final.cost, paid)
  const [manifest] = await runManifests(scenario)
  const byModel = new Map(manifest!.models.map((entry) => [entry.model, entry]))
  assert.deepEqual(byModel.get('model-a')!.cost, paid)
  assert.deepEqual(byModel.get('model-b')!.cost, emptyAuditCostSummary())
  // The persisted summary, which the model's HTML report reads, carries the same total.
  const summary = JSON.parse(await readFile(byModel.get('model-a')!.summaryPath, 'utf8')) as { cost: unknown }
  assert.deepEqual(summary.cost, paid)
}))

test('a waiting build holds no audit slot, and audits stay under the cap', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.maxConcurrentModels = 1
  scenario.snapshots = [snapshot([seller('aa'.repeat(20), ['model-a']), seller('bb'.repeat(20), ['model-b'])])]
  const otherAudited = deferred()
  let active = 0
  let most = 0
  scenario.build = async (model) => { if (model === 'model-a') await otherAudited.promise }
  scenario.audit = async (model) => {
    active += 1
    most = Math.max(most, active)
    await new Promise((resolve) => setTimeout(resolve, 5))
    active -= 1
    if (model === 'model-b') otherAudited.resolve()
  }
  await scenario.run()
  assert.equal(most, 1)
  assert.ok(scenario.log.includes('audited model-a aa'))
}))

test('a failed build stops only its model, and the run is reported as not finished', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.build = async (model) => { if (model === 'model-a') throw new Error('out of reference credit') }

  const outcome = await scenario.run()

  assert.equal(outcome.enrollmentFailures?.get('model-a'), 'out of reference credit')
  assert.ok(outcome.left >= 1)
  assert.ok(!scenario.log.some((entry) => entry.startsWith('audit model-a')))
  assert.ok(scenario.log.includes('audited model-b aa'))
  const [manifest] = await runManifests(scenario)
  assert.deepEqual(manifest!.modelOrder, ['model-b'])
  assert.deepEqual(manifest!.models.map((entry) => entry.model), ['model-b'])
  const final = await status(scenario)
  assert.equal(final.state, 'completed')
  assert.equal(final.modelsTotal, 1)
  assert.equal(final.modelsCompleted, 1)
  assert.equal(final.queuedAudits, 0)
  assert.equal(await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'), null)
}))

test('with no model ready the status is final and no empty manifest is written', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.build = async () => { throw new Error('reference down') }

  const outcome = await scenario.run()

  assert.equal(outcome.enrollmentFailures?.size, 2)
  assert.equal(outcome.left, 2)
  assert.equal(outcome.epochChanged, undefined)
  assert.deepEqual(await runManifests(scenario), [])
  const final = await status(scenario)
  assert.equal(final.state, 'failed')
  assert.ok(final.completedAt)
  assert.equal(final.queuedAudits, 0)
}))

test('an epoch change during a build keeps the audited model and returns epochChanged', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const otherAudited = deferred()
  scenario.build = async (model) => {
    if (model !== 'model-a') return
    await otherAudited.promise
    scenario.window = { ...scenario.window, epoch: '8' }
  }
  scenario.audit = async (model) => { if (model === 'model-b') otherAudited.resolve() }

  const outcome = await scenario.run()

  assert.equal(outcome.epochChanged, '8')
  assert.ok(!scenario.log.some((entry) => entry.startsWith('audit model-a')))
  const [manifest] = await runManifests(scenario)
  assert.deepEqual(manifest!.modelOrder, ['model-b'])
  assert.equal((await status(scenario)).queuedAudits, 0)
}))

test('a lane that waits for its audit slot past the epoch\'s end audits nothing and returns epochChanged', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.maxConcurrentModels = 1
  scenario.snapshots = [snapshot([seller('aa'.repeat(20), ['model-a']), seller('bb'.repeat(20), ['model-b'])])]
  // Both question sets are ready; the first model to take the one audit slot holds it until the epoch ends.
  let first: string | undefined
  scenario.audit = async (model) => {
    first ??= model
    if (model === first) scenario.window = { ...scenario.window, epoch: '8' }
  }

  const outcome = await scenario.run()

  assert.ok(first)
  const audited = scenario.log.filter((entry) => entry.startsWith('audit ')).map((entry) => entry.split(' ')[1])
  assert.deepEqual(audited, [first], scenario.log.join('\n'))
  assert.equal(outcome.epochChanged, '8')
  const waited = first === 'model-a' ? 'model-b' : 'model-a'
  assert.equal(await readAuditWindow(scenario.evidenceDir, EPOCH, waited), null)
  const [manifest] = await runManifests(scenario)
  assert.deepEqual(manifest!.modelOrder, [first])
  assert.equal((await status(scenario)).queuedAudits, 0)
}))

test('an epoch change with nothing audited returns epochChanged and writes no manifest', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.build = async () => {
    scenario.window = { ...scenario.window, epoch: '8' }
    throw new Error('the build failed too')
  }

  const outcome = await scenario.run()

  assert.equal(outcome.epochChanged, '8')
  assert.equal(outcome.left, 0)
  assert.deepEqual(await runManifests(scenario), [])
  assert.equal((await status(scenario)).state, 'failed')
}))

test('--no-enroll never builds; a missing set stops that model, not the run', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.questionSets = new Set(['model-b'])

  const outcome = await scenario.run({ enroll: false })

  assert.ok(!scenario.log.some((entry) => entry.startsWith('build')))
  assert.match(outcome.enrollmentFailures?.get('model-a') ?? '', /no question set for epoch 7 yet/)
  assert.ok(outcome.left >= 1)
  assert.ok(scenario.log.includes('audited model-b aa'))
  const [manifest] = await runManifests(scenario)
  assert.deepEqual(manifest!.modelOrder, ['model-b'])
}))

test('--ignore-pre-run-checks still continues into the audit', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.questionSets = new Set(['model-b'])
  scenario.window = { ...scenario.window, source: 'utc-day' }

  const outcome = await scenario.run({ enroll: false, ignorePreRunChecks: true })

  assert.equal(outcome.enrollmentFailures?.size, 0)
  assert.ok(scenario.log.includes('audited model-a aa'))
  assert.ok(scenario.log.includes('audited model-b aa'))
}))

test('the chain is checked before any build', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.window = { ...scenario.window, source: 'utc-day' }
  await assert.rejects(scenario.run(), /the chain can't be reached/)
  assert.deepEqual(scenario.log, [])
}))

test('a lane plans again from the buyer\'s fresh peers without counting anything twice', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const stays = 'aa'.repeat(20)
  const refused = 'bb'.repeat(20)
  const gone = 'cc'.repeat(20)
  const arrived = 'dd'.repeat(20)
  const before = snapshot([seller(stays, ['model-a']), seller(refused, ['model-a'], ['model-a']), seller(gone, ['model-a'])])
  const after = snapshot([seller(stays, ['model-a']), seller(arrived, ['model-a'])])
  scenario.snapshots = [before, after]
  const proxies = new Map<string, unknown>()
  scenario.audit = async (_model, peerId, context) => { proxies.set(peerId, context.proxy) }

  await scenario.run()

  assert.deepEqual([...proxies.keys()].sort(), [stays, arrived])
  for (const proxy of proxies.values()) assert.equal(proxy, after)
  const final = await status(scenario)
  assert.equal(final.queuedAudits, 0)
  // Both audits end SKIPPED here (`verifyModelTarget` above), and the refused seller left the plan.
  assert.equal(final.skipped, 2)
  assert.equal(final.reasonCounts?.policy_rejected, 2)
  const window = await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a')
  assert.deepEqual(window?.sellers, [stays, arrived])
}))

test('a lane whose sellers left stops without a manifest when no other model ran', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const finished = 'aa'.repeat(20)
  const leaving = 'bb'.repeat(20)
  const finishedSeller = seller(finished, ['model-a', 'model-b'])
  scenario.snapshots = [snapshot([finishedSeller])]
  // A seller that failed waits for its retry, so the next run has nothing to do for it.
  scenario.audit = async () => { throw new Error('seller connection closed') }
  await scenario.run()
  assert.equal((await runManifests(scenario)).length, 1)

  // The second run plans the new seller, which is gone by the time the build ends.
  scenario.log.length = 0
  let reads = 0
  const withLeaving = snapshot([finishedSeller, seller(leaving, ['model-a'])])
  const withoutLeaving = snapshot([finishedSeller])
  fakeHolder.laneFakes.loadBuyerProxySnapshot = (async () => {
    reads += 1
    return reads === 1 ? withLeaving : withoutLeaving
  }) as Fakes[string]
  await rm(join(scenario.evidenceDir, 'epochs', EPOCH, 'windows'), { recursive: true, force: true })

  const outcome = await scenario.run()

  assert.equal(outcome.left, 0)
  assert.equal(outcome.enrollmentFailures?.size, 0)
  assert.equal((await runManifests(scenario)).length, 1)
  const final = await status(scenario)
  assert.equal(final.state, 'completed')
  assert.equal(final.message, 'nothing left to audit')
  assert.equal(final.queuedAudits, 0)
}))

test('a --peer seller gone after the build fails its lanes instead of the run', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const selected = 'aa'.repeat(20)
  scenario.snapshots = [snapshot([seller(selected, ['model-a', 'model-b'])]), snapshot([seller('bb'.repeat(20), ['model-a'])])]

  const outcome = await scenario.run({ peer: selected })

  assert.equal(outcome.enrollmentFailures?.size, 2)
  assert.match(outcome.enrollmentFailures?.get('model-a') ?? '', /not present in the buyer proxy/)
  assert.deepEqual(await runManifests(scenario), [])
  assert.equal((await status(scenario)).state, 'failed')
}))

test('a buyer that stops during one build fails that lane and keeps the audited model', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const otherAudited = deferred()
  scenario.build = async (model) => {
    if (model !== 'model-a') return
    await otherAudited.promise
    fakeHolder.laneFakes.loadBuyerProxySnapshot = (async () => { throw new Error('buyer proxy is not connected') }) as Fakes[string]
  }
  scenario.audit = async (model) => { if (model === 'model-b') otherAudited.resolve() }

  const outcome = await scenario.run()

  assert.equal(outcome.enrollmentFailures?.get('model-a'), 'buyer proxy is not connected')
  const [manifest] = await runManifests(scenario)
  assert.deepEqual(manifest!.modelOrder, ['model-b'])
}))

test('a model that started but wrote no summary stays out of the manifest, and its window stays open', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.brokenModels.add('model-a')

  const outcome = await scenario.run()

  assert.equal(outcome.enrollmentFailures?.get('model-a'), 'disk full for model-a')
  const state = await loadEpochState(scenario.evidenceDir, EPOCH)
  assert.deepEqual(state.manifests[0]!.modelOrder, ['model-b'])
  const window = await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a')
  assert.ok(window)
  assert.equal(window.state, 'open')
  assert.deepEqual(auditWindowSellersLeft(window, state), ['aa'.repeat(20)])
  assert.equal((await status(scenario)).modelsTotal, 1)
}))

const FAILING = 'bb'.repeat(20)
const STILL_LEFT = 'cc'.repeat(20)

/** Runs `body` as if the seller retry spacing had passed. */
async function afterRetrySpacing(body: () => Promise<void>): Promise<void> {
  const realNow = Date.now
  Date.now = () => realNow() + (SELLER_RETRY_SPACING_SECONDS + 60) * 1_000
  try {
    await body()
  } finally {
    Date.now = realNow
  }
}

/** A first run in which the given sellers of model-a fail, leaving each with a retry. */
async function firstRunFails(scenario: Scenario, sellers: string[]): Promise<void> {
  scenario.snapshots = [snapshot(sellers.map((peerId) => seller(peerId, ['model-a'])))]
  scenario.audit = async () => { throw new Error('seller connection closed') }
  await scenario.run()
  scenario.log.length = 0
}

const events = async (scenario: Scenario): Promise<Array<Record<string, string>>> => (
  (await readFile(join(scenario.evidenceDir, 'epochs', EPOCH, 'events.jsonl'), 'utf8')).trim().split('\n')
    .map((line) => JSON.parse(line) as Record<string, string>)
)

test('a seller that stopped listing the model is given up once its retry is due, and the window closes', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  await firstRunFails(scenario, [FAILING])
  await afterRetrySpacing(async () => {
    scenario.snapshots = [snapshot([seller('aa'.repeat(20), ['model-a'])])]

    const outcome = await scenario.run()

    assert.equal(outcome.left, 0)
    assert.deepEqual(scenario.log, [])
    const window = await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a')
    assert.equal(window?.state, 'closed')
    assert.deepEqual(window?.givenUpSellers, [FAILING])
    assert.match(window?.closeReason ?? '', /retry given up for 1 seller/)
    const event = (await events(scenario)).find((entry) => entry.type === 'retry-given-up')
    assert.equal(event?.peerId, FAILING)
    assert.match(event?.reason ?? '', /no longer offers model-a/)
    const cell = (await loadEpochState(scenario.evidenceDir, EPOCH)).cells.get(epochCellKey('model-a', FAILING))
    assert.equal(cell?.state, 'failed')
    assert.equal(cell?.action, 'done')
  })
}))

test('a seller still listed but no longer offering the model is given up, and one that offers it is not', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  await firstRunFails(scenario, [FAILING, STILL_LEFT])
  await afterRetrySpacing(async () => {
    await updateRetryGiveUps({
      evidenceDir: scenario.evidenceDir, epoch: EPOCH, servicesFor: () => ['model-a'],
      peers: [seller(FAILING, ['model-b']), seller(STILL_LEFT, ['model-a'])],
    })
    assert.deepEqual((await readRetryGiveUps(scenario.evidenceDir, EPOCH)).map((entry) => entry.peerId), [FAILING])
  })
}))

test('a seller still listing the model but refused by the run (priced above its cap) is given up, and its window closes', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  await firstRunFails(scenario, [FAILING])
  await afterRetrySpacing(async () => {
    // It raised its price after its first look: the planner skips it, so no run would ever audit it again.
    scenario.snapshots = [snapshot([seller(FAILING, ['model-a'], ['model-a'])])]
    scenario.audit = async () => undefined
    await scenario.run()

    assert.deepEqual(scenario.log, [])
    const [entry, ...rest] = await readRetryGiveUps(scenario.evidenceDir, EPOCH)
    assert.equal(rest.length, 0)
    assert.equal(entry?.peerId, FAILING)
    assert.match(entry!.reason, /a run would skip it: refused/)
    assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'closed')
  })
}))

test('a refused seller\'s give-up is not taken back while it is still refused', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  await firstRunFails(scenario, [FAILING, STILL_LEFT])
  await afterRetrySpacing(async () => {
    // The other seller fails again, so its retry keeps the window open.
    scenario.snapshots = [snapshot([seller(FAILING, ['model-a'], ['model-a']), seller(STILL_LEFT, ['model-a'])])]
    await scenario.run()
    await scenario.run()
    assert.deepEqual((await readRetryGiveUps(scenario.evidenceDir, EPOCH)).map((entry) => entry.peerId), [FAILING])
    assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'open')
    assert.ok(!(await events(scenario)).some((entry) => entry.type === 'retry-restored'))
  })
}))

test('a seller gone before its retry is due keeps the retry and the window', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  await firstRunFails(scenario, [FAILING])
  scenario.snapshots = [snapshot([seller('aa'.repeat(20), ['model-a'])])]

  await scenario.run()

  assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'open')
  assert.equal(await readRetryGiveUps(scenario.evidenceDir, EPOCH).then((entries) => entries.length), 0)
}))

test('a run that can\'t read the buyer\'s peers gives nothing up', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  await firstRunFails(scenario, [FAILING])
  await afterRetrySpacing(async () => {
    fakeHolder.laneFakes.loadBuyerProxySnapshot = (async () => { throw new Error('buyer proxy is not connected') }) as Fakes[string]
    await assert.rejects(scenario.run(), /buyer proxy is not connected/)
    assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'open')
    assert.equal((await readRetryGiveUps(scenario.evidenceDir, EPOCH)).length, 0)
  })
}))

test('a stale peer list gives nothing up', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  await firstRunFails(scenario, [FAILING])
  await afterRetrySpacing(async () => {
    const stale = { ...seller('aa'.repeat(20), ['model-a']), lastSeen: Date.now() - 3_600_000 } as PeerInfo
    await updateRetryGiveUps({ evidenceDir: scenario.evidenceDir, epoch: EPOCH, peers: [stale], servicesFor: () => ['model-a'] })
    assert.equal((await readRetryGiveUps(scenario.evidenceDir, EPOCH)).length, 0)
  })
}))

test('a seller listed again before the window closes is audited as normal', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  await firstRunFails(scenario, [FAILING, STILL_LEFT])
  await afterRetrySpacing(async () => {
    // The other seller fails again, so its retry keeps the window open (and is not due in the next run).
    const failsAgain = seller(STILL_LEFT, ['model-a'])
    scenario.snapshots = [snapshot([failsAgain])]
    await scenario.run()
    assert.equal((await readRetryGiveUps(scenario.evidenceDir, EPOCH)).length, 1)
    assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'open')

    scenario.snapshots = [snapshot([failsAgain, seller(FAILING, ['model-a'])])]
    fakeHolder.laneFakes.loadBuyerProxySnapshot = (async () => scenario.snapshots[0]!) as Fakes[string]
    scenario.audit = async () => undefined
    await scenario.run()

    assert.ok(scenario.log.includes(`audited model-a ${FAILING.slice(0, 2)}`), scenario.log.join('\n'))
    assert.equal((await readRetryGiveUps(scenario.evidenceDir, EPOCH)).length, 0)
    assert.ok((await events(scenario)).some((entry) => entry.type === 'retry-restored'))
  })
}))

test('a seller listed again after the window closed stays given up', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  await firstRunFails(scenario, [FAILING])
  await afterRetrySpacing(async () => {
    scenario.snapshots = [snapshot([seller('aa'.repeat(20), ['model-a'])])]
    await scenario.run()

    fakeHolder.laneFakes.loadBuyerProxySnapshot = (async () => snapshot([seller(FAILING, ['model-a'])])) as Fakes[string]
    const outcome = await scenario.run()

    assert.equal(outcome.left, 0)
    assert.deepEqual(scenario.log, [])
    assert.equal((await readRetryGiveUps(scenario.evidenceDir, EPOCH)).length, 1)
  })
}))

/** Moves the wall clock, which the round's chain clock falls back to here, for the rest of the test. */
function moveClockOnce(seconds: number): () => void {
  let moved = false
  return () => {
    if (moved) return
    moved = true
    const before = Date.now
    Date.now = () => before() + seconds * 1_000
  }
}

const secondsFromNow = (seconds: number): number => Math.floor(Date.now() / 1_000) + seconds
const INTO_LAST_45_MINUTES = 20 * 60

test('a build that ends inside the last 45 minutes opens no window and starts no audit', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.window = { ...scenario.window, endsAt: secondsFromNow(3_600) }
  const moveClock = moveClockOnce(INTO_LAST_45_MINUTES)
  scenario.build = async () => { moveClock() }

  const outcome = await scenario.run()

  assert.ok(!scenario.log.some((entry) => entry.startsWith('audit ')), scenario.log.join('\n'))
  for (const model of ['model-a', 'model-b']) assert.equal(await readAuditWindow(scenario.evidenceDir, EPOCH, model), null)
  // Not a failure, and not work left: the models wait for the next epoch.
  assert.equal(outcome.left, 0)
  assert.equal(outcome.enrollmentFailures?.size, 0)
  assert.equal(process.exitCode, undefined)
  assert.deepEqual(await runManifests(scenario), [])
  const final = await status(scenario)
  assert.equal(final.state, 'completed')
  assert.equal(final.message, 'too late in the epoch to open an audit window')
  assert.equal(final.queuedAudits, 0)
  assert.equal(final.modelsTotal, 0)
}))

test('a late build stops only its model; a model already audited keeps its results', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.window = { ...scenario.window, endsAt: secondsFromNow(3_600) }
  const otherAudited = deferred()
  const moveClock = moveClockOnce(INTO_LAST_45_MINUTES)
  scenario.build = async (model) => {
    if (model !== 'model-a') return
    await otherAudited.promise
    moveClock()
  }
  scenario.audit = async (model) => { if (model === 'model-b') otherAudited.resolve() }

  const outcome = await scenario.run()

  assert.ok(!scenario.log.some((entry) => entry.startsWith('audit model-a')))
  assert.equal(await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'), null)
  assert.equal(outcome.enrollmentFailures?.size, 0)
  const [manifest] = await runManifests(scenario)
  assert.deepEqual(manifest!.modelOrder, ['model-b'])
  const final = await status(scenario)
  assert.equal(final.modelsTotal, 1)
  assert.equal(final.queuedAudits, 0)
}))

test('a model whose window is open keeps finishing past the cutoff', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  await firstRunFails(scenario, [FAILING])
  await afterRetrySpacing(async () => {
    scenario.window = { ...scenario.window, endsAt: secondsFromNow(3_600) }
    scenario.audit = async () => undefined
    scenario.snapshots = [snapshot([seller(FAILING, ['model-a']), seller(STILL_LEFT, ['model-b'])])]
    fakeHolder.laneFakes.loadBuyerProxySnapshot = (async () => scenario.snapshots[0]!) as Fakes[string]
    const moveClock = moveClockOnce(INTO_LAST_45_MINUTES)
    // model-b, which has no window yet, meets the cutoff first; model-a's build ends after that.
    scenario.build = async (model) => {
      if (model === 'model-b') moveClock()
      else await new Promise((resolve) => setTimeout(resolve, 100))
    }

    await scenario.run()

    assert.ok(scenario.log.includes(`audited model-a ${FAILING.slice(0, 2)}`), scenario.log.join('\n'))
    assert.ok(!scenario.log.some((entry) => entry.startsWith('audit model-b')), scenario.log.join('\n'))
    assert.equal(await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-b'), null)
  })
}))

test('a build that ends with time to spare still opens its window and audits', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.window = { ...scenario.window, endsAt: secondsFromNow(3_600) }
  const moveClock = moveClockOnce(10 * 60)
  scenario.build = async () => { moveClock() }

  await scenario.run()

  for (const model of ['model-a', 'model-b']) {
    assert.ok(scenario.log.includes(`audited ${model} aa`), scenario.log.join('\n'))
    assert.ok(await readAuditWindow(scenario.evidenceDir, EPOCH, model))
  }
}))

test('a model that waits for an audit slot past the cutoff opens no window', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.maxConcurrentModels = 1
  scenario.window = { ...scenario.window, endsAt: secondsFromNow(3_600) }
  scenario.snapshots = [snapshot([seller('aa'.repeat(20), ['model-a']), seller('bb'.repeat(20), ['model-b'])])]
  const moveClock = moveClockOnce(INTO_LAST_45_MINUTES)
  scenario.audit = async () => {
    // Long enough for the other lane to be through its build and waiting for this slot.
    await new Promise((resolve) => setTimeout(resolve, 100))
    moveClock()
  }

  const outcome = await scenario.run()

  const audited = scenario.log.filter((entry) => entry.startsWith('audited '))
  assert.equal(audited.length, 1, scenario.log.join('\n'))
  const waited = audited[0]!.includes('model-a') ? 'model-b' : 'model-a'
  assert.equal(await readAuditWindow(scenario.evidenceDir, EPOCH, waited), null)
  assert.equal(outcome.enrollmentFailures?.size, 0)
  assert.equal((await status(scenario)).queuedAudits, 0)
}))

const DAY = 86_400
/** A model-a run with days left in the epoch, on a chain that has `auditedBefore`. */
function awaitingSellers(scenario: Scenario, peers: PeerInfo[], auditedBefore: Scenario['auditedBefore'] = []): void {
  scenario.window = { ...scenario.window, startedAt: nowSeconds - DAY, endsAt: nowSeconds + 6 * DAY }
  scenario.clientAvailable = true
  scenario.auditedBefore = auditedBefore
  scenario.snapshots = [snapshot(peers)]
}
const agent = (id: number, models = ['model-a']) => ({ ...seller(String(id).repeat(40), models), onChainAgentId: id }) as PeerInfo
const windowSellers = async (scenario: Scenario, model = 'model-a') => (await readAuditWindow(scenario.evidenceDir, EPOCH, model))?.sellers.map((peerId) => peerId[0]) ?? null

test('a window opens only once the buyer has found the sellers audited last epoch, and nothing is asked before', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  awaitingSellers(scenario, [agent(1), agent(5, ['model-b'])], [[1, 1], [2, 1], [3, 2], [4, 3]])
  const outcome = await scenario.run()
  assert.equal(await windowSellers(scenario), null)
  assert.ok(!scenario.log.some((entry) => entry.startsWith('audit model-a')), scenario.log.join('\n'))
  assert.ok(scenario.log.includes('audited model-b 55'), 'another model goes on')
  assert.deepEqual([outcome.left, outcome.enrollmentFailures?.size], [0, 0], 'waiting is no failure')

  // Agent 4 was undecided last epoch: nothing waits for it.
  scenario.snapshots = [snapshot([agent(1), agent(2), agent(3)])]
  await scenario.run()
  assert.deepEqual(await windowSellers(scenario), ['1', '2', '3'])
}))

test('sellers that left for good hold a window for three hours', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  awaitingSellers(scenario, [agent(1)], [[1, 1], [2, 1]])
  await scenario.run()
  assert.equal(await windowSellers(scenario), null)
  const now = Date.now
  const later = (seconds: number) => {
    Date.now = () => now() + seconds * 1_000
    scenario.snapshots = [snapshot([agent(1)])]
  }
  later(WINDOW_WAIT_SECONDS - 60)
  await scenario.run()
  assert.equal(await windowSellers(scenario), null)
  later(WINDOW_WAIT_SECONDS + 60)
  await scenario.run()
  assert.deepEqual(await windowSellers(scenario), ['1'])
  assert.ok(scenario.log.includes('audited model-a 11'))
}))

test('a window waits for a fresh peer list, a buyer that has settled and a chain that can be read', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  awaitingSellers(scenario, [agent(1)])
  const wait = async (snapshots: Scenario['snapshots']) => {
    scenario.snapshots = snapshots
    await scenario.run()
    assert.equal(await windowSellers(scenario), null)
  }
  await wait([snapshot([{ ...agent(1), lastSeen: Date.now() - 31 * 60_000 }])])
  await wait([{ ...snapshot([agent(1)]), startedAt: Date.now() - 60_000 }])
  scenario.auditedBefore = new Error('rpc down')
  await wait([snapshot([agent(1)])])
  // The first epoch: the chain has no sellers to wait for.
  scenario.auditedBefore = []
  scenario.snapshots = [{ ...snapshot([agent(1)]), startedAt: Date.now() - 16 * 60_000 }]
  await scenario.run()
  assert.deepEqual(await windowSellers(scenario), ['1'])
}))

test('a window waits for a seller with a billing verdict alone, but not for billing reports that can\'t be read', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  awaitingSellers(scenario, [agent(1)], [[1, 1]])
  scenario.billedBefore = [[1, 1], [2, 2]]
  await scenario.run()
  assert.equal(await windowSellers(scenario), null)
  scenario.billedBefore = new Error('rpc down')
  scenario.snapshots = [snapshot([agent(1)])]
  await scenario.run()
  assert.deepEqual(await windowSellers(scenario), ['1'])
}))

test('no window waits in the last day of the epoch', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  awaitingSellers(scenario, [agent(1)], [[1, 1], [2, 1]])
  scenario.window = { ...scenario.window, endsAt: nowSeconds + DAY - 60 }
  await scenario.run()
  assert.deepEqual(await windowSellers(scenario), ['1'])
}))

test('a model whose window waits still gets its confirmations audited', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  awaitingSellers(scenario, [agent(1), agent(2)], [[1, 1], [2, 1], [3, 1]])
  scenario.confirmations = [{ model: 'model-a', agentId: '2' }]
  await scenario.run({ confirm: true })
  assert.deepEqual(scenario.log.filter((entry) => entry.startsWith('audited')), ['audited model-a 22'])
  assert.equal(await windowSellers(scenario), null)
}))

test('a confirmation is looked up under the spelling the seller offers the model under', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const spelled = 'vendor/model-a'
  scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
  scenario.snapshots = [snapshot([seller('aa'.repeat(20), [spelled, 'vendor/model-b'])])]
  fakeHolder.laneFakes.pendingConfirmations = (() => [{
    model: 'model-a', modelHash: modelHash('model-a'), agentId: 5n, serviceHash: serviceHash(spelled), round: 0,
    waiting: [{ verdict: 'DIFF', reports: 1, required: 2 }], waitingChecks: 0, reporters: [], disputed: false, confirmer: AUDITOR, mine: true,
  }]) as Fakes[string]
  let names: string[] = []
  const targets = fakeHolder.laneFakes.confirmationTargetsByModel as unknown as () => unknown
  fakeHolder.laneFakes.confirmationTargetsByModel = ((_pending: unknown, servicesFor: (model: string) => string[]) => {
    names = servicesFor('model-a')
    return targets()
  }) as unknown as Fakes[string]

  await scenario.run({ confirm: true })

  assert.deepEqual(names, ['model-a', spelled])
}))

test('past the cutoff a model\'s confirmations are still audited, outside any window', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const confirming = 'aa'.repeat(20)
  const other = 'bb'.repeat(20)
  scenario.window = { ...scenario.window, endsAt: secondsFromNow(3_600) }
  scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
  scenario.snapshots = [snapshot([
    { ...seller(confirming, ['model-a']), onChainAgentId: 5 } as PeerInfo,
    seller(other, ['model-a']),
  ])]
  const moveClock = moveClockOnce(INTO_LAST_45_MINUTES)
  scenario.build = async () => { moveClock() }

  const outcome = await scenario.run({ confirm: true })

  assert.ok(scenario.log.includes('audited model-a aa'), scenario.log.join('\n'))
  assert.ok(!scenario.log.includes('audit model-a bb'))
  assert.equal(await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'), null)
  assert.equal(outcome.enrollmentFailures?.size, 0)
  assert.deepEqual((await runManifests(scenario))[0]!.modelOrder, ['model-a'])
}))

test('a question set that can\'t be used is no failure once the model is past the cutoff', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.window = { ...scenario.window, endsAt: secondsFromNow(3_600) }
  scenario.questionSets = new Set()
  const moveClock = moveClockOnce(INTO_LAST_45_MINUTES)
  scenario.build = async () => { moveClock() }

  const outcome = await scenario.run()

  assert.equal(outcome.left, 0)
  assert.equal(outcome.enrollmentFailures?.size, 0)
}))

test('a model whose window is closed is left out of a later run instead of failing as not advertised', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const first = { ...seller('aa'.repeat(20), ['model-a', 'model-b']), onChainAgentId: 5 } as PeerInfo
  scenario.snapshots = [snapshot([first])]
  await scenario.run()
  assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'closed')

  // A later tick has other work: a confirmation on model-b for a seller that was not in its window.
  scenario.log.length = 0
  scenario.confirmations = [{ model: 'model-b', agentId: '6' }]
  scenario.snapshots = [snapshot([first, { ...seller('bb'.repeat(20), ['model-b']), onChainAgentId: 6 } as PeerInfo])]

  const outcome = await scenario.run({ confirm: true })

  assert.ok(scenario.log.includes('audited model-b bb'), scenario.log.join('\n'))
  assert.ok(!scenario.log.some((line) => line.includes('model-a')), scenario.log.join('\n'))
  assert.equal(outcome.failed, false)
  assert.equal((await status(scenario)).failures, 0)
  assert.equal(outcome.left, 0)
}))

test('a confirmation that has to wait an hour is no failed audit of a model nobody advertises', LANE_TIMEOUT, async (t) => {
  // Neither where the auditor has models of its own, nor where the confirmation is all it has.
  for (const otherAuditors of [[], ['3', '4', '5', '6'].map((digit) => `0x${digit.repeat(40)}`)]) {
    await withScenario(async (scenario) => {
      const lines: string[] = []
      t.mock.method(console, 'log', (line: string) => { lines.push(line) })
      scenario.assigned = true
      scenario.otherAuditors = otherAuditors
      scenario.confirmations = [{ model: 'model-c', agentId: '6' }]
      scenario.confirmationsWait = true

      const outcome = await scenario.run({ confirm: true })

      assert.equal(outcome.left, 0)
      assert.notEqual(outcome.failed, true)
      assert.ok(!scenario.log.some((line) => line.includes('model-c')), scenario.log.join('\n'))
      assert.equal(scenario.log.length > 0, otherAuditors.length === 0, 'with several auditors, this one has no model of its own')
      if (otherAuditors.length > 0) assert.match(lines.join('\n'), /Nothing to audit now: this auditor's confirmation on model-c has to wait/)
    })
  }
})

test('a round says whether an audit failed in it, for the command\'s exit code', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.snapshots = [snapshot([seller('aa'.repeat(20), ['model-a'])])]
  scenario.audit = async () => { throw new Error('seller connection closed') }
  assert.equal((await scenario.run()).failed, true)
  assert.equal(process.exitCode, undefined, 'the round does not set the exit code; the last round of the command decides')
}))

test('assigned mode: an auditor removed before the run starts builds nothing and pays nobody', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.assigned = true
  scenario.approved = async () => false
  await assert.rejects(scenario.run(), /was removed as an approved auditor during epoch 7/)
  assert.deepEqual(scenario.log, [])
}))

test('assigned mode: a removal during the run stops the next seller audit, and later models are not audited', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.assigned = true
  scenario.maxConcurrentModels = 1
  scenario.snapshots = [snapshot([seller('aa'.repeat(20), ['model-a']), seller('bb'.repeat(20), ['model-b'])])]
  let approved = true
  scenario.approved = async () => approved
  const realNow = Date.now
  scenario.audit = async (model) => {
    if (model !== 'model-a') return
    // The owner removes the auditor while model-a is audited; the gate reads it again after its minute.
    approved = false
    Date.now = () => realNow() + 120_000
  }
  await scenario.run()
  const audited = scenario.log.filter((line) => line.startsWith('audit '))
  assert.equal(audited.length, 1, scenario.log.join('\n'))
  assert.ok(scenario.approvalReads >= 2, `approval read ${scenario.approvalReads} times`)
}))

const FIXTURE_QUERY_PROFILE = createReferenceQueryProfile({ upstreamModel: 'vendor/model-a' })
const FIXTURE_QUERY_PROFILE_HASH = queryProfileHash(FIXTURE_QUERY_PROFILE)

/** A first audit of 100 questions with 22 wrong at 10% self-error: a close call (0.005 <= p < 0.20). */
function closeCallResult(model: string, peerId: string): Record<string, unknown> {
  const verdict = computeKbfVerdict({
    selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8,
    targetMatchVector: Array.from({ length: 100 }, (_, index) => index < 22 ? 0 : 1),
  })
  return {
    peerId, displayName: null, agentId: '7', service: model, status: verdict.verdict,
    auditId: `audit-${model}-${peerId}`, parsedProbeCount: 100, probeCount: 100,
    correctProbeCount: 78, incorrectProbeCount: 22, correctRate: 0.78, requestCount: 10,
    cost: emptyAuditCostSummary(),
    evidencePath: join(tmpdir(), `first-audit-${model}-${peerId.slice(0, 8)}.json`), evidenceHash: `0x${'ab'.repeat(32)}`,
    stats: { ...verdict.stats, selfCoverage: 1 }, responseAuthVerified: true, outcomeReason: null,
    // As a real summary: its earliest request, here the (faked) time it was audited.
    firstRequestAt: Math.floor(Date.now() / 1_000),
  }
}

/** An assigned run whose one first audit is a close call, with the auditor removed during that audit. */
async function removeDuringCloseCall(scenario: Scenario): Promise<void> {
  scenario.assigned = true
  scenario.snapshots = [snapshot([seller('aa'.repeat(20), ['model-a'])])]
  let approved = true
  scenario.approved = async () => approved
  const realNow = Date.now
  scenario.firstResult = closeCallResult
  scenario.audit = async () => {
    // The owner removes the auditor during the first audit; the gate reads it again after its minute.
    approved = false
    Date.now = () => realNow() + 120_000
  }
  await scenario.run()
}

test('assigned mode: a removal during a close call\'s first audit starts no extension, and the close call stays pending', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  await removeDuringCloseCall(scenario)
  assert.deepEqual(scenario.log.filter((line) => line.startsWith('audit ')), ['audit model-a aa'], scenario.log.join('\n'))
  assert.ok(scenario.approvalReads >= 2, `approval read ${scenario.approvalReads} times`)
  const files = await readdir(scenario.evidenceDir, { recursive: true })
  const summaryFile = files.find((file) => file.includes('model-a') && file.endsWith('summary.json'))
  assert.ok(summaryFile, files.join('\n'))
  const summary = JSON.parse(await readFile(join(scenario.evidenceDir, summaryFile), 'utf8')) as {
    results: Array<{ peerId: string; extensionPending?: { reason: string }; extension?: unknown }>
  }
  assert.equal(summary.results.length, 1)
  assert.ok(summary.results[0]!.extensionPending, JSON.stringify(summary.results[0]))
  assert.equal(summary.results[0]!.extension, undefined)
  assert.deepEqual(scenario.voided, [])
}))

test('assigned mode: a removal during a close call\'s first audit writes no extra-set reservation', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  await removeDuringCloseCall(scenario)
  assert.deepEqual(scenario.extensionReservations, [])
}))

test('assigned mode: a removal while a seller task waits for the seller\'s slot starts no audit of it', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  // One seller offers both models, so model-b's task waits for model-a's audit of that seller.
  scenario.assigned = true
  let approved = true
  scenario.approved = async () => approved
  const realNow = Date.now
  const auditingA = deferred()
  scenario.build = async (model) => { if (model === 'model-b') await auditingA.promise }
  scenario.audit = async (model) => {
    if (model !== 'model-a') return
    auditingA.resolve()
    // Wait until model-b's lane has started: its seller task has then passed the check before the slot.
    const laneStarted = async () => (await events(scenario).catch(() => []))
      .some((event) => event.type === 'model-started' && event.model === 'model-b')
    while (!(await laneStarted())) await new Promise((resolve) => setTimeout(resolve, 5))
    await new Promise((resolve) => setTimeout(resolve, 50))
    approved = false
    Date.now = () => realNow() + 120_000
  }
  await scenario.run()
  assert.deepEqual(scenario.log.filter((line) => line.startsWith('audit ')), ['audit model-a aa'], scenario.log.join('\n'))
  const final = await status(scenario)
  assert.equal(final.failures, 0)
  assert.equal(final.queuedAudits, 0)
}))

test('a close call\'s extra set is reserved for the reference its first audit was asked', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.snapshots = [snapshot([seller('aa'.repeat(20), ['model-a'])])]
  scenario.firstResult = closeCallResult
  await scenario.run()
  assert.deepEqual(scenario.extensionFirstReferenceIds, ['first-reference:first-audit-model-a-aaaaaaaa.json'])
}))

test('a close call asked on a set a submit has since published is finished: no build, no audit, and given up for good', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  // A targeted run opens no audit window, like a confirmation: its close call's extra set can't run.
  const peer = 'aa'.repeat(20)
  scenario.snapshots = [snapshot([seller(peer, ['model-a'])])]
  scenario.firstResult = closeCallResult
  await scenario.run({ peer })
  assert.deepEqual(scenario.log.filter((line) => line.startsWith('audit ')), ['audit model-a aa', 'audit model-a aa extension'])
  // A submit then publishes the set its first audit was asked.
  scenario.retiredReferenceIds.add('first-reference:first-audit-model-a-aaaaaaaa.json')
  scenario.log.length = 0
  scenario.extensionReservations.length = 0
  await scenario.run({ peer })
  assert.deepEqual(scenario.log.filter((line) => /^(build|audit) /.test(line)), [], scenario.log.join('\n'))
  assert.deepEqual(scenario.extensionReservations, [])
  const giveUps = await readRetryGiveUps(scenario.evidenceDir, EPOCH)
  assert.deepEqual(giveUps.map((entry) => [entry.model, entry.extraQuestionsPublished]), [['model-a', true]])
}))

test('a confirmation close call asked on a set a submit has since published is audited again from the start, up to its attempt limit', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const peer = 'aa'.repeat(20)
  scenario.snapshots = [snapshot([{ ...seller(peer, ['model-a']), onChainAgentId: 5 } as PeerInfo])]
  scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
  scenario.confirmationsWaitOnDiff = true
  scenario.firstResult = closeCallResult
  const run = () => scenario.run({ peer, confirm: true })
  const audits = () => scenario.log.filter((line) => line.startsWith('audit '))
  // Run 1: the confirmation is a close call, and its extra set can't run.
  await run()
  assert.deepEqual(audits(), ['audit model-a aa', 'audit model-a aa extension'])
  // A submit then publishes the set its first audit was asked. In this test every attempt ends as such a
  // close call again, so it shows what bounds the re-audits.
  scenario.retiredReferenceIds.add('first-reference:first-audit-model-a-aaaaaaaa.json')
  scenario.reservation = () => ({ reference: {}, retired: true })
  const realNow = Date.now
  for (const attempt of [2, 3, 4]) {
    scenario.log.length = 0
    scenario.extensionReservations.length = 0
    Date.now = () => realNow() + attempt * (CONFIRMATION_RECHECK_SPACING_SECONDS + 60) * 1_000
    await run()
    if (attempt <= CONFIRMATION_ATTEMPTS) {
      // A new first audit on the current set: not resumed, no extra set of the published one.
      assert.deepEqual(audits(), ['audit model-a aa', 'audit model-a aa extension'], `attempt ${attempt}: ${scenario.log.join('\n')}`)
    } else {
      assert.deepEqual(audits(), [], `after ${CONFIRMATION_ATTEMPTS} attempts nothing more is audited: ${scenario.log.join('\n')}`)
    }
  }
  const cell = (await loadEpochState(scenario.evidenceDir, EPOCH)).cells.get(epochCellKey('model-a', peer))!
  assert.equal(cell.attempts, CONFIRMATION_ATTEMPTS)
  assert.equal(cell.action, 'done')
  assert.equal(cell.state, 'undetermined')
  assert.match(cell.result?.outcomeReason?.summary ?? '', /extra questions were published before they could be asked/)
  assert.equal(cell.givenUp, undefined, 'never given up as a finished close call')
}))

test('a confirmation close call carried pending through later runs is one attempt: once its set is published it still gets fresh audits up to the limit', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const peer = 'aa'.repeat(20)
  scenario.snapshots = [snapshot([{ ...seller(peer, ['model-a']), onChainAgentId: 5 } as PeerInfo])]
  scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
  scenario.confirmationsWaitOnDiff = true
  scenario.firstResult = closeCallResult
  const realNow = Date.now
  let minutes = 0
  const run = async () => {
    scenario.log.length = 0
    minutes += 11
    Date.now = () => realNow() + minutes * 60_000
    const printed: string[] = []
    const quiet = console.log
    console.log = (...args: unknown[]) => { printed.push(args.join(' ')) }
    try {
      await scenario.run({ peer, confirm: true })
    } finally {
      console.log = quiet
    }
    return { audits: scenario.log.filter((line) => line.startsWith('audit ')), printed }
  }
  assert.deepEqual((await run()).audits, ['audit model-a aa', 'audit model-a aa extension'])
  // Two more runs carry the close call on, and its extra set fails again each time.
  for (let carry = 0; carry < 2; carry += 1) assert.deepEqual((await run()).audits, ['audit model-a aa extension'])
  let cell = (await loadEpochState(scenario.evidenceDir, EPOCH)).cells.get(epochCellKey('model-a', peer))!
  assert.equal(cell.attempts, 1, 'one audit so far, written into three summaries')
  // A submit then publishes its set: the seller still gets a fresh audit, attempt 2.
  scenario.retiredReferenceIds.add('first-reference:first-audit-model-a-aaaaaaaa.json')
  const afterRetire = await run()
  assert.ok(afterRetire.printed.some((line) => /audited again on new questions \(attempt 1 of 2 used\)/.test(line)), afterRetire.printed.join('\n'))
  assert.deepEqual(afterRetire.audits, ['audit model-a aa', 'audit model-a aa extension'])
  assert.deepEqual((await run()).audits, [])
  cell = (await loadEpochState(scenario.evidenceDir, EPOCH)).cells.get(epochCellKey('model-a', peer))!
  assert.equal(cell.attempts, CONFIRMATION_ATTEMPTS)
  assert.equal(cell.action, 'done')
}))

/** A finished confirmation's result: every check passed on the repeat. */
const passedConfirmation = (model: string, peerId: string): Record<string, unknown> => {
  const verdict = computeKbfVerdict({
    selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8, targetMatchVector: Array.from({ length: 100 }, (_, index) => (index < 10 ? 0 : 1)),
  })
  assert.equal(verdict.verdict, 'SAME')
  return {
    ...closeCallResult(model, peerId), status: 'SAME', correctProbeCount: 90, incorrectProbeCount: 10, correctRate: 0.9,
    stats: { ...verdict.stats, selfCoverage: 1 }, tokenizerMismatch: { outcome: 'clean', reason: null },
  }
}

test('a seller waiting on a KBF V2 and a billing confirmation is audited once for both, and its answer holds once one of them is settled', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const peer = 'aa'.repeat(20)
  const [kbfAt, billingAt] = [nowSeconds - 10_800, nowSeconds - 7_200]
  scenario.snapshots = [snapshot([{ ...seller(peer, ['model-a']), onChainAgentId: 5 } as PeerInfo])]
  scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
  scenario.confirmationsWaitOnDiff = true
  scenario.firstReportedAt = kbfAt
  scenario.billingWaits = { firstChecks: ['input-overhead'], firstReportedAt: billingAt }
  scenario.firstResult = passedConfirmation
  await scenario.run({ peer, confirm: true })
  assert.equal(scenario.confirmed.length, 1, scenario.log.join('\n'))
  // Both contracts' checks, as of the later of the two reports, so the material is fresh for each.
  assert.deepEqual([scenario.confirmed[0]!.service, [...scenario.confirmed[0]!.checks].sort(), scenario.confirmed[0]!.reportedAt], ['model-a', ['input-overhead', 'kbf'], billingAt])
}))

test('an integrity contract the owner took out asks for no confirmation, and an auditor of its role alone pays nobody', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const peer = 'aa'.repeat(20)
  const [kbfAt, billingAt] = [nowSeconds - 10_800, nowSeconds - 7_200]
  scenario.snapshots = [snapshot([{ ...seller(peer, ['model-a']), onChainAgentId: 5 } as PeerInfo])]
  scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
  scenario.confirmationsWaitOnDiff = true
  scenario.firstReportedAt = kbfAt
  scenario.billingWaits = { firstChecks: ['input-overhead'], firstReportedAt: billingAt }
  scenario.billingDetached = true
  scenario.firstResult = passedConfirmation
  await scenario.run({ peer, confirm: true })
  assert.deepEqual(scenario.confirmed, [{ service: 'model-a', checks: ['kbf'], reportedAt: kbfAt }], 'KBF V2 goes on with its own report')
  // The integrity role (4) alone: while the contract is out, the assigned run stops before anything is built or paid.
  scenario.log.length = 0
  scenario.assigned = true
  scenario.roles = [4]
  await assert.rejects(scenario.run(), /not an approved auditor|was taken out/)
  assert.deepEqual(scenario.log, [])
}))

test('a KBF V2 confirmation already made never keeps the same seller\'s billing confirmation on another service waiting', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const peer = 'aa'.repeat(20)
  const [kbfAt, billingAt] = [nowSeconds - 10_800, nowSeconds - 7_200]
  scenario.snapshots = [snapshot([{ ...seller(peer, ['model-a', 'model-a-fast']), onChainAgentId: 5 } as PeerInfo])]
  scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
  scenario.confirmationsWaitOnDiff = true
  scenario.firstReportedAt = kbfAt
  scenario.billingWaits = { service: 'model-a-fast', firstChecks: ['input-overhead'], firstReportedAt: billingAt }
  scenario.firstResult = passedConfirmation
  await scenario.run({ peer, confirm: true })
  assert.deepEqual(scenario.confirmed, [{ service: 'model-a', checks: ['kbf'], reportedAt: kbfAt }])
  // The KBF V2 report still waits on chain (its answer is held, or not mined yet); the next run takes the billing one.
  scenario.confirmed.length = 0
  await scenario.run({ peer, confirm: true })
  assert.deepEqual(scenario.confirmed, [{ service: 'model-a-fast', checks: ['input-overhead'], reportedAt: billingAt }], scenario.log.join('\n'))
}))

test('a confirmation is never offered a first look\'s attempt: it is a new audit on its own reservation, and the first look\'s is kept', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const peer = 'aa'.repeat(20)
  scenario.snapshots = [snapshot([{ ...seller(peer, ['model-a']), onChainAgentId: 5 } as PeerInfo])]
  // Run 1, a first look: the seller's connection breaks; its UNDETERMINED would be resumed later this epoch.
  scenario.firstResult = (model, peerId) => ({
    ...closeCallResult(model, peerId), status: 'UNDETERMINED', responseAuthVerified: false,
    outcomeReason: { code: 'transport_error', summary: 'connection reset', retryable: true, source: 'transport', affectedBatchCount: 1, totalBatchCount: 10, nextAction: 'retry later' },
  })
  await scenario.run({ peer })
  scenario.log.length = 0
  // Run 2: a DIFF now waits for this auditor to confirm. The first look's set was asked of the seller already.
  const realNow = Date.now
  Date.now = () => realNow() + (SELLER_RETRY_SPACING_SECONDS + 60) * 1_000
  scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
  scenario.confirmationsWaitOnDiff = true
  scenario.reservation = () => ({ reference: { referenceId: 'first-reference:first-audit-model-a-aaaaaaaa.json', queryProfile: FIXTURE_QUERY_PROFILE, probes: [{ id: 'p1' }] }, retired: false })
  scenario.reservationLog.length = 0
  scenario.log.length = 0
  await scenario.run({ peer, confirm: true })
  const audits = scenario.log.filter((line) => line.startsWith('audit '))
  assert.ok(audits.length > 0 && audits.every((line) => !line.endsWith(' resume')), scenario.log.join('\n'))
  // What happens: retry material is picked by the report it was made for, so the first look's attempt is not offered.
  // The confirmation reserves its own audit on the epoch's one shared set (the same questions, asked in full), and
  // the first look's reservation is not voided: it stays the first look's.
  assert.deepEqual(scenario.reservationLog, [`reserve audit-model-a-${peer}-2 reference-model-a`])
  assert.deepEqual(scenario.voided, [])
}))

test('a retry whose set a submit published after the plan is not resumed: a new audit on the current set, the old reservation voided', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const peer = 'aa'.repeat(20)
  scenario.snapshots = [snapshot([seller(peer, ['model-a'])])]
  // Run 1: the seller's connection breaks; its UNDETERMINED is retried later this epoch.
  scenario.firstResult = (model, peerId) => ({
    ...closeCallResult(model, peerId), status: 'UNDETERMINED', responseAuthVerified: false,
    outcomeReason: { code: 'transport_error', summary: 'connection reset', retryable: true, source: 'transport', affectedBatchCount: 1, totalBatchCount: 10, nextAction: 'retry later' },
  })
  await scenario.run()
  scenario.log.length = 0
  // Run 2, once the retry is due: its plan resumes the partial audit; by the seller's turn the set is published.
  const realNow = Date.now
  Date.now = () => realNow() + (SELLER_RETRY_SPACING_SECONDS + 60) * 1_000
  const reference = { referenceId: 'first-reference:first-audit-model-a-aaaaaaaa.json', queryProfile: FIXTURE_QUERY_PROFILE, probes: [{ id: 'p1' }] }
  scenario.reservation = (call) => ({ reference, retired: call > 0 })
  await scenario.run()
  assert.equal(scenario.reservationReads, 2, 'read by the plan and again at the seller\'s turn')
  assert.deepEqual(scenario.log.filter((line) => line.startsWith('audit ')), ['audit model-a aa'], scenario.log.join('\n'))
  assert.deepEqual(scenario.voided, [`audit-model-a-${peer}-1`])
}))

test('assigned mode: an approval that cannot be read never stops a run', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.assigned = true
  scenario.approved = async () => { throw new Error('rpc down') }
  await scenario.run()
  assert.ok(scenario.log.includes('audited model-a aa'), scenario.log.join('\n'))
  assert.ok(scenario.log.includes('audited model-b aa'), scenario.log.join('\n'))
}))

test('a seller whose DIFF was recorded last epoch is held: not audited, while the other seller is', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.clientAvailable = true
  scenario.snapshots = [snapshot([
    { ...seller('aa'.repeat(20), ['model-a']), onChainAgentId: 5 } as PeerInfo,
    { ...seller('bb'.repeat(20), ['model-a']), onChainAgentId: 6 } as PeerInfo,
  ])]
  scenario.recordedDiffs.set(5, BigInt(EPOCH) - 1n)
  // A DIFF recorded this epoch is the third-opinion rule's, not the hold's.
  scenario.recordedDiffs.set(6, BigInt(EPOCH))
  await scenario.run()
  assert.ok(scenario.log.includes('audited model-a bb'), scenario.log.join('\n'))
  assert.ok(!scenario.log.some((line) => line.endsWith('model-a aa')), scenario.log.join('\n'))
}))

test('a held seller is still audited to confirm another auditor\'s repeat DIFF; a held seller with no confirmation is not', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.clientAvailable = true
  scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
  scenario.confirmationsWaitOnDiff = true
  scenario.snapshots = [snapshot([
    { ...seller('aa'.repeat(20), ['model-a']), onChainAgentId: 5 } as PeerInfo,
    { ...seller('bb'.repeat(20), ['model-a']), onChainAgentId: 6 } as PeerInfo,
  ])]
  scenario.recordedDiffs.set(5, BigInt(EPOCH) - 1n)
  scenario.recordedDiffs.set(6, BigInt(EPOCH) - 1n)
  await scenario.run({ confirm: true })
  assert.ok(scenario.log.includes('audited model-a aa'), scenario.log.join('\n'))
  assert.ok(!scenario.log.some((line) => line.endsWith('model-a bb')), scenario.log.join('\n'))
}))

/** Sellers aa to dd: agents 5 and 6 are this auditor's (its key's, its sibling key's), 7 another operator's, 8 has no known owner. */
function withOwnSellers(scenario: Scenario): void {
  const [payout, sibling, other] = ['8', '4', '9'].map((digit) => '0x' + digit.repeat(40)) as [string, string, string]
  scenario.clientAvailable = true
  scenario.payouts = new Map([[AUDITOR, payout], [sibling, payout]])
  scenario.agentOwners = new Map([[5, AUDITOR], [6, sibling], [7, other]])
  scenario.snapshots = [snapshot(['aa', 'bb', 'cc', 'dd'].map((byte, index) => (
    { ...seller(byte.repeat(20), ['model-a']), onChainAgentId: 5 + index } as PeerInfo
  )))]
}

test('a seller of this auditor\'s own operator is not audited or paid: the contract would leave its result out', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  withOwnSellers(scenario)
  await scenario.run()
  assert.deepEqual(scenario.log.filter((line) => line.startsWith('audited')).sort(), ['audited model-a cc', 'audited model-a dd'])
  const window = await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a')
  assert.deepEqual([...window!.sellers].sort(), ['cc'.repeat(20), 'dd'.repeat(20)], 'the window does not wait for them')
}))

test('a run whose only seller is the operator\'s own builds no questions, pays nobody and is no failure', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  withOwnSellers(scenario)
  const outcome = await scenario.run({ peer: 'bb'.repeat(20) })
  assert.deepEqual([scenario.log, outcome.left, outcome.failed ?? false], [[], 0, false])
}))

test('a confirmation on the operator\'s own seller is not audited either', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  withOwnSellers(scenario)
  scenario.confirmations = [{ model: 'model-a', agentId: '6' }]
  scenario.confirmationsWaitOnDiff = true
  await scenario.run({ confirm: true })
  assert.ok(!scenario.log.some((line) => line.endsWith('model-a bb')), scenario.log.join('\n'))
}))

test('one owner read that fails stops its model alone: nobody of it is paid, and the next try reads again', LANE_TIMEOUT, async () => {
  for (const failure of [new Error('request timeout'), NODE_ERROR]) {
    await withScenario(async (scenario) => {
      withOwnSellers(scenario)
      const sibling = scenario.agentOwners.get(6)!
      scenario.agentOwners.set(6, failure)
      scenario.snapshots = [{ ...scenario.snapshots[0]!, peers: [
        ...scenario.snapshots[0]!.peers, { ...seller('ee'.repeat(20), ['model-b']), onChainAgentId: 7 } as PeerInfo,
      ] }]
      const outcome = await scenario.run()
      assert.deepEqual(scenario.log.filter((line) => line.startsWith('audited')), ['audited model-b ee'], scenario.log.join('\n'))
      assert.deepEqual([outcome.left, [...outcome.enrollmentFailures!.keys()], outcome.failed], [1, ['model-a'], false])
      assert.match(outcome.enrollmentFailures!.get('model-a')!, /could not read whether model-a's sellers are this auditor's own \(could not read who owns agent 6: /)
      // model-b is finished now, and that is not reported as nothing left.
      const again = await scenario.run()
      assert.deepEqual([again.left, [...again.enrollmentFailures!.keys()]], [1, ['model-a']])
      scenario.log.length = 0
      scenario.agentOwners.set(6, sibling)
      await scenario.run()
      assert.deepEqual(scenario.log.filter((line) => line.startsWith('audited')).sort(), ['audited model-a cc', 'audited model-a dd'])
    })
  }
})

test('when the payouts cannot be read, no seller is audited', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  withOwnSellers(scenario)
  scenario.payouts.get = () => { throw new Error('rpc down') }
  const unread = /could not read whether model-a's sellers are this auditor's own \(rpc down\), so they were not audited/
  const outcome = await scenario.run()
  assert.match(outcome.enrollmentFailures?.get('model-a') ?? '', unread)
  assert.ok(!scenario.log.some((line) => line.includes('model-a')), scenario.log.join('\n'))
  // With no other model there is nothing to run at all.
  scenario.log.length = 0
  await assert.rejects(scenario.run({ peer: 'aa'.repeat(20) }), unread)
  assert.deepEqual(scenario.log, [])
}))

test('a seller is audited again two epochs after its DIFF, once the hold is over', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.clientAvailable = true
  scenario.snapshots = [snapshot([{ ...seller('aa'.repeat(20), ['model-a']), onChainAgentId: 5 } as PeerInfo])]
  scenario.recordedDiffs.set(5, BigInt(EPOCH) - 2n)
  await scenario.run()
  assert.ok(scenario.log.includes('audited model-a aa'), scenario.log.join('\n'))
}))

test('--all never asks for the approval: an unapproved auditor can try an audit', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.clientAvailable = true
  scenario.approved = async () => false
  await scenario.run()
  assert.equal(scenario.approvalReads, 0)
  assert.ok(scenario.log.includes('audited model-a aa'), scenario.log.join('\n'))
}))

test('the command\'s exit code: a failure in round 1 that round 2 finishes is 0, a failure in the last round is 1', async () => {
  const { runCommandExitCode, runVerifierRounds } = await import('./run.js')
  const quiet = () => undefined
  const rounds = (...outcomes: VerifierRoundOutcome[]) => (round: number) => Promise.resolve(outcomes[round - 1]!)
  const finishedLater = await runVerifierRounds(3, rounds(
    { left: 1, secondsLeftInEpoch: 86_400, failed: true, enrollmentFailures: new Map() },
    { left: 0, secondsLeftInEpoch: 86_400, failed: false, enrollmentFailures: new Map() },
  ), quiet)
  assert.equal(runCommandExitCode(finishedLater), 0)
  const failedLast = await runVerifierRounds(2, rounds(
    { left: 1, secondsLeftInEpoch: 86_400, failed: false, enrollmentFailures: new Map() },
    { left: 1, secondsLeftInEpoch: 86_400, failed: true, enrollmentFailures: new Map() },
  ), quiet)
  assert.equal(runCommandExitCode(failedLast), 1)
  assert.equal(runCommandExitCode({ failed: false, enrollmentFailures: new Map([['model-a', 'out of credit']]) }), 1)
  assert.equal(runCommandExitCode(null), 0)
})

test('--fresh does not reopen a closed window: its questions may be public, and the run says so', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.snapshots = [snapshot([{ ...seller('aa'.repeat(20), ['model-a']), onChainAgentId: 5 } as PeerInfo])]
  await scenario.run()
  assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'closed')

  scenario.log.length = 0
  const printed: string[] = []
  const quiet = console.log
  console.log = (...args: unknown[]) => { printed.push(args.join(' ')) }
  try {
    await scenario.run({ fresh: true })
  } finally {
    console.log = quiet
  }
  assert.ok(!scenario.log.some((line) => line.startsWith('audit model-a')), scenario.log.join('\n'))
  assert.ok(printed.some((line) => /model-a: --fresh does not audit it again: its audit window closed earlier this epoch/.test(line)), printed.join('\n'))
}))

test('a waiting extra set answers a report only for a confirmation of that report fresh for it; otherwise a new audit', LANE_TIMEOUT, async () => {
  const peer = 'aa'.repeat(20)
  const now = Math.floor(Date.now() / 1_000)
  // [the first set's earliest request, a report waits, its time in the second run, what the second run asks]
  const cases: Array<[string, number | null, boolean, number, string[], number?]> = [
    ['fresh, same report', now, true, now - 7_200, ['audit model-a aa extension']],
    ['stale for the report', now - 7_200, true, now - 7_200, ['audit model-a aa', 'audit model-a aa extension']],
    ['no time', null, true, now - 7_200, ['audit model-a aa', 'audit model-a aa extension']],
    ['another report now', now, true, now - 3_600 * 3, ['audit model-a aa', 'audit model-a aa extension']],
    // The first set is fresh, but an extra set already pooled with it is from before the cutoff.
    ['stale second set', now, true, now - 7_200, ['audit model-a aa', 'audit model-a aa extension'], now - 7_200],
  ]
  for (const [label, firstRequestAt, waits, laterReportedAt, expected, pooledAt] of cases) {
    await withScenario(async (scenario) => {
      scenario.snapshots = [snapshot([{ ...seller(peer, ['model-a']), onChainAgentId: 5 } as PeerInfo])]
      scenario.confirmations = waits ? [{ model: 'model-a', agentId: '5' }] : []
      scenario.confirmationsWaitOnDiff = waits
      scenario.firstReportedAt = now - 7_200
      scenario.firstResult = (model, peerId) => {
        const { firstRequestAt: _time, ...rest } = closeCallResult(model, peerId)
        // A first extra set already pooled, still a close call, so a second extra set is waited for.
        const pooled = pooledAt === undefined ? {} : {
          extension: {
            rule: 'kbf-extension-v2', auditId: 'pooled-set', status: 'UNDETERMINED', referenceId: 'ref-2', probeCount: 100, parsedProbeCount: 100,
            correctProbeCount: 78, responseAuthVerified: true, stats: rest['stats'], cost: emptyAuditCostSummary(), evidencePath: '/x', evidenceHash: '0x01',
            firstLook: { status: 'UNDETERMINED', pValue: 0.04 }, firstRequestAt: pooledAt,
            pooled: { selfHamming: 60, selfTotal: 600, targetHamming: 44, targetTotal: 200, pValueBinomial: 0.04, verdict: 'UNDETERMINED', verdictReason: null, extendNext: true },
          },
        }
        return firstRequestAt === null ? { ...rest, ...pooled } : { ...rest, ...pooled, firstRequestAt }
      }
      await scenario.run({ peer, confirm: true })
      scenario.log.length = 0
      scenario.firstReportedAt = laterReportedAt
      await scenario.run({ peer, confirm: true })
      assert.deepEqual(scenario.log.filter((line) => line.startsWith('audit ')), expected, label)
    })
  }
  // With no report waiting, a first look's close call keeps its extra set whatever its time.
  await withScenario(async (scenario) => {
    scenario.snapshots = [snapshot([seller(peer, ['model-a'])])]
    scenario.firstResult = (model, peerId) => ({ ...closeCallResult(model, peerId), firstRequestAt: now - 86_400 })
    await scenario.run()
    scenario.log.length = 0
    await scenario.run()
    assert.deepEqual(scenario.log.filter((line) => line.startsWith('audit ')), ['audit model-a aa extension'])
  })
})

/**
 * Reports A, B, A for one seller: each report is planned by its own cell (result, attempts and spacing), first looks
 * apart. One scenario per point, each a few runs with the clock moved on between them.
 */
test('a FLIPS that cannot run is the auditor\'s failure: retried on the auditor\'s attempts, and on the last one no result, so the seller ends SAME', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const peer = 'aa'.repeat(20)
  scenario.snapshots = [snapshot([seller(peer, ['model-a'])])]
  const same = (model: string, peerId: string) => {
    const verdict = computeKbfVerdict({ selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8, targetMatchVector: Array.from({ length: 100 }, () => 1) })
    return { ...closeCallResult(model, peerId), status: verdict.verdict, stats: { ...verdict.stats, selfCoverage: 1 }, correctProbeCount: 100, incorrectProbeCount: 0, correctRate: 1 }
  }
  scenario.firstResult = same
  // The FLIPS reference is down on every attempt: where FLIPS counts the audit fails with the auditor's text, unless the
  // run marked it the auditor's last attempt, where FLIPS has no result and the questions' SAME stands.
  scenario.audit = async () => {
    if (!scenario.lastAuditorAttempts.at(-1)) throw new Error(`${FLIPS_AUDITOR_FAILURE}: reference down`)
  }
  const realNow = Date.now
  const step = SELLER_RETRY_SPACING_SECONDS + 60
  const cell = async () => (await loadEpochState(scenario.evidenceDir, EPOCH)).ordinaryCells?.get(epochCellKey('model-a', peer))
  for (const index of [0, 1, 2]) {
    Date.now = () => realNow() + index * step * 1_000
    try {
      await scenario.run()
    } finally {
      Date.now = realNow
    }
    if (index < 2) {
      const failed = await cell()
      // Blamed on the auditor: never one of the seller's attempts.
      assert.deepEqual([failed?.state, failed?.blame, failed?.attempts, failed?.auditorAttempts, failed?.action], ['failed', 'auditor', 0, index + 1, 'retry'])
    }
  }
  assert.deepEqual(scenario.lastAuditorAttempts, [false, false, true])
  const done = await cell()
  assert.deepEqual([done?.state, done?.action], ['same', 'done'], 'the seller ends SAME')
}))

test('a confirmation of FLIPS whose reference is not whole is not started: the auditor\'s attempt, never done, holding no window; it runs without FLIPS on the last attempt only when the report names another test', LANE_TIMEOUT, async () => {
  const peer = 'aa'.repeat(20)
  const ordinary = 'bb'.repeat(20)
  const now = Math.floor(Date.now() / 1_000)
  const step = Math.max(CONFIRMATION_RECHECK_SPACING_SECONDS, SELLER_RETRY_SPACING_SECONDS) + 60
  const same = (model: string, peerId: string) => {
    const verdict = computeKbfVerdict({ selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8, targetMatchVector: Array.from({ length: 100 }, () => 1) })
    return { ...closeCallResult(model, peerId), status: verdict.verdict, stats: { ...verdict.stats, selfCoverage: 1 }, correctProbeCount: 100, incorrectProbeCount: 0, correctRate: 1 }
  }
  type Cell = Awaited<ReturnType<typeof loadEpochState>>['ordinaryCells'] extends Map<string, infer C> | undefined ? C | undefined : never
  const scenarioFor = async (checks: string[]): Promise<Cell[]> => {
   const runs: Cell[] = []
   await withScenario(async (scenario) => {
    scenario.snapshots = [snapshot([{ ...seller(peer, ['model-a']), onChainAgentId: 5 } as PeerInfo, seller(ordinary, ['model-a'])])]
    scenario.firstResult = same
    scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
    scenario.confirmationsWaitOnDiff = true
    scenario.firstReportedAt = now - 7_200
    scenario.firstChecks = checks
    // As verifyModelTarget does with a confirm-stage reference that is not whole (`flipsReferenceDecision`): the
    // confirmation is not started; on the auditor's last attempt it runs only when the report names another test.
    const onlyFlips = checks.every((check) => check === 'flips')
    scenario.audit = async (_model, peerId) => {
      if (peerId === peer && (onlyFlips || !scenario.lastAuditorAttempts.at(-1))) throw new Error(`${FLIPS_AUDITOR_FAILURE}: ${FLIPS_WAITING_FOR_REFERENCE}`)
    }
    const realNow = Date.now
    const cell = async () => (await loadEpochState(scenario.evidenceDir, EPOCH)).reportCells?.get(reportCellKey('model-a', peer, reportKey('model-a', now - 7_200, checks)))
    for (const index of [0, 1, 2, 3]) {
      Date.now = () => realNow() + index * step * 1_000
      try {
        await scenario.run({ confirm: true })
      } finally {
        Date.now = realNow
      }
      runs.push(await cell())
    }
    // The ordinary seller's first look closed the model's window in the first run: the confirmation held nothing.
    assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'closed')
   })
   return runs
  }
  // A report only FLIPS flagged: not started in every run, counted on the auditor's side only, never done.
  const onlyFlips = await scenarioFor(['flips'])
  assert.deepEqual(onlyFlips.map((cell) => [cell?.attempts, cell?.blame, cell?.action]), [[0, 'auditor', 'retry'], [0, 'auditor', 'retry'], [0, 'auditor', 'retry'], [0, 'auditor', 'retry']])
  assert.match(onlyFlips.at(-1)?.reason ?? '', /waiting for its reference/)
  // A report that names the questions too: on the auditor's third attempt it runs without FLIPS, and its result stands.
  const both = await scenarioFor(['kbf', 'flips'])
  assert.deepEqual(both.slice(0, 2).map((cell) => [cell?.attempts, cell?.blame, cell?.action]), [[0, 'auditor', 'retry'], [0, 'auditor', 'retry']])
  assert.notEqual(both[2]?.state, 'failed', 'the last attempt ran')
})

test('reports A, B, A: each report keeps its own result, attempts and spacing; first looks answer none', LANE_TIMEOUT, async () => {
  const peer = 'aa'.repeat(20)
  const now = Math.floor(Date.now() / 1_000)
  const A = now - 7_200
  const B = now - 7_000
  const step = Math.max(CONFIRMATION_RECHECK_SPACING_SECONDS, SELLER_RETRY_SPACING_SECONDS) + 60
  const undecided = (model: string, peerId: string) => ({
    ...closeCallResult(model, peerId), status: 'UNDETERMINED', responseAuthVerified: false,
    outcomeReason: { code: 'transport_error', summary: 'connection reset', retryable: true, source: 'transport', affectedBatchCount: 1, totalBatchCount: 10, nextAction: 'retry later' },
  })
  const decided = (model: string, peerId: string) => {
    const verdict = computeKbfVerdict({ selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8, targetMatchVector: Array.from({ length: 100 }, () => 1) })
    return { ...closeCallResult(model, peerId), status: verdict.verdict, stats: { ...verdict.stats, selfCoverage: 1 }, correctProbeCount: 100, incorrectProbeCount: 0, correctRate: 1 }
  }
  const scenarioWith = async (body: (input: {
    scenario: Scenario
    run: (input: { report: number | null; at: number }) => Promise<string[]>
    attempts: (report: number) => Promise<number | undefined>
  }) => Promise<void>) => withScenario(async (scenario) => {
    scenario.snapshots = [snapshot([{ ...seller(peer, ['model-a']), onChainAgentId: 5 } as PeerInfo])]
    const realNow = Date.now
    const run = async ({ report, at }: { report: number | null; at: number }) => {
      scenario.log.length = 0
      scenario.confirmations = report === null ? [] : [{ model: 'model-a', agentId: '5' }]
      scenario.confirmationsWaitOnDiff = report !== null
      scenario.firstReportedAt = report ?? 0
      Date.now = () => realNow() + at * 1_000
      try {
        await scenario.run({ peer, confirm: true })
      } finally {
        Date.now = realNow
      }
      return scenario.log.filter((line) => line.startsWith('audit '))
    }
    const attempts = async (report: number) => (await loadEpochState(scenario.evidenceDir, EPOCH))
      .reportCells?.get(reportCellKey('model-a', peer, reportKey('model-a', report, ['kbf'])))?.attempts
    await body({ scenario, run, attempts })
  })

  // A, then B, then A again: A's second attempt is A's own, B's attempt counts on B only.
  await scenarioWith(async ({ scenario, run, attempts }) => {
    scenario.firstResult = undecided
    scenario.reservation = () => ({ reference: { referenceId: 'first-reference:first-audit-model-a-aaaaaaaa.json', queryProfile: FIXTURE_QUERY_PROFILE, probes: [{ id: 'p1' }] }, retired: false })
    assert.equal((await run({ report: A, at: 0 })).length > 0, true)
    // B a little later: a new report starts at zero, whatever A used.
    assert.equal((await run({ report: B, at: step - 30 })).length > 0, true)
    assert.deepEqual([await attempts(A), await attempts(B)], [1, 1])
    // A waits again one spacing after its own last attempt, though B's was only 30 seconds before: A is planned, and
    // it resumes A's own attempt, never B's.
    const third = await run({ report: A, at: step })
    assert.deepEqual(third, ['audit model-a aa resume'], 'A\'s own attempt is resumed')
    assert.deepEqual(scenario.voided, [], 'B\'s reservation is B\'s: nothing is closed')
    assert.equal(await attempts(A), CONFIRMATION_ATTEMPTS)
    assert.equal(await attempts(B), 1)
    // A's attempts are used up: the seller is held for A, although B has attempts left.
    assert.deepEqual(await run({ report: A, at: 2 * step }), [])
    assert.equal(await attempts(B), 1)
  })
  // A report whose every attempt failed stops at the confirmation limit too.
  await scenarioWith(async ({ scenario, run, attempts }) => {
    scenario.audit = async () => { throw new Error('connection reset by the seller') }
    for (const index of [0, 1]) await run({ report: A, at: index * step })
    assert.equal(await attempts(A), CONFIRMATION_ATTEMPTS, 'each failure counts on A')
    assert.deepEqual(await run({ report: A, at: 2 * step }), [], 'and then the seller is not audited for A again')
  })
  // B's decided result never answers A; A's own decided, fresh result does, with no new audit.
  await scenarioWith(async ({ scenario, run }) => {
    scenario.firstResult = decided
    await run({ report: B, at: 0 })
    assert.equal((await run({ report: A, at: step })).length > 0, true, 'B\'s result does not answer A')
    assert.deepEqual(await run({ report: A, at: 2 * step }), [], 'A\'s own decided result answers A')
  })
  // A first look whose evidence cannot be read is audited again within the ordinary attempts, then left done: its
  // result could never be sent.
  await scenarioWith(async ({ scenario, run }) => {
    scenario.firstResult = (model: string, peerId: string) => ({ ...decided(model, peerId), evidencePath: join(tmpdir(), `gone-first-${model}-${peerId.slice(0, 8)}.json`) })
    assert.equal((await run({ report: null, at: 0 })).length > 0, true)
    assert.deepEqual(await run({ report: null, at: 30 }), [], 'not before the retry spacing')
    // Audited again, now with evidence that reads: the seller is done.
    scenario.firstResult = decided
    assert.equal((await run({ report: null, at: step })).length > 0, true, 'audited again: its evidence cannot be read')
    assert.deepEqual(await run({ report: null, at: 2 * step }), [], 'a readable result: done')
  })
  // A's decided result whose evidence cannot be read answers nothing: A is audited again (spaced), the seller's later
  // failures count toward A's limit as if there were no result, and then A is finished.
  await scenarioWith(async ({ scenario, run, attempts }) => {
    scenario.firstResult = (model: string, peerId: string) => ({ ...decided(model, peerId), evidencePath: join(tmpdir(), `gone-${model}-${peerId.slice(0, 8)}.json`) })
    await run({ report: A, at: 0 })
    assert.equal(await attempts(A), 1)
    assert.deepEqual(await run({ report: A, at: 30 }), [], 'not again before its spacing')
    scenario.audit = async () => { throw new Error('connection reset by the seller') }
    assert.equal((await run({ report: A, at: step })).length > 0, true, 'reopened: the unreadable result answers nothing')
    assert.equal(await attempts(A), CONFIRMATION_ATTEMPTS, 'the later failure counts on A')
    assert.deepEqual(await run({ report: A, at: 2 * step }), [], 'A is finished: the seller is not audited for it again')
  })
  // A's UNDETERMINED of the auditor's own making whose evidence cannot be read: the plan keeps it 'retry' (only the
  // seller's attempts finish a report), so the auditor's own cap ends it: three auditor attempts, then not again.
  await scenarioWith(async ({ scenario, run }) => {
    scenario.firstResult = (model: string, peerId: string) => ({
      ...closeCallResult(model, peerId), status: 'UNDETERMINED', responseAuthVerified: false,
      outcomeReason: { code: 'policy_rejected', summary: 'the seller is outside your buyer routing policy', retryable: true, source: 'verifier', affectedBatchCount: 1, totalBatchCount: 10, nextAction: 'retry later' },
      evidencePath: join(tmpdir(), `gone-auditor-${model}-${peerId.slice(0, 8)}.json`),
    })
    for (const index of [0, 1, 2]) assert.equal((await run({ report: A, at: index * step })).length > 0, true, `auditor attempt ${index + 1}`)
    const cell = (await loadEpochState(scenario.evidenceDir, EPOCH)).reportCells?.get(reportCellKey('model-a', peer, reportKey('model-a', A, ['kbf'])))
    assert.deepEqual([cell?.attempts, cell?.auditorAttempts, cell?.action], [0, AUDITOR_FAILURE_ATTEMPTS, 'retry'])
    assert.deepEqual(await run({ report: A, at: 3 * step }), [], 'capped by the auditor\'s attempts, whatever the action')
  })
  // A finished first look answers no report, and two failed first looks leave A at zero.
  await scenarioWith(async ({ scenario, run, attempts }) => {
    scenario.firstResult = decided
    await run({ report: null, at: 0 })
    assert.equal((await run({ report: A, at: step })).length > 0, true, 'a first look does not answer A')
    assert.equal(await attempts(A), 1)
  })
  await scenarioWith(async ({ scenario, run, attempts }) => {
    scenario.audit = async () => { throw new Error('connection reset by the seller') }
    await run({ report: null, at: 0 })
    await run({ report: null, at: step })
    scenario.audit = async () => undefined
    scenario.firstResult = undecided
    assert.equal((await run({ report: A, at: 2 * step })).length > 0, true)
    assert.equal(await attempts(A), 1, 'A starts at zero: the first looks\' failures are theirs')
  })
})

test('in an ordinary window, a first look with a DIFF whose evidence cannot be read keeps the window open, is audited again after the spacing, and its new result closes it', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const peer = 'aa'.repeat(20)
  scenario.snapshots = [snapshot([seller(peer, ['model-a'])])]
  const verdict = computeKbfVerdict({ selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8, targetMatchVector: Array.from({ length: 100 }, (_, index) => (index < 60 ? 0 : 1)) })
  assert.equal(verdict.verdict, 'DIFF')
  const diff = (model: string, peerId: string) => ({
    ...closeCallResult(model, peerId), status: 'DIFF', questionsStatus: 'DIFF', stats: { ...verdict.stats, selfCoverage: 1 },
    correctProbeCount: 40, incorrectProbeCount: 60, correctRate: 0.4,
  })
  const realNow = Date.now
  const runAt = async (at: number) => {
    scenario.log.length = 0
    Date.now = () => realNow() + at * 1_000
    try {
      await scenario.run()
    } finally {
      Date.now = realNow
    }
    return scenario.log.filter((line) => line.startsWith('audit '))
  }
  // The first look's DIFF is on file, but its evidence cannot be read: submit would refuse it.
  scenario.firstResult = (model: string, peerId: string) => ({ ...diff(model, peerId), evidencePath: join(tmpdir(), `gone-window-${model}-${peerId.slice(0, 8)}.json`) })
  assert.equal((await runAt(0)).length > 0, true)
  assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'open', 'the window waits for the seller to be audited again')
  assert.deepEqual(await runAt(30), [], 'not before the retry spacing')
  // After the spacing it is audited again in its window, now with readable evidence, and the window closes.
  scenario.firstResult = diff
  const step = SELLER_RETRY_SPACING_SECONDS + 60
  assert.equal((await runAt(step)).length > 0, true, 'audited again in its window')
  assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'closed')
}))

test('a window closes on a finished confirmation: a first look due a retry whose seller the other auditor\'s report took over never holds it to the end of the epoch', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const peer = 'aa'.repeat(20)
  const other = 'bb'.repeat(20)
  const now = Math.floor(Date.now() / 1_000)
  const step = Math.max(CONFIRMATION_RECHECK_SPACING_SECONDS, SELLER_RETRY_SPACING_SECONDS) + 60
  scenario.snapshots = [snapshot([{ ...seller(peer, ['model-a']), onChainAgentId: 5 } as PeerInfo, seller(other, ['model-a'])])]
  const decided = (model: string, peerId: string) => {
    const verdict = computeKbfVerdict({ selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8, targetMatchVector: Array.from({ length: 100 }, () => 1) })
    return { ...closeCallResult(model, peerId), status: verdict.verdict, stats: { ...verdict.stats, selfCoverage: 1 }, correctProbeCount: 100, incorrectProbeCount: 0, correctRate: 1 }
  }
  // The first look of one seller fails on the seller's side and is due a retry; the other seller's is decided.
  scenario.firstResult = (model: string, peerId: string) => (peerId === peer
    ? { ...closeCallResult(model, peerId), status: 'UNDETERMINED', responseAuthVerified: false, outcomeReason: { code: 'transport_error', summary: 'connection reset', retryable: true, source: 'transport', affectedBatchCount: 1, totalBatchCount: 10, nextAction: 'retry later' } }
    : decided(model, peerId))
  const realNow = Date.now
  const runAt = async (at: number, confirm: boolean) => {
    Date.now = () => realNow() + at * 1_000
    try {
      await scenario.run(confirm ? { confirm: true } : {})
    } finally {
      Date.now = realNow
    }
  }
  await runAt(0, false)
  assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'open', 'its first look is due a retry')
  // The other auditor's DIFF on that seller: the planner audits it by the report's own cell from now on, and its first
  // look is never retried. The confirmation decides: the window closes on it.
  scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
  scenario.confirmationsWaitOnDiff = true
  scenario.firstReportedAt = now - 7_200
  scenario.firstResult = decided
  await runAt(step, true)
  const ordinary = (await loadEpochState(scenario.evidenceDir, EPOCH)).ordinaryCells?.get(epochCellKey('model-a', peer))
  assert.equal(ordinary?.action, 'retry', 'the first look itself is still the retry it was')
  assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'closed', 'closed on the finished confirmation, not held to the end of the epoch')
}))

test('a confirmation waiting for its close call\'s extra questions holds the window, so the next submit does not publish its set', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const peer = 'aa'.repeat(20)
  const other = 'bb'.repeat(20)
  const now = Math.floor(Date.now() / 1_000)
  scenario.snapshots = [snapshot([{ ...seller(peer, ['model-a']), onChainAgentId: 5 } as PeerInfo, seller(other, ['model-a'])])]
  scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
  scenario.confirmationsWaitOnDiff = true
  scenario.firstReportedAt = now - 7_200
  scenario.firstResult = (model: string, peerId: string) => {
    const verdict = computeKbfVerdict({ selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8, targetMatchVector: Array.from({ length: 100 }, () => 1) })
    const done = { ...closeCallResult(model, peerId), status: verdict.verdict, stats: { ...verdict.stats, selfCoverage: 1 }, correctProbeCount: 100, incorrectProbeCount: 0, correctRate: 1 }
    // The confirmation is a close call waiting for its extra questions.
    return peerId === peer ? { ...closeCallResult(model, peerId), status: 'UNDETERMINED', confirmsDiff: true, extensionPending: { reason: 'close call', since: new Date().toISOString() } } : done
  }
  await scenario.run({ confirm: true })
  const latest = (await loadEpochState(scenario.evidenceDir, EPOCH)).cells.get(epochCellKey('model-a', peer))
  assert.equal(latest?.action, 'extend')
  assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'open', 'the window waits for the extra questions')
}))

test('a first look still to be recovered stops holding its window once a completed run did not plan its seller', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const peer = 'aa'.repeat(20)
  const other = 'bb'.repeat(20)
  scenario.snapshots = [snapshot([seller(peer, ['model-a']), seller(other, ['model-a'])])]
  const verdict = computeKbfVerdict({ selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8, targetMatchVector: Array.from({ length: 100 }, (_, index) => (index < 60 ? 0 : 1)) })
  const diff = (model: string, peerId: string) => ({
    ...closeCallResult(model, peerId), status: 'DIFF', questionsStatus: 'DIFF', stats: { ...verdict.stats, selfCoverage: 1 },
    correctProbeCount: 40, incorrectProbeCount: 60, correctRate: 0.4,
    // The seller's evidence cannot be read; the other seller's can.
    ...(peerId === peer ? { evidencePath: join(tmpdir(), `gone-left-${model}-${peerId.slice(0, 8)}.json`) } : {}),
  })
  scenario.firstResult = diff
  const realNow = Date.now
  const runAt = async (at: number) => {
    Date.now = () => realNow() + at * 1_000
    try {
      await scenario.run()
    } finally {
      Date.now = realNow
    }
  }
  await runAt(0)
  assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'open', 'held for the recovery')
  // A run's own times are the wall clock's: the first run is moved back by the spacing, so the next one is after it.
  const step = SELLER_RETRY_SPACING_SECONDS + 60
  for (const manifest of await runManifests(scenario)) {
    const path = join(scenario.evidenceDir, 'runs', `${manifest.runId}.json`)
    const back = (time: string) => new Date(Date.parse(time) - step * 1_000).toISOString()
    await writeFile(path, JSON.stringify({ ...manifest, startedAt: back(manifest.startedAt), completedAt: back(manifest.completedAt) }))
  }
  // The seller stops offering the model: the buyer's fresh peer list, read once it is due again, no longer has it.
  scenario.snapshots = [snapshot([{ ...seller(other, ['model-a']), lastSeen: Date.now() + step * 1_000 }])]
  await runAt(step)
  // From then on it is no longer waited for: the next close (this run's end, or the next run's start) closes the window.
  if ((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state !== 'closed') await runAt(step + 60)
  assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'closed', 'never held until the end of the epoch')
}))

test('a resumed question-only close-call extension stays eligible after a native-billing-only price hike above the cap', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const realModelRun = '../../../verifier/model-run.js?real'
  const { classifyScheduledTarget, classifyVerificationTargetServices } = await import(realModelRun) as typeof import('../../../verifier/model-run.js')
  const { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } = await import('@antseed/node')
  // A Claude model: with both APIs on offer, the billing check probes it natively over Messages.
  const model = 'claude-a'
  setAuditedModelsForTesting({ [model]: { upstreamModel: `vendor/${model}`, contrastModels: [] } })
  scenario.questionSets.add(model)
  const peerId = 'aa'.repeat(20)
  const priced = (input: number, output: number) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output },
    services: { [model]: { inputUsdPerMillion: input, outputUsdPerMillion: output } },
  })
  // A seller of the model through a Chat provider and a native Messages provider; only the Messages price changes.
  const offering = (messages: ReturnType<typeof priced>) => ({
    peerId, displayName: null, lastSeen: Date.now(), models: [model], refusedModels: [],
    providers: ['openai-compat', 'anthropic'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    reputationScore: 90,
    providerPricing: { 'openai-compat': priced(1, 2), anthropic: messages },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
  }) as unknown as PeerInfo
  const fakes = fakeHolder.laneFakes as Record<string, unknown>
  // The real classifier, with what it answers kept so a refusal of the seller shows in the failure.
  const refusals: string[] = []
  fakes.classifyVerificationTargetServices = (...args: Parameters<typeof classifyVerificationTargetServices>) => {
    const eligibility = classifyVerificationTargetServices(...args)
    if (!eligibility.eligible) refusals.push(`${eligibility.code}: ${eligibility.reason}`)
    return eligibility
  }
  fakes.classifyScheduledTarget = (...args: Parameters<typeof classifyScheduledTarget>) => {
    const eligibility = classifyScheduledTarget(...args)
    if (!eligibility.eligible) refusals.push(`${eligibility.code}: ${eligibility.reason}`)
    return eligibility
  }
  fakes.resolveAuditPriceCaps = (_config: unknown, models: string[]) => ({
    caps: new Map(models.map((name) => [name, {
      model: name, source: 'configured', ratio: 1, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
    }])),
    unpriced: new Map(),
  })
  try {
    // Round 1: both offers within the cap; the first audit is a close call whose extra questions are interrupted, so
    // the close call stays pending with its reservation.
    scenario.snapshots = [snapshot([offering(priced(1.5, 3))])]
    scenario.firstResult = closeCallResult
    let audits = 0
    scenario.audit = async () => {
      audits += 1
      if (audits > 1) throw new Error('the extension was interrupted')
    }
    await scenario.run()
    const pending = (await loadEpochState(scenario.evidenceDir, EPOCH)).cells.get(epochCellKey(model, peerId))
    assert.equal(pending?.action, 'extend', `${JSON.stringify(pending)}\n${scenario.log.join('\n')}`)

    // Round 2: the native Messages offer rises above the cap; the Chat offer the questions are asked on does not.
    scenario.log.length = 0
    refusals.length = 0
    const roundOneEvents = (await events(scenario)).length
    scenario.audit = async () => undefined
    scenario.snapshots = [snapshot([offering(priced(5, 20))])]
    // What the round prints of its plan: a seller it skips is listed there with the reason.
    const printed: string[] = []
    const quiet = console.log
    console.log = (...args: unknown[]) => { printed.push(args.map(String).join(' ')) }
    let roundTwoOutcome: VerifierRoundOutcome
    try {
      roundTwoOutcome = await scenario.run()
    } finally {
      console.log = quiet
    }
    // eslint-disable-next-line no-control-regex
    const plan = printed.map((line) => line.replace(/\u001b\[[0-9;]*m/g, '')).filter((line) => line.trim().length > 0)
    const completed = (await events(scenario)).filter((event) => event.type === 'model-completed' && event.model === model)
    const summaryPath = completed.at(-1)?.summaryPath
    const summary = summaryPath ? JSON.parse(await readFile(summaryPath, 'utf8')) as { skipped?: Array<{ code: string; reason: string }> } : null
    const skips = JSON.stringify(summary?.skipped?.map((skip) => [skip.code, skip.reason]) ?? null)
    const giveUps = JSON.stringify(await readRetryGiveUps(scenario.evidenceDir, EPOCH))
    const roundTwo = JSON.stringify((await events(scenario)).slice(roundOneEvents).map((event) => [event.type, event.model, event.reason ?? event.skippedCount ?? '']))
    assert.ok(scenario.log.includes(`audit ${model} aa extension`), `round 2 log: [${scenario.log.join(', ')}]; skipped: ${skips}; given up: ${giveUps}; events: ${roundTwo}; outcome: ${JSON.stringify({ ...roundTwoOutcome, enrollmentFailures: [...roundTwoOutcome.enrollmentFailures ?? []] })}; refused: ${JSON.stringify([...new Set(refusals)])}; plan: ${JSON.stringify(plan)}`)
    assert.equal(Number(completed.at(-1)?.skippedCount), 0, skips)
  } finally {
    setAuditedModelsForTesting({
      'model-a': { upstreamModel: 'vendor/model-a', contrastModels: [] },
      'model-b': { upstreamModel: 'vendor/model-b', contrastModels: [] },
    })
  }
}))

test('a pending close call superseded by a live report no longer keeps the window open when only the native price rises above the cap', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const realModelRun = '../../../verifier/model-run.js?real'
  const { classifyScheduledTarget, classifyVerificationTargetServices } = await import(realModelRun) as typeof import('../../../verifier/model-run.js')
  const { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } = await import('@antseed/node')
  const model = 'claude-a'
  setAuditedModelsForTesting({ [model]: { upstreamModel: `vendor/${model}`, contrastModels: [] } })
  scenario.questionSets.add(model)
  const peerId = 'aa'.repeat(20)
  const priced = (input: number, output: number) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output },
    services: { [model]: { inputUsdPerMillion: input, outputUsdPerMillion: output } },
  })
  const offering = (messages: ReturnType<typeof priced>, lastSeen: number) => ({
    peerId, displayName: null, lastSeen, onChainAgentId: 5, models: [model], refusedModels: [],
    providers: ['openai-compat', 'anthropic'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    reputationScore: 90,
    providerPricing: { 'openai-compat': priced(1, 2), anthropic: messages },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
  }) as unknown as PeerInfo
  const fakes = fakeHolder.laneFakes as Record<string, unknown>
  fakes.classifyVerificationTargetServices = (...args: Parameters<typeof classifyVerificationTargetServices>) => (
    classifyVerificationTargetServices(...args)
  )
  fakes.classifyScheduledTarget = (...args: Parameters<typeof classifyScheduledTarget>) => (
    classifyScheduledTarget(...args)
  )
  fakes.resolveAuditPriceCaps = (_config: unknown, models: string[]) => ({
    caps: new Map(models.map((name) => [name, {
      model: name, source: 'configured', ratio: 1, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
    }])),
    unpriced: new Map(),
  })
  const realNow = Date.now
  const runAt = async (offsetSeconds: number, confirm = false) => {
    Date.now = () => realNow() + offsetSeconds * 1_000
    try {
      return await scenario.run(confirm ? { confirm: true } : {})
    } finally {
      Date.now = realNow
    }
  }
  try {
    // Round 1: first-look close call whose extra questions are interrupted -> pending_extension keeps window open.
    scenario.snapshots = [snapshot([offering(priced(1.5, 3), Date.now())])]
    scenario.firstResult = closeCallResult
    let audits = 0
    scenario.audit = async () => {
      audits += 1
      if (audits > 1) throw new Error('the extension was interrupted')
    }
    await runAt(0)
    const pending = (await loadEpochState(scenario.evidenceDir, EPOCH)).cells.get(epochCellKey(model, peerId))
    assert.equal(pending?.state, 'pending_extension')
    assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, model))?.state, 'open')

    // Advance past retry spacing so the retry give-up check is due.
    const step = SELLER_RETRY_SPACING_SECONDS + 60
    for (const manifest of await runManifests(scenario)) {
      const path = join(scenario.evidenceDir, 'runs', `${manifest.runId}.json`)
      const back = (time: string) => new Date(Date.parse(time) - step * 1_000).toISOString()
      await writeFile(path, JSON.stringify({ ...manifest, startedAt: back(manifest.startedAt), completedAt: back(manifest.completedAt) }))
    }

    // Round 2: a live DIFF report arrives for this seller (superseding the first-look close call), and ONLY the native
    // Messages offer rises above the cap while Chat stays within it. Even if enrollment runs (no question set cached),
    // the stale extension must NOT keep enrollment or the audit window open once the retry is due.
    scenario.log.length = 0
    scenario.questionSets.delete(model)
    scenario.confirmations = [{ model, agentId: '5' }]
    scenario.confirmationsWaitOnDiff = true
    scenario.firstReportedAt = Math.floor(Date.now() / 1_000) - 7_200
    scenario.audit = async () => undefined
    scenario.snapshots = [snapshot([offering(priced(5, 20), Date.now() + step * 1_000)])]
    await runAt(step, true)
    if ((await readAuditWindow(scenario.evidenceDir, EPOCH, model))?.state !== 'closed') await runAt(step + 60, true)

    const giveUps = await readRetryGiveUps(scenario.evidenceDir, EPOCH)
    assert.ok(giveUps.some((entry) => entry.model === model && entry.peerId === peerId), `expected stale extension to be given up: ${JSON.stringify(giveUps)}`)
    assert.ok(!scenario.log.includes(`build ${model}`), `superseded extension must not trigger enrollment build: ${JSON.stringify(scenario.log)}`)
    assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, model))?.state, 'closed', 'superseded extension must not keep the audit window open')
  } finally {
    setAuditedModelsForTesting({
      'model-a': { upstreamModel: 'vendor/model-a', contrastModels: [] },
      'model-b': { upstreamModel: 'vendor/model-b', contrastModels: [] },
    })
  }
}))

test('a repair retaining clean billing evidence survives a native-only price rise across retry give-up, planning, and enrollment, while discarded billing still enforces the native cap', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const realModelRun = '../../../verifier/model-run.js?real'
  const { classifyScheduledTarget, classifyVerificationTargetServices } = await import(realModelRun) as typeof import('../../../verifier/model-run.js')
  const { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } = await import('@antseed/node')
  const model = 'claude-a'
  setAuditedModelsForTesting({ [model]: { upstreamModel: `vendor/${model}`, contrastModels: [] } })
  scenario.questionSets.add(model)
  const peerId = 'aa'.repeat(20)
  const priced = (input: number, output: number) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output },
    services: { [model]: { inputUsdPerMillion: input, outputUsdPerMillion: output } },
  })
  const offering = (messages: ReturnType<typeof priced>, lastSeen: number) => ({
    peerId, displayName: null, lastSeen, onChainAgentId: 5, models: [model], refusedModels: [],
    providers: ['openai-compat', 'anthropic'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    reputationScore: 90,
    providerPricing: { 'openai-compat': priced(1, 2), anthropic: messages },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
  }) as unknown as PeerInfo
  const cleanBillingRecord = {
    rule: { id: 'billing-v1' },
    outcome: 'clean',
    reason: null,
    service: model,
    protocols: ['anthropic-messages'],
    variant: 'messages+cc',
    pricing: null,
    thinking: null,
    reasoningUnsuppressed: true,
    reference: { seed: '0123456789abcdef', asks: [], count: 6000, firstCallCached: 0, failure: null },
    sessions: [],
    answers: [],
    judgement: { outcome: 'clean', diffFindings: [] },
  }
  const fakes = fakeHolder.laneFakes as Record<string, unknown>
  fakes.classifyVerificationTargetServices = (...args: Parameters<typeof classifyVerificationTargetServices>) => (
    classifyVerificationTargetServices(...args)
  )
  fakes.classifyScheduledTarget = (...args: Parameters<typeof classifyScheduledTarget>) => (
    classifyScheduledTarget(...args)
  )
  fakes.resolveAuditPriceCaps = (_config: unknown, models: string[]) => ({
    caps: new Map(models.map((name) => [name, {
      model: name, source: 'configured', ratio: 1, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
    }])),
    unpriced: new Map(),
  })
  const storedEvidence = new Map<string, Record<string, unknown>>()
  fakes.verifyProxyAuditEvidenceFile = (path: string) => {
    const custom = storedEvidence.get(path)
    if (custom) return custom
    if (!basename(path).startsWith('first-audit-')) throw new Error(`no evidence at ${path}`)
    return {
      target: { peerId, service: model },
      reference: { referenceId: `first-reference:${basename(path)}`, queryProfileHash: FIXTURE_QUERY_PROFILE_HASH, probes: [{ id: 'p1' }] },
      exchanges: [],
      createdAt: new Date().toISOString(),
      tests: 'all-tests-v1',
    }
  }
  scenario.reservation = () => ({
    retired: false,
    reference: {
      referenceId: `first-reference:first-audit-${model}-${peerId}.json`,
      queryProfile: FIXTURE_QUERY_PROFILE,
      probes: [{ id: 'p1' }],
      epoch: EPOCH,
      serviceAliases: [],
    },
  })
  const realNow = Date.now
  const runAt = async (offsetSeconds: number, confirm = false) => {
    Date.now = () => realNow() + offsetSeconds * 1_000
    try {
      return await scenario.run(confirm ? { confirm: true } : {})
    } finally {
      Date.now = realNow
    }
  }
  const step = SELLER_RETRY_SPACING_SECONDS + 60
  const ageManifests = async () => {
    for (const manifest of await runManifests(scenario)) {
      const path = join(scenario.evidenceDir, 'runs', `${manifest.runId}.json`)
      const back = (time: string) => new Date(Date.parse(time) - step * 1_000).toISOString()
      await writeFile(path, JSON.stringify({ ...manifest, startedAt: back(manifest.startedAt), completedAt: back(manifest.completedAt) }))
    }
  }
  try {
    // Round 1: incomplete questions (UNDETERMINED retry) with clean billing retained in verified evidence.
    const evidencePath = join(scenario.evidenceDir, `first-audit-${model}-${peerId}.json`)
    storedEvidence.set(evidencePath, {
      target: { peerId, service: model },
      reference: { referenceId: `first-reference:first-audit-${model}-${peerId}.json`, queryProfileHash: FIXTURE_QUERY_PROFILE_HASH, probes: [{ id: 'p1' }] },
      exchanges: [],
      createdAt: new Date().toISOString(),
      tests: 'all-tests-v1',
      billing: cleanBillingRecord,
    })
    scenario.snapshots = [snapshot([offering(priced(1.5, 3), Date.now())])]
    scenario.firstResult = (rowModel, rowPeer) => ({
      peerId: rowPeer, displayName: null, agentId: '5', service: rowModel, status: 'UNDETERMINED',
      questionsStatus: 'UNDETERMINED',
      reason: 'incomplete question batches',
      outcomeReason: { code: 'request_timeout', summary: 'incomplete question batches', retryable: true, source: 'seller', affectedBatchCount: 1, totalBatchCount: 10, nextAction: 'retry' },
      probeCount: 100, parsedProbeCount: 10, correctProbeCount: 10, incorrectProbeCount: 0, correctRate: 1,
      requestCount: 1, cost: emptyAuditCostSummary(),
      evidencePath, evidenceHash: '0x1234',
      billing: { rule: 'billing-v1', outcome: 'clean', protocol: 'messages+cc', path: '/v1/messages', breakpointsDropped: false, diffFindings: [] },
    })
    await runAt(0)
    await ageManifests()

    // Round 2 (retry give-up + planning + enrollment): ONLY native Messages rises above cap ($5/$20 > $2/$4) while Chat stays within cap ($1/$2).
    // Delete the question set so enrollment (`buildQuestionSet`) must also decide eligibility for this retained-billing repair!
    scenario.log.length = 0
    scenario.questionSets.delete(model)
    scenario.build = async (builtModel) => { scenario.questionSets.add(builtModel) }
    scenario.snapshots = [snapshot([offering(priced(5, 20), Date.now() + step * 1_000)])]
    scenario.firstResult = (rowModel, rowPeer) => ({
      peerId: rowPeer, displayName: null, agentId: '5', service: rowModel, status: 'SAME',
      questionsStatus: 'SAME', reason: null, outcomeReason: null,
      probeCount: 100, parsedProbeCount: 100, correctProbeCount: 100, incorrectProbeCount: 0, correctRate: 1,
      requestCount: 10, cost: emptyAuditCostSummary(),
      evidencePath, evidenceHash: '0x1234',
      billing: { rule: 'billing-v1', outcome: 'clean', protocol: 'messages+cc', path: '/v1/messages', breakpointsDropped: false, diffFindings: [] },
    })
    await runAt(step)

    const giveUps = await readRetryGiveUps(scenario.evidenceDir, EPOCH)
    assert.deepEqual(giveUps, [], `repair retaining clean billing must not be given up on native-only price rise: ${JSON.stringify(giveUps)}`)
    assert.ok(scenario.log.includes(`build ${model}`), `enrollment must still build question set for retained-billing repair: ${JSON.stringify(scenario.log)}`)
    assert.ok(scenario.log.some((entry) => entry.startsWith(`audit ${model} aa`)), `planner must schedule retained-billing repair instead of skipping: ${JSON.stringify(scenario.log)}`)
  } finally {
    setAuditedModelsForTesting({
      'model-a': { upstreamModel: 'vendor/model-a', contrastModels: [] },
      'model-b': { upstreamModel: 'vendor/model-b', contrastModels: [] },
    })
  }
}))

test('a repair whose carried billing record is discarded for a live confirmation still enforces the native billing price cap across give-up, planning, and enrollment', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const realModelRun = '../../../verifier/model-run.js?real'
  const { classifyScheduledTarget, classifyVerificationTargetServices } = await import(realModelRun) as typeof import('../../../verifier/model-run.js')
  const { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } = await import('@antseed/node')
  const model = 'claude-a'
  setAuditedModelsForTesting({ [model]: { upstreamModel: `vendor/${model}`, contrastModels: [] } })
  scenario.questionSets.add(model)
  const peerId = 'aa'.repeat(20)
  const priced = (input: number, output: number) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output },
    services: { [model]: { inputUsdPerMillion: input, outputUsdPerMillion: output } },
  })
  const offering = (messages: ReturnType<typeof priced>, lastSeen: number) => ({
    peerId, displayName: null, lastSeen, onChainAgentId: 5, models: [model], refusedModels: [],
    providers: ['openai-compat', 'anthropic'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    reputationScore: 90,
    providerPricing: { 'openai-compat': priced(1, 2), anthropic: messages },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
  }) as unknown as PeerInfo
  const cleanBillingRecord = {
    rule: { id: 'billing-v1' }, outcome: 'clean', reason: null, service: model,
    protocols: ['anthropic-messages'], variant: 'messages+cc', pricing: null, thinking: null, reasoningUnsuppressed: true,
    reference: { seed: '0123456789abcdef', asks: [], count: 6000, firstCallCached: 0, failure: null },
    sessions: [], answers: [], judgement: { outcome: 'clean', diffFindings: [] },
  }
  const fakes = fakeHolder.laneFakes as Record<string, unknown>
  fakes.classifyVerificationTargetServices = (...args: Parameters<typeof classifyVerificationTargetServices>) => (
    classifyVerificationTargetServices(...args)
  )
  fakes.classifyScheduledTarget = (...args: Parameters<typeof classifyScheduledTarget>) => (
    classifyScheduledTarget(...args)
  )
  fakes.resolveAuditPriceCaps = (_config: unknown, models: string[]) => ({
    caps: new Map(models.map((name) => [name, {
      model: name, source: 'configured', ratio: 1, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
    }])),
    unpriced: new Map(),
  })
  const evidencePath = join(scenario.evidenceDir, `first-audit-${model}-${peerId}.json`)
  fakes.verifyProxyAuditEvidenceFile = (path: string) => ({
    target: { peerId, service: model },
    reference: { referenceId: `first-reference:${basename(path)}`, queryProfileHash: FIXTURE_QUERY_PROFILE_HASH, probes: [{ id: 'p1' }] },
    exchanges: [], createdAt: new Date().toISOString(), tests: 'all-tests-v1', billing: cleanBillingRecord,
  })
  scenario.reservation = () => ({
    retired: false,
    reference: {
      referenceId: `first-reference:first-audit-${model}-${peerId}.json`,
      queryProfile: FIXTURE_QUERY_PROFILE, probes: [{ id: 'p1' }], epoch: EPOCH, serviceAliases: [],
    },
  })
  const realNow = Date.now
  const runAt = async (offsetSeconds: number, confirm = false) => {
    Date.now = () => realNow() + offsetSeconds * 1_000
    try { return await scenario.run(confirm ? { confirm: true } : {}) } finally { Date.now = realNow }
  }
  const step = SELLER_RETRY_SPACING_SECONDS + 60
  try {
    // Round 1: first-look UNDETERMINED with clean billing.
    scenario.snapshots = [snapshot([offering(priced(1.5, 3), Date.now())])]
    scenario.firstResult = (rowModel, rowPeer) => ({
      peerId: rowPeer, displayName: null, agentId: '5', service: rowModel, status: 'UNDETERMINED',
      questionsStatus: 'UNDETERMINED', reason: 'incomplete question batches',
      outcomeReason: { code: 'request_timeout', summary: 'incomplete question batches', retryable: true, source: 'seller', affectedBatchCount: 1, totalBatchCount: 10, nextAction: 'retry' },
      probeCount: 100, parsedProbeCount: 10, correctProbeCount: 10, incorrectProbeCount: 0, correctRate: 1,
      requestCount: 1, cost: emptyAuditCostSummary(), evidencePath, evidenceHash: '0x1234',
      billing: { rule: 'billing-v1', outcome: 'clean', protocol: 'messages+cc', path: '/v1/messages', breakpointsDropped: false, diffFindings: [] },
    })
    await runAt(0)
    for (const manifest of await runManifests(scenario)) {
      const path = join(scenario.evidenceDir, 'runs', `${manifest.runId}.json`)
      const back = (time: string) => new Date(Date.parse(time) - step * 1_000).toISOString()
      await writeFile(path, JSON.stringify({ ...manifest, startedAt: back(manifest.startedAt), completedAt: back(manifest.completedAt) }))
    }
    // Round 2: a live DIFF confirmation supersedes the first look (so first-look billing will be discarded) AND native Messages rises above cap.
    scenario.log.length = 0
    scenario.questionSets.delete(model)
    scenario.confirmations = [{ model, agentId: '5' }]
    scenario.confirmationsWaitOnDiff = true
    scenario.firstReportedAt = Math.floor(Date.now() / 1_000) - 7_200
    scenario.snapshots = [snapshot([offering(priced(5, 20), Date.now() + step * 1_000)])]
    await runAt(step, true)
    const giveUps = await readRetryGiveUps(scenario.evidenceDir, EPOCH)
    assert.ok(giveUps.some((entry) => entry.model === model && entry.peerId === peerId), `first-look billing cannot exempt a live confirmation from native price cap: ${JSON.stringify(giveUps)}`)
    assert.ok(!scenario.log.includes(`build ${model}`), `must not enroll when billing must rerun above native cap: ${JSON.stringify(scenario.log)}`)
    assert.ok(!scenario.log.some((entry) => entry.startsWith(`audit ${model} aa`)), `must not schedule when billing must rerun above native cap: ${JSON.stringify(scenario.log)}`)
  } finally {
    setAuditedModelsForTesting({
      'model-a': { upstreamModel: 'vendor/model-a', contrastModels: [] },
      'model-b': { upstreamModel: 'vendor/model-b', contrastModels: [] },
    })
  }
}))

test('--resume-run uses epoch-wide retry evidence for epoch-wide give-up decisions so another manifest\'s retained-billing retry is not given up', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const realModelRun = '../../../verifier/model-run.js?real'
  const { classifyScheduledTarget, classifyVerificationTargetServices } = await import(realModelRun) as typeof import('../../../verifier/model-run.js')
  const { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } = await import('@antseed/node')
  const model = 'claude-a'
  setAuditedModelsForTesting({ [model]: { upstreamModel: `vendor/${model}`, contrastModels: [] } })
  scenario.questionSets.add(model)
  const peerA = 'aa'.repeat(20)
  const peerB = 'bb'.repeat(20)
  const priced = (input: number, output: number) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output },
    services: { [model]: { inputUsdPerMillion: input, outputUsdPerMillion: output } },
  })
  const offering = (peerId: string, agentId: number, messages: ReturnType<typeof priced>, lastSeen: number) => ({
    peerId, displayName: null, lastSeen, onChainAgentId: agentId, models: [model], refusedModels: [],
    providers: ['openai-compat', 'anthropic'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    reputationScore: 90,
    providerPricing: { 'openai-compat': priced(1, 2), anthropic: messages },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
  }) as unknown as PeerInfo
  const cleanBillingRecord = {
    rule: { id: 'billing-v1' }, outcome: 'clean', reason: null, service: model,
    protocols: ['anthropic-messages'], variant: 'messages+cc', pricing: null, thinking: null, reasoningUnsuppressed: true,
    reference: { seed: '0123456789abcdef', asks: [], count: 6000, firstCallCached: 0, failure: null },
    sessions: [], answers: [], judgement: { outcome: 'clean', diffFindings: [] },
  }
  const fakes = fakeHolder.laneFakes as Record<string, unknown>
  fakes.classifyVerificationTargetServices = (...args: Parameters<typeof classifyVerificationTargetServices>) => (
    classifyVerificationTargetServices(...args)
  )
  fakes.classifyScheduledTarget = (...args: Parameters<typeof classifyScheduledTarget>) => (
    classifyScheduledTarget(...args)
  )
  fakes.resolveAuditPriceCaps = (_config: unknown, models: string[]) => ({
    caps: new Map(models.map((name) => [name, {
      model: name, source: 'configured', ratio: 1, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
    }])),
    unpriced: new Map(),
  })
  const evidencePathA = join(scenario.evidenceDir, `first-audit-${model}-${peerA}.json`)
  const evidencePathB = join(scenario.evidenceDir, `first-audit-${model}-${peerB}.json`)
  const sharedRefId = `first-reference:first-audit-${model}.json`
  const storedEvidence = new Map<string, Record<string, unknown>>([
    [evidencePathA, {
      target: { peerId: peerA, service: model },
      reference: { referenceId: sharedRefId, queryProfileHash: FIXTURE_QUERY_PROFILE_HASH, probes: [{ id: 'p1' }] },
      exchanges: [], createdAt: new Date().toISOString(), tests: 'all-tests-v1',
    }],
    [evidencePathB, {
      target: { peerId: peerB, service: model },
      reference: { referenceId: sharedRefId, queryProfileHash: FIXTURE_QUERY_PROFILE_HASH, probes: [{ id: 'p1' }] },
      exchanges: [], createdAt: new Date().toISOString(), tests: 'all-tests-v1',
      billing: cleanBillingRecord,
    }],
  ])
  fakes.verifyProxyAuditEvidenceFile = (path: string) => {
    const custom = storedEvidence.get(path)
    if (custom) return custom
    throw new Error(`no evidence at ${path}`)
  }
  scenario.reservation = () => ({
    retired: false,
    reference: {
      referenceId: sharedRefId,
      queryProfile: FIXTURE_QUERY_PROFILE, probes: [{ id: 'p1' }], epoch: EPOCH, serviceAliases: [],
    },
  })
  const realNow = Date.now
  const runAt = async (offsetSeconds: number, opts: Record<string, unknown> = {}) => {
    Date.now = () => realNow() + offsetSeconds * 1_000
    try { return await scenario.run(opts as never) } finally { Date.now = realNow }
  }
  const step = SELLER_RETRY_SPACING_SECONDS + 60
  const ageManifests = async () => {
    for (const manifest of await runManifests(scenario)) {
      const path = join(scenario.evidenceDir, 'runs', `${manifest.runId}.json`)
      const back = (time: string) => new Date(Date.parse(time) - step * 1_000).toISOString()
      await writeFile(path, JSON.stringify({ ...manifest, startedAt: back(manifest.startedAt), completedAt: back(manifest.completedAt) }))
    }
  }
  try {
    // Round 1 (Manifest 1): opens window with peerA and peerB; neither has billing yet (peerB has evidencePathB1 without billing).
    const evidencePathB1 = join(scenario.evidenceDir, `first-audit-${model}-${peerB}-m1.json`)
    storedEvidence.set(evidencePathB1, {
      target: { peerId: peerB, service: model },
      reference: { referenceId: sharedRefId, queryProfileHash: FIXTURE_QUERY_PROFILE_HASH, probes: [{ id: 'p1' }] },
      exchanges: [], createdAt: new Date().toISOString(), tests: 'all-tests-v1',
    })
    scenario.snapshots = [snapshot([offering(peerA, 5, priced(1.5, 3), Date.now()), offering(peerB, 6, priced(1.5, 3), Date.now())])]
    scenario.firstResult = (rowModel, rowPeer) => ({
      peerId: rowPeer, displayName: null, agentId: rowPeer === peerA ? '5' : '6', service: rowModel, status: 'UNDETERMINED',
      questionsStatus: 'UNDETERMINED', reason: 'timeout',
      outcomeReason: { code: 'request_timeout', summary: 'timeout', retryable: true, source: 'seller', affectedBatchCount: 1, totalBatchCount: 10, nextAction: 'retry' },
      probeCount: 100, parsedProbeCount: 10, correctProbeCount: 10, incorrectProbeCount: 0, correctRate: 1,
      requestCount: 1, cost: emptyAuditCostSummary(),
      evidencePath: rowPeer === peerA ? evidencePathA : evidencePathB1, evidenceHash: '0x1234',
    })
    await runAt(0)
    const manifestsAfter1 = await runManifests(scenario)
    assert.equal(manifestsAfter1.length, 1)
    const manifest1 = manifestsAfter1[0]!

    // Age Manifest 1 past retry spacing so Round 2 retries peerB into a separate Manifest 2 with retained valid billing evidence.
    await ageManifests()
    scenario.snapshots = [snapshot([offering(peerA, 5, priced(1.5, 3), Date.now() + step * 1_000), offering(peerB, 6, priced(1.5, 3), Date.now() + step * 1_000)])]
    scenario.firstResult = (rowModel, rowPeer) => ({
      peerId: rowPeer, displayName: null, agentId: '6', service: rowModel, status: 'UNDETERMINED',
      questionsStatus: 'UNDETERMINED', reason: 'buyer proxy restarted',
      outcomeReason: { code: 'buyer_proxy_error', summary: 'buyer proxy restarted', retryable: true, source: 'auditor', affectedBatchCount: 1, totalBatchCount: 10, nextAction: 'retry' },
      probeCount: 100, parsedProbeCount: 10, correctProbeCount: 10, incorrectProbeCount: 0, correctRate: 1,
      requestCount: 1, cost: emptyAuditCostSummary(),
      evidencePath: evidencePathB, evidenceHash: '0x1234',
      billing: { rule: 'billing-v1', outcome: 'clean', protocol: 'messages+cc', path: '/v1/messages', breakpointsDropped: false, diffFindings: [] },
    })
    await runAt(step, { peer: peerB })
    const manifestsAfter2 = await runManifests(scenario)
    assert.equal(manifestsAfter2.length, 2, 'Round 2 must record peerB retained-billing retry in a separate manifest')

    // Age manifests again so peerB's retry in Manifest 2 is due.
    await ageManifests()

    // Round 3: `--resume-run manifest1.runId --peer peerA` while peerB's native Messages offer rose above cap ($5/$20) and Chat stays in cap ($1/$2).
    // Manifest 1 does NOT have peerB's retained billing from Manifest 2, so the epoch give-up sweep MUST read epoch-wide evidence and NOT give up peerB!
    scenario.snapshots = [snapshot([offering(peerA, 5, priced(1.5, 3), Date.now() + step * 2 * 1_000), offering(peerB, 6, priced(5, 20), Date.now() + step * 2 * 1_000)])]
    scenario.firstResult = (rowModel, rowPeer) => ({
      peerId: rowPeer, displayName: null, agentId: rowPeer === peerA ? '5' : '6', service: rowModel, status: 'SAME',
      questionsStatus: 'SAME', reason: null, outcomeReason: null,
      probeCount: 100, parsedProbeCount: 100, correctProbeCount: 100, incorrectProbeCount: 0, correctRate: 1,
      requestCount: 10, cost: emptyAuditCostSummary(),
      evidencePath: rowPeer === peerA ? evidencePathA : evidencePathB, evidenceHash: '0x1234',
    })
    await runAt(step * 2, { resumeRun: manifest1.runId, peer: peerA })

    const giveUps = await readRetryGiveUps(scenario.evidenceDir, EPOCH)
    assert.ok(!giveUps.some((entry) => entry.model === model && entry.peerId === peerB), `peerB's retained-billing retry in another manifest must not be given up during --resume-run: ${JSON.stringify(giveUps)}`)
    assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, model))?.state, 'open', 'audit window must not close while peerB still has an eligible due retry')
  } finally {
    setAuditedModelsForTesting({
      'model-a': { upstreamModel: 'vendor/model-a', contrastModels: [] },
      'model-b': { upstreamModel: 'vendor/model-b', contrastModels: [] },
    })
  }
}))

test('after a build the lane plans again on the buyer running now: a seller whose native price rose above the cap is skipped, the rest get its proxy and a billing screen', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  const realModelRun = '../../../verifier/model-run.js?real'
  const { classifyScheduledTarget, classifyVerificationTargetServices } = await import(realModelRun) as typeof import('../../../verifier/model-run.js')
  const { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } = await import('@antseed/node')
  const model = 'claude-a'
  setAuditedModelsForTesting({ [model]: { upstreamModel: `vendor/${model}`, contrastModels: [] } })
  const peerA = 'aa'.repeat(20)
  const peerB = 'bb'.repeat(20)
  const priced = (input: number, output: number) => ({
    defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output },
    services: { [model]: { inputUsdPerMillion: input, outputUsdPerMillion: output } },
  })
  const offering = (peerId: string, messages: ReturnType<typeof priced>) => ({
    peerId, displayName: null, lastSeen: Date.now(), models: [model], refusedModels: [],
    providers: ['openai-compat', 'anthropic'],
    capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    reputationScore: 90,
    providerPricing: { 'openai-compat': priced(1, 2), anthropic: messages },
    providerServiceApiProtocols: {
      'openai-compat': { services: { [model]: ['openai-chat-completions'] } },
      anthropic: { services: { [model]: ['anthropic-messages'] } },
    },
  }) as unknown as PeerInfo
  const fakes = fakeHolder.laneFakes as Record<string, unknown>
  fakes.classifyVerificationTargetServices = (...args: Parameters<typeof classifyVerificationTargetServices>) => (
    classifyVerificationTargetServices(...args)
  )
  fakes.classifyScheduledTarget = (...args: Parameters<typeof classifyScheduledTarget>) => (
    classifyScheduledTarget(...args)
  )
  fakes.resolveAuditPriceCaps = (_config: unknown, models: string[]) => ({
    caps: new Map(models.map((name) => [name, {
      model: name, source: 'configured', ratio: 1, reference: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
    }])),
    unpriced: new Map(),
  })

  try {
    // While the questions are built the buyer is replaced (another PID and URL) and peerB's native Messages price rises
    // above the cap; its Chat price stays inside it.
    scenario.questionSets.clear()
    scenario.build = async (builtModel) => { scenario.questionSets.add(builtModel) }
    const before = { ...snapshot([offering(peerA, priced(1.5, 3)), offering(peerB, priced(1.5, 3))]), pid: 101, baseUrl: 'http://127.0.0.1:1101' }
    const after = { ...snapshot([offering(peerA, priced(1.5, 3)), offering(peerB, priced(5, 20))]), pid: 202, baseUrl: 'http://127.0.0.1:1202' }
    let reads = 0
    fakes.loadBuyerProxySnapshot = async () => {
      reads += 1
      return reads === 1 ? before : after
    }
    const audited: Array<{ peerId: string; pid: number; baseUrl: string; hasBilling: boolean }> = []
    scenario.audit = async (_model, peerId, context) => {
      const { proxy, billing } = context as { proxy: ReturnType<typeof snapshot>; billing?: unknown }
      audited.push({ peerId, pid: proxy.pid, baseUrl: proxy.baseUrl, hasBilling: billing !== undefined })
    }
    await scenario.run({ fresh: true })
    assert.deepEqual(audited, [{ peerId: peerA, pid: 202, baseUrl: 'http://127.0.0.1:1202', hasBilling: true }])
  } finally {
    setAuditedModelsForTesting({
      'model-a': { upstreamModel: 'vendor/model-a', contrastModels: [] },
      'model-b': { upstreamModel: 'vendor/model-b', contrastModels: [] },
    })
  }
}))

test('manual audits keep running on the on-chain epoch clock after KBF is detached from the verification registry', LANE_TIMEOUT, () => withScenario(async (scenario) => {
  scenario.clientAvailable = true
  scenario.kbfDetached = true
  scenario.assigned = false
  const audited: string[] = []
  scenario.audit = async (model, peerId) => { audited.push(`${model}:${peerId}`) }
  await scenario.run({ all: true })
  assert.ok(audited.length > 0, 'manual --all run audits sellers even when KBF occupies no slot')
  assert.equal(scenario.serviceAuditReads, 0, 'detached manual overview must not query retired KBF disputes')

  // Assigned mode still requires a live KBF slot and rejects a detached module.
  scenario.assigned = true
  await assert.rejects(scenario.run({ all: false }), /no verification registry slot/)
}))

test('verifier run records its outcome and the epoch in the health snapshot, also when it stops before it starts', async () => withScenario(async (scenario) => {
  scenario.assigned = true
  const { loadConfig } = fakeHolder.laneFakes
  fakeHolder.laneFakes['loadConfig'] = async () => loadConfig!()
  const runCommand = async () => {
    const program = new Command().exitOverride().option('--data-dir <path>').option('--config <path>')
    const verifier = program.command('verifier')
    registerVerifierRunCommand(verifier)
    await program.parseAsync(['--data-dir', scenario.dir, '--config', join(scenario.dir, 'config.json'), 'verifier', 'run', '--skip-version-check'], { from: 'user' })
  }
  await runCommand()
  const health = (await readVerifierHealth(scenario.evidenceDir))!
  assert.deepEqual([health.run!.ok, health.epoch!.epoch, health.epoch!.endsAt], [true, EPOCH, scenario.window.endsAt])

  fakeHolder.laneFakes['loadBuyerProxySnapshot'] = async () => { throw new Error('buyer proxy is not connected') }
  await assert.rejects(runCommand(), /buyer proxy is not connected/)
  const failed = (await readVerifierHealth(scenario.evidenceDir))!
  assert.deepEqual([failed.run!.kind, failed.run!.message], ['failed', 'the run stopped with an error'])
}))

/** Runs the real `verifier run` of an auditor with assigned models; returns the run's health and the models it audited. */
async function healthScenario(body: (input: {
  scenario: Scenario
  sells: (...sellers: string[][]) => void
  runCommand: () => Promise<[string, string[], string[]]>
}) => Promise<void>): Promise<void> {
  await withScenario(async (scenario) => {
    scenario.assigned = true
    const { loadConfig } = fakeHolder.laneFakes
    fakeHolder.laneFakes['loadConfig'] = async () => loadConfig!()
    const verdict = computeKbfVerdict({ selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8, targetMatchVector: Array.from({ length: 100 }, () => 1) })
    scenario.firstResult = (model, peerId) => ({
      ...closeCallResult(model, peerId), status: verdict.verdict, stats: { ...verdict.stats, selfCoverage: 1 }, correctProbeCount: 100, incorrectProbeCount: 0, correctRate: 1,
    })
    await body({
      scenario,
      sells: (...sellers) => {
        scenario.snapshots = [snapshot(sellers.map((models, index) => (
          { ...seller(['aa', 'bb', 'cc'][index]!.repeat(20), models), onChainAgentId: 5 + index } as PeerInfo
        )))]
      },
      runCommand: async () => {
        const program = new Command().exitOverride().option('--data-dir <path>').option('--config <path>')
        registerVerifierRunCommand(program.command('verifier'))
        scenario.log.length = 0
        await program.parseAsync(['--data-dir', scenario.dir, '--config', join(scenario.dir, 'config.json'), 'verifier', 'run', '--skip-version-check'], { from: 'user' })
        const { kind, failedModels } = (await readVerifierHealth(scenario.evidenceDir))!.run!
        return [kind, failedModels, [...new Set(scenario.log.filter((line) => line.startsWith('audit')).map((line) => line.match(/model-\w/)![0]))]]
      },
    })
  })
}

test('a failed audit that waits for its retry stays the run\'s outcome until the retry succeeds', async () => healthScenario(async ({ scenario, sells, runCommand }) => {
  sells(['model-a'])
  scenario.audit = async () => { throw new Error('something broke') }
  assert.deepEqual(await runCommand(), ['failed', ['model-a'], ['model-a']], 'its second round finds nothing due')
  scenario.audit = async () => undefined
  assert.deepEqual(await runCommand(), ['failed', ['model-a'], []], 'nothing due')
  sells(['model-a', 'model-b'])
  assert.deepEqual(await runCommand(), ['failed', ['model-a'], ['model-b']], 'only the other model was audited')
  await afterRetrySpacing(async () => {
    assert.deepEqual(await runCommand(), ['ok', [], ['model-a']])
  })
}))

/** Another epoch starts, in which nothing was audited yet. */
function nextEpoch(scenario: Scenario): void {
  const startedAt = Math.floor(Date.now() / 1_000) - 60
  scenario.window = { ...scenario.window, epoch: String(Number(scenario.window.epoch) + 1), startedAt, endsAt: startedAt + 86_400 }
}

test('a failed audit whose retry was given up stays in its epoch and is over in the next', async () => healthScenario(async ({ scenario, sells, runCommand }) => {
  sells(['model-a'])
  scenario.audit = async () => { throw new Error('something broke') }
  assert.deepEqual(await runCommand(), ['failed', ['model-a'], ['model-a']])
  await afterRetrySpacing(async () => {
    sells(['model-c'])
    assert.deepEqual(await runCommand(), ['failed', ['model-a'], []])
    nextEpoch(scenario)
    assert.deepEqual(await runCommand(), ['ok', [], []], 'no seller of an assigned model')
    assert.deepEqual(await runCommand(), ['ok', [], []], 'another idle run changes nothing')
  })
}))

test('a seller\'s own failure that waits for its retry does not hold an auditor failure that is over', async () => healthScenario(async ({ scenario, sells, runCommand }) => {
  sells(['model-a'])
  scenario.audit = async () => { throw new Error('buyer proxy stopped') }
  assert.deepEqual((await runCommand()).slice(0, 2), ['failed', ['model-a']])
  sells(['model-a'], ['model-b'])
  scenario.audit = async () => undefined
  const { firstResult } = scenario
  scenario.firstResult = (model, peerId) => (model === 'model-a' ? firstResult!(model, peerId) : {
    ...closeCallResult(model, peerId), status: 'UNDETERMINED', responseAuthVerified: false,
    outcomeReason: { code: 'transport_error', summary: 'connection reset', retryable: true, source: 'transport', affectedBatchCount: 1, totalBatchCount: 10, nextAction: 'retry later' },
  })
  assert.deepEqual(await runCommand(), ['ok', [], ['model-a', 'model-b']])
}))

test('a run that found no seller to audit does not end a failed question build', async () => healthScenario(async ({ scenario, sells, runCommand }) => {
  sells(['model-a', 'model-b'])
  scenario.build = async () => { throw new Error('401 key rejected') }
  assert.deepEqual(await runCommand(), ['failed', ['model-a', 'model-b'], []])
  scenario.build = async () => undefined
  sells(['model-c'])
  assert.deepEqual(await runCommand(), ['failed', ['model-a', 'model-b'], []])
  assert.deepEqual(await runCommand(), ['failed', ['model-a', 'model-b'], []], 'nor with a run on record')
  sells(['model-a'])
  assert.deepEqual(await runCommand(), ['ok', [], ['model-a']])
}))

test('used-up attempts keep the failure until a run audits again', async () => healthScenario(async ({ scenario, sells, runCommand }) => {
  sells(['model-a'])
  scenario.audit = async () => { throw new Error('buyer proxy stopped') }
  for (let command = 0; command < 3; command += 1) assert.deepEqual((await runCommand()).slice(0, 2), ['failed', ['model-a']])
  assert.deepEqual(await runCommand(), ['failed', ['model-a'], []], 'no attempt is left')
  scenario.audit = async () => undefined
  sells(['model-a', 'model-b'])
  assert.deepEqual(await runCommand(), ['ok', [], ['model-b']])
}))

/** More approved auditors than models, and this one has none in EPOCH or the epoch after it. */
function assignNothing(scenario: Scenario): void {
  scenario.otherAuditors = ['2', '3', '4', '5'].map((digit) => `0x${digit.repeat(40)}`)
}

test('a failed confirmation another auditor took over stays in its epoch and is over in the next', async () => healthScenario(async ({ scenario, sells, runCommand }) => {
  assignNothing(scenario)
  sells(['model-a'])
  scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
  scenario.confirmationsWaitOnDiff = true
  scenario.audit = async () => { throw new Error('buyer proxy stopped') }
  assert.deepEqual((await runCommand()).slice(0, 2), ['failed', ['model-a']])
  scenario.confirmations = []
  assert.deepEqual(await runCommand(), ['failed', ['model-a'], []])
  nextEpoch(scenario)
  assert.deepEqual(await runCommand(), ['ok', [], []])
}))

test('a failed confirmation that waits holds the failure, also after a first look of the same seller', async () => healthScenario(async ({ scenario, sells, runCommand }) => {
  sells(['model-a'])
  assert.deepEqual(await runCommand(), ['ok', [], ['model-a']])
  scenario.confirmations = [{ model: 'model-a', agentId: '5' }]
  scenario.confirmationsWaitOnDiff = true
  scenario.firstReportedAt = Math.floor(Date.now() / 1_000) + 60
  scenario.audit = async () => { throw new Error('buyer proxy stopped') }
  assert.deepEqual((await runCommand()).slice(0, 2), ['failed', ['model-a']])
  scenario.audit = async () => undefined
  sells(['model-a'], ['model-b'])
  assert.deepEqual(await runCommand(), ['failed', ['model-a'], ['model-b']])
}))

test('a run that stopped with an error stays the outcome of an idle run until the next epoch', async () => healthScenario(async ({ scenario, runCommand }) => {
  assignNothing(scenario)
  await runCommand()
  const { loadEpochAuditEvents } = fakeHolder.laneFakes
  fakeHolder.laneFakes['loadEpochAuditEvents'] = () => { throw new Error('something broke') }
  await assert.rejects(runCommand)
  fakeHolder.laneFakes['loadEpochAuditEvents'] = loadEpochAuditEvents!
  assert.deepEqual(await runCommand(), ['failed', [], []])
  nextEpoch(scenario)
  assert.deepEqual(await runCommand(), ['ok', [], []])
}))

test('an RPC error while reading the DIFF hold is still one for the health snapshot', async () => withScenario(async (scenario) => {
  scenario.clientAvailable = true
  scenario.snapshots = [snapshot([{ ...seller('aa'.repeat(20), ['model-a', 'model-b']), onChainAgentId: 5 } as PeerInfo])]
  scenario.recordedDiffs.get = () => { throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' }) }
  await assert.rejects(scenario.run(), (error: Error) => /could not read whether/.test(error.message) && isRpcError(error))
}))

test('a model without a price fails the round also when nothing else is left to audit', async () => withScenario(async (scenario) => {
  const peer = 'aa'.repeat(20)
  scenario.snapshots = [snapshot([seller(peer, ['model-a'])])]
  const verdict = computeKbfVerdict({ selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8, targetMatchVector: Array.from({ length: 100 }, () => 1) })
  scenario.firstResult = (model, peerId) => ({
    ...closeCallResult(model, peerId), status: verdict.verdict, stats: { ...verdict.stats, selfCoverage: 1 }, correctProbeCount: 100, incorrectProbeCount: 0, correctRate: 1,
  })
  scenario.questionSets = new Set(['model-a'])
  await scenario.run()
  const priceCaps = fakeHolder.laneFakes['resolveAuditPriceCaps']! as unknown as (config: unknown, models: string[]) => { caps: Map<string, unknown> }
  fakeHolder.laneFakes['resolveAuditPriceCaps'] = ((config: unknown, models: string[]) => ({
    caps: priceCaps(config, models.filter((model) => model !== 'model-b')).caps, unpriced: new Map([['model-b', 'no reference price']]),
  })) as never
  scenario.log.length = 0
  const outcome = await scenario.run()
  assert.deepEqual(scenario.log.filter((line) => line.startsWith('audit')), [], 'nothing left')
  assert.equal(outcome.left, 0)
  assert.equal(outcome.failed, true)
  assert.deepEqual([...outcome.problems!.failedModels], [['model-b', 'it has no reference price']])
}))

/** The chain a real `submit` works on: the run's own (`createVerificationSuite`), with `provider` and what a submit reads besides. */
function submitSuite(
  scenario: Scenario, provider: Record<string, unknown>,
  { canAct = async () => true, submitModelAudits }: { canAct?: () => Promise<boolean>; submitModelAudits?: () => Promise<{ hash: string; blockNumber: number }> } = {},
): void {
  type Suite = Record<'provider' | 'registry' | 'auditorRegistry' | 'kbf', object>
  const suite = (fakeHolder.laneFakes['createVerificationSuite'] as unknown as () => Suite)()
  fakeHolder.laneFakes['requireVerificationSuite'] = () => ({
    ...suite,
    provider: { ...suite.provider, getNetwork: async () => ({ chainId: 31_337n }), getTransactionCount: async () => 5, ...provider },
    registry: {
      ...suite.registry, currentEpoch: async () => BigInt(EPOCH),
      epochStartTime: async (epoch: bigint) => BigInt(epoch === BigInt(EPOCH) ? scenario.window.startedAt : scenario.window.endsAt),
    },
    auditorRegistry: { ...suite.auditorRegistry, canActAt: canAct },
    agentOwner: async () => AUDITOR,
    kbf: {
      ...suite.kbf, reportKey: async () => `0x${'00'.repeat(32)}`, reportOf: async () => 0, reportChecksOf: async () => 0,
      simulateSubmit: async () => undefined, errorName: () => null, submitModelAudits,
    },
  })
}

test('a submit with no run to send keeps an earlier submit\'s failure and balance in the health snapshot', async () => withScenario(async (scenario) => {
  const { loadConfig } = fakeHolder.laneFakes
  fakeHolder.laneFakes['loadConfig'] = async () => loadConfig!()
  submitSuite(scenario, { getBalance: async () => { throw new Error('RPC down') } })
  await recordSubmitHealth(scenario.evidenceDir, { errors: [{ stage: 'publish', error: new Error('PINATA_JWT is required') }], auditorAddress: AUDITOR, ethBalanceWei: 1n })
  const program = new Command().exitOverride().option('--data-dir <path>').option('--config <path>')
  registerVerifierSubmitCommand(program.command('verifier'))
  await program.parseAsync(['--data-dir', scenario.dir, '--config', join(scenario.dir, 'config.json'), 'verifier', 'submit', '--yes', '--skip-version-check'], { from: 'user' })
  const health = (await readVerifierHealth(scenario.evidenceDir))!
  assert.equal(health.epoch!.epoch, EPOCH, 'this submit did run')
  assert.deepEqual([health.submit!.kind, health.submit!.ethBalanceWei, health.submit!.auditorAddress], ['failed', '1', AUDITOR])

  // A dry run beside a watch leaves the submit's record alone, so a crash of the watch's own submit is still noticed.
  await new Promise((resolve) => setTimeout(resolve, 5))
  const dryRun = new Command().exitOverride().option('--data-dir <path>').option('--config <path>')
  registerVerifierSubmitCommand(dryRun.command('verifier'))
  await dryRun.parseAsync(['--data-dir', scenario.dir, '--config', join(scenario.dir, 'config.json'), 'verifier', 'submit', '--dry-run', '--skip-version-check'], { from: 'user' }).catch(() => undefined)
  assert.deepEqual((await readVerifierHealth(scenario.evidenceDir))!.submit, health.submit)
}))

test('a model a submit sent during a run is not listed as pending again when the run\'s next model ends', async () => withScenario(async (scenario) => {
  scenario.assigned = true
  scenario.maxConcurrentModels = 1
  scenario.snapshots = [snapshot([{ ...seller('aa'.repeat(20), ['model-a', 'model-b']), onChainAgentId: 7 } as PeerInfo])]
  scenario.questionSets = new Set(['model-a', 'model-b'])
  const verdict = computeKbfVerdict({ selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8, targetMatchVector: Array.from({ length: 100 }, () => 1) })
  scenario.firstResult = (model, id) => ({
    ...closeCallResult(model, id), status: verdict.verdict, stats: { ...verdict.stats, selfCoverage: 1 }, correctProbeCount: 100, incorrectProbeCount: 0, correctRate: 1,
  })
  const audited: string[] = []
  let first: string[] | undefined
  scenario.audit = async (model) => {
    audited.push(model)
    if (audited.length !== 2) return
    first = (await readVerifierHealth(scenario.evidenceDir))!.epoch!.unsubmittedModels
    await updateVerifierHealth(scenario.evidenceDir, (current) => ({ epoch: { ...current.epoch!, unsubmittedModels: [] } }))
  }
  await scenario.run({ confirm: true })
  assert.deepEqual(first, [audited[0]])
  assert.deepEqual((await readVerifierHealth(scenario.evidenceDir))!.epoch!.unsubmittedModels, [audited[1]])
}))

test('a submit without a run reads the auditor\'s balance: a low one is recorded before the first result, and a top-up too', async () => withScenario(async (scenario) => {
  const { loadConfig } = fakeHolder.laneFakes
  fakeHolder.laneFakes['loadConfig'] = async () => {
    const config = loadConfig!() as { verifier: object }
    return { ...config, verifier: { ...config.verifier, auditor: AUDITOR } }
  }
  fakeHolder.laneFakes['resolveAuditorSigner'] = () => { throw new Error('nothing to sign') }
  let balance = 1n
  let pending = 0
  let whileReading: () => Promise<unknown> = async () => undefined
  submitSuite(scenario, {
    getBalance: async (address: string) => {
      assert.equal(address, AUDITOR)
      await whileReading()
      return balance
    },
    getTransactionCount: async (_address: string, block: string) => (block === 'pending' ? 5 + pending : 5),
  })
  const submit = async () => {
    await rm(join(scenario.evidenceDir, '.submit.lock'), { recursive: true, force: true })
    const program = new Command().exitOverride().option('--data-dir <path>').option('--config <path>')
    registerVerifierSubmitCommand(program.command('verifier'))
    await program.parseAsync(['--data-dir', scenario.dir, '--config', join(scenario.dir, 'config.json'), 'verifier', 'submit', '--yes', '--skip-version-check'], { from: 'user' })
    const { issues, recovered } = checkVerifier({ health: await readVerifierHealth(scenario.evidenceDir), watchAlive: true }, Date.now())
    return [issues.map(({ type }) => type), recovered.some(({ type }) => type === 'verifier.gas_ok')]
  }
  assert.deepEqual(await submit(), [['verifier.gas_low'], false])
  balance = 10n ** 18n
  // A run beside it finishes a model after this submit looked for runs.
  whileReading = () => updateVerifierHealth(scenario.evidenceDir, (current) => ({
    epoch: { ...current.epoch!, unsubmittedModels: ['model-a'], unsubmittedAddedAt: { 'model-a': Date.now() } },
  }))
  assert.deepEqual(await submit(), [[], true])
  assert.deepEqual((await readVerifierHealth(scenario.evidenceDir))!.epoch!.unsubmittedModels, ['model-a'])

  // An earlier submit's transaction may not be mined yet, so its gas is still in the balance.
  await recordSubmitHealth(scenario.evidenceDir, { errors: [], auditorAddress: AUDITOR, ethBalanceWei: 1n, pendingTxCount: 1 })
  pending = 1
  assert.deepEqual(await submit(), [['verifier.gas_low', 'verifier.submit_failed'], false], 'and stuck for the second submit')
}))

test('a submit whose results are all held reads the balance once and rechecks a stuck transaction before it reports it gone', async () => withScenario(async (scenario) => {
  scenario.clientAvailable = true
  scenario.snapshots = [snapshot([seller('aa'.repeat(20), ['model-a'])])]
  scenario.questionSets = new Set(['model-a'])
  scenario.firstResult = closeCallResult
  await scenario.run()
  assert.equal((await readAuditWindow(scenario.evidenceDir, EPOCH, 'model-a'))?.state, 'open', 'held: its window is still open')

  let pendingTransactions: number | null = 1
  let balance: () => Promise<bigint> = async () => 1n
  let balanceReads = 0
  const { loadConfig } = fakeHolder.laneFakes
  fakeHolder.laneFakes['loadConfig'] = async () => loadConfig!()
  fakeHolder.laneFakes['resolveAuditorSigner'] = async () => ({ wallet: {}, address: AUDITOR, source: 'flag' })
  submitSuite(scenario, {
    getBalance: async () => { balanceReads += 1; return balance() },
    getTransactionCount: async (_address: string, block: string) => {
      if (pendingTransactions === null) throw new Error('RPC down')
      return block === 'pending' ? 5 + pendingTransactions : 5
    },
  })
  const submit = async ({ locked = false } = {}) => {
    // A submit keeps its lock until its process exits.
    if (!locked) await rm(join(scenario.evidenceDir, '.submit.lock'), { recursive: true, force: true })
    const program = new Command().exitOverride().option('--data-dir <path>').option('--config <path>')
    registerVerifierSubmitCommand(program.command('verifier'))
    await program.parseAsync(['--data-dir', scenario.dir, '--config', join(scenario.dir, 'config.json'), 'verifier', 'submit', '--yes', '--no-publish-ipfs', '--skip-version-check'], { from: 'user' })
    const { kind, consecutiveStuckTicks } = (await readVerifierHealth(scenario.evidenceDir))!.submit!
    return [kind, consecutiveStuckTicks]
  }
  await recordSubmitHealth(scenario.evidenceDir, { errors: [], auditorAddress: AUDITOR, pendingTxCount: 1 })
  assert.deepEqual(await submit(), ['stuck_tx', 2], 'still pending')

  // Beside a submit that holds the lock, a manual one does nothing, and leaves the record's time alone.
  const { at } = (await readVerifierHealth(scenario.evidenceDir))!.submit!
  // It waits for that one for ten minutes, which pass here at every look at the clock.
  const realNow = Date.now
  let waited = 0
  Date.now = () => realNow() + (waited += 11 * 60_000)
  await submit({ locked: true })
  Date.now = realNow
  assert.equal((await readVerifierHealth(scenario.evidenceDir))!.submit!.at, at)

  pendingTransactions = null
  assert.deepEqual(await submit(), ['stuck_tx', 2], 'unreadable')
  assert.equal(balanceReads, 0, 'its gas may not be paid yet')
  pendingTransactions = 0
  assert.deepEqual(await submit(), ['ok', 0])

  const saved = async () => (await readVerifierHealth(scenario.evidenceDir))!.submit!.ethBalanceWei
  assert.equal(await saved(), '1')
  balanceReads = 0
  balance = async () => { throw new Error('RPC down') }
  await submit()
  assert.deepEqual([balanceReads, await saved()], [1, '1'], 'an unread balance fails nothing and keeps the last one')
  balance = async () => 10n ** 18n
  await submit()
  assert.equal(await saved(), String(10n ** 18n))
}))

/** A scenario whose `submit` really sends one prepared audit, to a chain the test controls. `submit` returns the gas alerts and recoveries after it. */
async function sendingSubmits(scenario: Scenario) {
  scenario.clientAvailable = true
  scenario.snapshots = [snapshot([seller('aa'.repeat(20), ['model-a'])])]
  scenario.questionSets = new Set(['model-a'])
  scenario.firstResult = closeCallResult
  await scenario.run()

  scenario.agentOwners.set(7, `0x${'99'.repeat(20)}`)
  const service = `0x${'bb'.repeat(32)}`
  const audit = {
    key: 'model-a', model: 'model-a', modelHash: `0x${'aa'.repeat(32)}`, expectedEpoch: BigInt(EPOCH), evidence: { results: [{ agentId: '7', peerId: 'aa'.repeat(20), serviceHash: service, service: 'model-a', verdict: 'SAME', referenceId: 'ref', audit: { evidencePath: '../sellers/7.json' } }], references: [], excluded: [] }, evidenceHash: `0x${'10'.repeat(32)}`,
    evidencePath: join(scenario.evidenceDir, 'audit.json'), results: [{ agentId: 7n, serviceHash: service, verdict: verifierVerdict('SAME') }],
    references: [], auditEvidencePaths: [], referenceEvidence: [], auditedAt: { [resultTimeKey(7n, service)]: scenario.window.startedAt + 1 },
    readings: { [resultTimeKey(7n, service)]: { readings: [{ check: 'kbf', subject: 'model', outcome: 'pass' }], questions: 'SAME', confirming: null } },
  }
  fakeHolder.laneFakes['prepareModelAudits'] = async () => ({ audits: [audit], excluded: [], decisions: [], alreadyOnChain: [], heldBack: [] })
  const chain = {
    audit,
    send: async (): Promise<{ hash: string; blockNumber: number }> => ({ hash: `0x${'02'.repeat(32)}`, blockNumber: 42 }),
    sends: 0,
    pending: 0,
    /** The block of every balance read. */
    reads: [] as unknown[],
    approved: async () => true,
  }
  const { loadConfig } = fakeHolder.laneFakes
  fakeHolder.laneFakes['loadConfig'] = async () => loadConfig!()
  fakeHolder.laneFakes['resolveAuditorSigner'] = async () => ({ wallet: { getAddress: async () => AUDITOR }, address: AUDITOR, source: 'keystore' })
  submitSuite(scenario, {
    getBalance: async (_address: string, block?: number) => { chain.reads.push(block); return 10n ** 18n },
    getTransactionCount: async (_address: string, block: string) => (block === 'pending' ? 5 + chain.pending : 5),
  }, {
    canAct: () => chain.approved(),
    submitModelAudits: async () => { chain.sends += 1; return chain.send() },
  })
  const submit = async () => {
    await rm(join(scenario.evidenceDir, '.submit.lock'), { recursive: true, force: true })
    const program = new Command().exitOverride().option('--data-dir <path>').option('--config <path>')
    registerVerifierSubmitCommand(program.command('verifier'))
    await program.parseAsync(['--data-dir', scenario.dir, '--config', join(scenario.dir, 'config.json'), 'verifier', 'submit', '--yes', '--no-publish-ipfs', '--skip-version-check'], { from: 'user' })
    const { issues, recovered } = checkVerifier({ health: await readVerifierHealth(scenario.evidenceDir), watchAlive: true }, Date.now())
    return [...issues, ...recovered].map(({ type }) => type as string).filter((type) => type.startsWith('verifier.gas_'))
  }
  return { chain, submit }
}

test('a submit that sends never saves a balance from before its transactions', async () => withScenario(async (scenario) => {
  const { chain, submit } = await sendingSubmits(scenario)
  await recordSubmitHealth(scenario.evidenceDir, { errors: [], auditorAddress: AUDITOR, ethBalanceWei: 1n })
  chain.send = async () => { throw new ReceiptWaitTimeoutError([`0x${'01'.repeat(32)}`], 1) }
  assert.deepEqual([await submit(), chain.sends, chain.reads], [['verifier.gas_low'], 1, []], 'sent, but not mined in time')
  chain.send = async () => { throw new Error('the connection was lost') }
  assert.deepEqual([await submit(), chain.sends, chain.reads], [['verifier.gas_low'], 2, []], 'perhaps sent')
  chain.pending = 1
  assert.deepEqual([await submit(), chain.sends, chain.reads], [['verifier.gas_low'], 2, []], 'still not mined')
  // Stopped before it looks for pending transactions itself, also when the snapshot knows of none.
  chain.approved = async () => { throw Object.assign(new Error('late'), { code: 'TIMEOUT' }) }
  for (const pendingTxCount of [1, 0]) {
    await updateVerifierHealth(scenario.evidenceDir, ({ submit: last }) => ({ submit: { ...last!, pendingTxCount } }))
    await assert.rejects(submit(), /late/)
    assert.deepEqual([(await readVerifierHealth(scenario.evidenceDir))!.submit!.ethBalanceWei, chain.reads], ['1', []])
  }
  chain.approved = async () => true
  chain.pending = 0
  chain.send = async () => { throw new Error('insufficient funds for gas * price + value') }
  assert.deepEqual([await submit(), chain.sends, chain.reads.splice(0)], [['verifier.gas_out'], 3, [undefined]], 'refused, so nothing was sent')
  chain.send = async () => ({ hash: `0x${'02'.repeat(32)}`, blockNumber: 42 })
  assert.deepEqual([await submit(), chain.sends, chain.reads], [['verifier.gas_ok'], 4, [42]], 'mined: the balance at its block')
}))

test('a model a run finishes while a submit sends the others is reported lost when the epoch ends first', async () => withScenario(async (scenario) => {
  const { chain, submit } = await sendingSubmits(scenario)
  const [manifest] = await runManifests(scenario)
  const path = join(scenario.evidenceDir, 'runs', `${manifest!.runId}.json`)
  chain.send = async () => {
    await writeFile(path, JSON.stringify({ ...manifest!, models: [...manifest!.models, { ...manifest!.models[0]!, model: 'model-late', resultCount: 1 }] }))
    await updateVerifierHealth(scenario.evidenceDir, (current) => ({
      epoch: epochHealth(current.epoch, { epoch: EPOCH, endsAt: scenario.window.endsAt, addUnsubmittedModels: ['model-late'] }),
    }))
    return { hash: `0x${'02'.repeat(32)}`, blockNumber: 42 }
  }
  await submit()
  assert.equal(chain.sends, 1)
  assert.deepEqual((await readVerifierHealth(scenario.evidenceDir))!.epoch!.unsubmittedModels, ['model-late'])
  const notice = await warnUnsentPreviousEpoch(scenario.evidenceDir, BigInt(EPOCH) + 1n, () => undefined, async () => false)
  assert.deepEqual(notice, { epoch: EPOCH, summary: '1 run(s) were never submitted in full' })

  // The next submit of the epoch reads the run with the model.
  chain.audit.evidenceHash = `0x${'11'.repeat(32)}`
  chain.send = async () => ({ hash: `0x${'03'.repeat(32)}`, blockNumber: 43 })
  await submit()
  assert.equal(await warnUnsentPreviousEpoch(scenario.evidenceDir, BigInt(EPOCH) + 1n, () => undefined, async () => false), null)
}))

test('only a run that read a deposit covering a new channel ends an earlier shortfall', async () => {
  const RESERVE = 1_000_000n
  const cases: Array<{ name: string; open: boolean; available: bigint; ends: boolean }> = [
    { name: 'nothing left, but the seller\'s channel is open', open: true, available: 0n, ends: false },
    { name: 'covers one channel', open: true, available: RESERVE, ends: true },
    { name: 'covers the new channel', open: false, available: RESERVE, ends: true },
  ]
  for (const { name, open, available, ends } of cases) await withScenario(async (scenario) => {
    const peerId = 'aa'.repeat(20)
    scenario.assigned = true
    scenario.snapshots = [snapshot([seller(peerId, ['model-a'])])]
    scenario.questionSets = new Set(['model-a'])
    const loadConfig = fakeHolder.laneFakes['loadConfig'] as unknown as () => object
    fakeHolder.laneFakes['loadConfig'] = async () => ({
      ...loadConfig(), payments: { maxReserveAmountUsdc: String(RESERVE), crypto: { chainId: 'base-local' } },
    })
    fakeHolder.laneFakes['loadCryptoContext'] = async () => ({ address: AUDITOR })
    fakeHolder.laneFakes['openChannelStore'] = () => ({ getActiveChannelsByBuyer: () => (open ? [{ peerId }] : []), close: () => undefined })
    let deposits = 0
    fakeHolder.laneFakes['createDepositsClient'] = () => ({ getBuyerBalance: async () => { deposits += 1; return { available } } })
    const short = () => recordRunHealth(scenario.evidenceDir, { failedModels: new Map(), depositShortfall: '$2.00 needed' })
    const shortfall = async () => (await readVerifierHealth(scenario.evidenceDir))!.run!.depositShortfall
    const verdict = computeKbfVerdict({ selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8, targetMatchVector: Array.from({ length: 100 }, () => 1) })
    scenario.firstResult = (model, id) => ({
      ...closeCallResult(model, id), status: verdict.verdict, stats: { ...verdict.stats, selfCoverage: 1 }, correctProbeCount: 100, incorrectProbeCount: 0, correctRate: 1,
    })
    await short()
    let duringAudit: string | null | undefined
    scenario.audit = async () => { duringAudit = await shortfall() }
    await scenario.run({ confirm: true })
    assert.equal(deposits, open ? 1 : 2, `${name}: read again before a new channel opens`)
    assert.equal(duringAudit, ends ? null : '$2.00 needed', name)

    // The same epoch again: every seller is finished, so no deposit is read.
    await short()
    scenario.log.length = 0
    await scenario.run({ confirm: true })
    assert.deepEqual(scenario.log.filter((line) => line.startsWith('audit')), [], 'nothing left')
    assert.equal(await shortfall(), '$2.00 needed')
  })
})

test('a run records its confirmation scan, counting from the scan\'s start', async () => withScenario(async (scenario) => {
  scenario.assigned = true
  await updateVerifierHealth(scenario.evidenceDir, () => ({
    epoch: { epoch: EPOCH, endsAt: scenario.window.endsAt, unsubmittedModels: [], confirmation: { endsAt: 2, checkedAt: 1_000, chainNow: 1 } },
  }))
  let eventsReadAt = 0
  fakeHolder.laneFakes['loadEpochAuditEvents'] = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    eventsReadAt = Date.now()
    return []
  }
  await scenario.run({ confirm: true })
  const { confirmation } = (await readVerifierHealth(scenario.evidenceDir))!.epoch!
  assert.equal(confirmation!.endsAt, null)
  assert.ok(eventsReadAt > 0 && confirmation!.checkedAt < eventsReadAt && confirmation!.checkedAt > 1_000)
}))

test('a run of watch --no-submit reports the previous epoch\'s unsubmitted results, once', async () => withScenario(async (scenario) => {
  scenario.assigned = true
  scenario.snapshots = [snapshot([seller('aa'.repeat(20), ['model-a'])])]
  scenario.questionSets = new Set(['model-a'])
  const lostEpoch = (BigInt(scenario.window.epoch) - 1n).toString()
  const runId = `0x${'e'.repeat(64)}`
  await mkdir(join(scenario.evidenceDir, 'runs'), { recursive: true })
  await writeFile(join(scenario.evidenceDir, 'runs', `${runId}.json`), JSON.stringify({
    version: 1, kind: 'antseed-verifier-run-manifest', runId, state: 'completed', epoch: lostEpoch, epochSource: 'onchain',
    startedAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T01:00:00.000Z', models: [], modelOrder: [],
  }))
  const lost = async () => (await readVerifierHealth(scenario.evidenceDir))?.submit?.unsentPreviousEpoch ?? null

  const previous = process.env['ANTSEED_VERIFIER_WATCH']
  try {
    process.env['ANTSEED_VERIFIER_WATCH'] = '1'
    await scenario.run({ confirm: true })
    assert.equal(await lost(), null, 'a watch that submits leaves it to its submit step')
    process.env['ANTSEED_VERIFIER_WATCH'] = 'no-submit'
    // Also when the auditor was removed since, so the run itself stops.
    scenario.approved = async () => false
    await assert.rejects(scenario.run({ confirm: true }))
    assert.equal((await lost())?.epoch, lostEpoch)
  } finally {
    if (previous === undefined) delete process.env['ANTSEED_VERIFIER_WATCH']
    else process.env['ANTSEED_VERIFIER_WATCH'] = previous
  }
  assert.equal(await unsentEpochRuns(scenario.evidenceDir, lostEpoch), null, 'marked as reported')
}))

test('an audit-only run records newly completed submittable models so deadline alerts fire without submit', async () => withScenario(async (scenario) => {
  scenario.assigned = true
  const peer = 'aa'.repeat(20)
  scenario.snapshots = [snapshot([{ ...seller(peer, ['model-a']), onChainAgentId: 7 } as PeerInfo])]
  const verdict = computeKbfVerdict({ selfHamming: 30, selfTotal: 300, minCoverage: 0.5, minDiffCoverage: 0.8, targetMatchVector: Array.from({ length: 100 }, () => 1) })
  scenario.firstResult = (model, peerId) => ({
    ...closeCallResult(model, peerId), agentId: '7', status: verdict.verdict, stats: { ...verdict.stats, selfCoverage: 1 },
    correctProbeCount: 100, incorrectProbeCount: 0, correctRate: 1,
  })
  scenario.questionSets = new Set(['model-a'])
  await scenario.run({ confirm: true })
  const health = (await readVerifierHealth(scenario.evidenceDir))!
  assert.deepEqual(health.epoch!.unsubmittedModels, ['model-a'])
  // Entering the last 2 hours of the epoch without running submit must raise verifier.deadline_risk.
  const nearEndMs = (scenario.window.endsAt - 3_600) * 1_000
  const checked = checkVerifier({ health, watchAlive: true }, nearEndMs)
  assert.deepEqual(checked.issues.map((issue) => issue.type), ['verifier.deadline_risk'])
  assert.match(checked.issues[0]!.message, /model-a/)
}))
