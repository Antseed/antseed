import { z } from 'zod'
import {
  CANONICAL_KBF_DOMAINS,
  type CanonicalKbfDomainKey,
} from './canonical-kbf-domains.js'
import { findAuditedModelKey } from './audited-models.js'

const PEER_ID_PATTERN = /^[0-9a-fA-F]{40}$/
const canonicalDomainKeys = new Set<string>(CANONICAL_KBF_DOMAINS.map((domain) => domain.key))

const nonEmptyStringSchema = z.string().trim().min(1, 'must be a non-empty string')
const positiveIntegerSchema = z.number().int().min(1, 'must be an integer >= 1')
const probeCountSchema = z.number().int()
  .min(10, 'must be a multiple of 10 from 10 through 500')
  .max(500, 'must be a multiple of 10 from 10 through 500')
  .multipleOf(10, 'must be a multiple of 10 from 10 through 500')

const canonicalDomainSchema = z.custom<CanonicalKbfDomainKey>(
  (value) => typeof value === 'string' && canonicalDomainKeys.has(value),
  'must be a canonical KBF domain',
)

function strictObject<T extends z.ZodRawShape>(shape: T): z.ZodObject<T> {
  return z.object(shape).strict()
}

function uniqueStringsSchema(invalidMessage: string, duplicateMessage: string) {
  return z.array(z.unknown()).superRefine((values, context) => {
    if (values.some((value) => typeof value !== 'string' || value.trim().length === 0)) {
      context.addIssue({ code: 'custom', message: invalidMessage })
      return
    }
    const normalized = values.map((value) => (value as string).trim().toLowerCase())
    if (new Set(normalized).size !== normalized.length) {
      context.addIssue({ code: 'custom', message: duplicateMessage })
    }
  }).transform((values) => values as string[])
}

export const VerifierModelPricingSchema = strictObject({
  inputUsdPerMillion: z.number().finite().min(0, 'must be a finite number >= 0'),
  outputUsdPerMillion: z.number().finite().min(0, 'must be a finite number >= 0'),
})

export const VerifierAntseedReferenceRouteSchema = strictObject({
  type: z.literal('antseed'),
  service: nonEmptyStringSchema,
  peerId: z.string().regex(PEER_ID_PATTERN, 'must be a 40-character hex peer id'),
  pricing: VerifierModelPricingSchema,
})

/**
 * Pins the reference endpoint's upstream provider (OpenRouter `provider`
 * routing with `allow_fallbacks: false`), so the reference is always served by
 * the same hardware and quantization. An epoch's first build leaves out the
 * providers OpenRouter no longer lists for the model (`listedProviderOrder`).
 */
export const VerifierReferenceProviderSchema = strictObject({
  order: uniqueStringsSchema(
    'must be a non-empty string array',
    'must not contain duplicates',
  ).refine((values) => values.length > 0, 'must list at least one provider'),
})

const VerifierApiUpstreamSchema = strictObject({
  type: z.enum(['openrouter', 'openai', 'anthropic']),
  baseUrl: nonEmptyStringSchema,
  apiKey: z.string().optional(),
  apiKeyEnv: nonEmptyStringSchema.optional(),
})

/**
 * One Antseed seller, reached through the local buyer proxy and pinned to its peer id.
 * Only use a seller you trust: if it serves a different model, the reference is wrong too.
 */
const VerifierAntseedUpstreamSchema = strictObject({
  type: z.literal('antseed'),
  peerId: z.string().regex(PEER_ID_PATTERN, 'must be a 40-character hex peer id'),
})

/**
 * A named source of reference answers: OpenRouter, any OpenAI-compatible Chat
 * Completions API, the native Anthropic Messages API, or a trusted Antseed seller.
 */
export const VerifierUpstreamSchema = z.discriminatedUnion('type', [
  VerifierApiUpstreamSchema,
  VerifierAntseedUpstreamSchema,
])

/** Sends a model's own reference requests to a named upstream instead of `referenceEndpoint`. */
export const VerifierModelUpstreamSchema = strictObject({
  name: nonEmptyStringSchema,
  /** Model id on that upstream (the seller's service for `antseed`); defaults to `upstreamModel`. */
  model: nonEmptyStringSchema.optional(),
  /** What the seller charges; required for an `antseed` upstream. */
  pricing: VerifierModelPricingSchema.optional(),
})

const excludedDomainsSchema = z.array(canonicalDomainSchema).superRefine((domains, context) => {
  if (new Set(domains).size !== domains.length) {
    context.addIssue({ code: 'custom', message: 'must not contain duplicates' })
  }
  if (domains.length >= CANONICAL_KBF_DOMAINS.length) {
    context.addIssue({ code: 'custom', message: 'must leave at least one canonical KBF domain enabled' })
  }
})

const modelSettingsShape = {
  pricing: VerifierModelPricingSchema.optional(),
  referenceRoute: VerifierAntseedReferenceRouteSchema.optional(),
  referenceProvider: VerifierReferenceProviderSchema.optional(),
  upstream: VerifierModelUpstreamSchema.optional(),
  contrastModels: uniqueStringsSchema(
    'must be a string array when provided',
    'must not contain duplicates',
  ).optional(),
  excludedDomains: excludedDomainsSchema.optional(),
}

/**
 * Optional settings for one built-in audited model (`verifier.models.<model>`). The model list
 * itself and each model's reference id are built in (`audited-models.ts`).
 */
export const VerifierModelSettingsSchema = strictObject({
  ...modelSettingsShape,
  /** No longer supported: every auditor audits every model assigned to it. */
  enabled: z.unknown().optional(),
})

/** A built-in audited model merged with the verifier's settings for it. */
export const VerifierReferenceModelSchema = strictObject({
  ...modelSettingsShape,
  serviceAliases: uniqueStringsSchema(
    'must be a string array when provided',
    'must not duplicate the model service or another alias',
  ).optional(),
  upstreamModel: nonEmptyStringSchema,
})

export const VerifierContrastModelSchema = strictObject({
  enabled: z.boolean().optional(),
  upstreamModel: nonEmptyStringSchema,
  pricing: VerifierModelPricingSchema,
  capabilityRank: z.number().finite().min(0, 'must be a finite number >= 0'),
})

export const VerifierContrastSelectionSchema = strictObject({
  catalogSource: z.literal('openrouter').optional(),
  inputWeight: z.number().finite().min(0).max(1).optional(),
  maxPriceRatio: z.number().finite().positive().max(1).optional(),
  maxModels: z.number().int().min(1).max(3).optional(),
  minimumIntelligenceIndex: z.number().finite().min(0).optional(),
})

const contrastModelBankSchema = z.record(z.string(), VerifierContrastModelSchema)
  .refine((models) => Object.keys(models).length > 0, 'must not be empty')

export const VerifierReferenceEndpointSchema = strictObject({
  baseUrl: nonEmptyStringSchema,
  apiKey: z.string().optional(),
  apiKeyEnv: nonEmptyStringSchema.optional(),
  sourceId: nonEmptyStringSchema,
  trust: z.enum(['smoke', 'trusted']),
  antseedPeerId: z.string().regex(PEER_ID_PATTERN, 'must be a 40-character hex peer id').optional(),
  /** No longer supported: the audited model list is built in. Per-model settings go in `verifier.models`. */
  models: z.unknown().optional(),
  contrastModelBank: contrastModelBankSchema.optional(),
})

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/

/**
 * Seller activity audits (`verifier activity`). Separate from the KBF settings: nothing here enters the
 * KBF rules fingerprint, so changing it never splits KBF auditors.
 */
export const VerifierActivitySchema = strictObject({
  /**
   * Buyer identity (`antseed buyer identity`) the canary probes pay with, sent as `x-antseed-buyer-identity`.
   * Keep it for probes only: its channels are the GOOD proofs, and a seller must not recognise it.
   */
  buyerIdentity: nonEmptyStringSchema.optional(),
  /** Base URL of the running buyer the probes go through (default http://127.0.0.1:8377). */
  buyerUrl: z.string().trim().url('must be a URL').optional(),
  /** Store module index of the quorum (canary) audit. */
  quorumModule: z.number().int().min(0).max(15).optional(),
  /** Store module index of the captive-base state audit. */
  captiveModule: z.number().int().min(0).max(15).optional(),
  /** Store module index of the established-buyers state audit. */
  establishedModule: z.number().int().min(0).max(15).optional(),
  /** Services per seller the canary probes, highest settled revenue first (default 3). */
  topServices: z.number().int().min(1).max(10).optional(),
  /** Buyers per witness chunk transaction (default 40). */
  witnessChunkSize: z.number().int().min(1).max(200).optional(),
  /** Most probe requests one canary sends to reach the contract's minimum probe spend (default 8). */
  maxProbeRequests: z.number().int().min(1).max(50).optional(),
  /** Blocks one settlement scan looks back before the epoch, to find each channel's earlier cumulative (default 302,400: 7 days). */
  settlementLookbackBlocks: positiveIntegerSchema.optional(),
})

export const VerifierConfigSchema = strictObject({
  /** Seller activity audits; see `VerifierActivitySchema`. */
  activity: VerifierActivitySchema.optional(),
  /** Auditor address used by `verifier run` for model assignment and by `submit`/`rewards`. */
  auditor: z.string().trim().regex(ADDRESS_PATTERN, 'must be a 0x-prefixed 20-byte address').optional(),
  /** Encrypted JSON keystore (e.g. a Foundry keystore) that signs `submit` and `rewards --claim`. */
  keystore: nonEmptyStringSchema.optional(),
  referencesDir: nonEmptyStringSchema.optional(),
  banksDir: nonEmptyStringSchema.optional(),
  evidenceDir: nonEmptyStringSchema.optional(),
  probeRequestTimeoutMs: positiveIntegerSchema.optional(),
  responseAuthWaitTimeoutMs: positiveIntegerSchema.optional(),
  auditMaxConcurrentModels: positiveIntegerSchema.optional(),
  auditMaxConcurrentPeersPerModel: positiveIntegerSchema.optional(),
  auditMaxConcurrentBatches: positiveIntegerSchema.optional(),
  auditMaxConcurrentBatchesPerPeer: positiveIntegerSchema.optional(),
  auditConcurrencyPromotionLatencyMs: positiveIntegerSchema.optional(),
  /**
   * Most blocks one `eth_getLogs` request of the verifier spans (default 1,000, which every public Base
   * RPC accepts). A keyed RPC that allows wider ranges needs fewer requests for the first scan of a
   * data dir; later scans only read new blocks (`verifier/event-cache.ts`).
   */
  logQueryChunkBlocks: positiveIntegerSchema.optional(),
  /** How long one seller audit waits for its next answered batch before it gives up (default 10 minutes). */
  auditPeerTimeoutMs: positiveIntegerSchema.optional(),
  /** The longest one seller audit may take in total, while the seller keeps answering (default 60 minutes). */
  auditPeerMaxTimeoutMs: positiveIntegerSchema.optional(),
  /**
   * Close calls (first-audit p-value from 0.005 up to 0.20) get extra sets of never-seen probes and
   * are decided on the sets pooled: 2 (default, `kbf-extension-v2`: a second extra set when the first
   * pooled look is still a close call), 1 (`kbf-extension-v1`: one extra set) or 0 for the single-look rule.
   */
  closeCallExtensions: z.number().int().min(0).max(2).optional(),
  /**
   * Epochs after a recorded DIFF in which the seller's service is not audited, so nothing can clear
   * the DIFF before then (`diff-hold.ts`). 1 (default): a DIFF from epoch N stands through N+1 and the
   * seller is audited again in N+2. 0 audits it again in the next epoch. Every auditor must use the same value.
   */
  diffHoldEpochs: z.number().int().min(0).max(4).optional(),
  /**
   * The tokenizer pre-check before a seller's questions (`tokenizer-precheck.ts`): a seller whose signed input
   * tokens are not the audited model's is DIFF. The questions and the other tests still run (`all-tests-v1`). On by
   * default; false audits every seller without it. Every auditor must use the same value.
   */
  tokenizerPrecheck: z.boolean().optional(),
  /**
   * The output-token checks after a seller's questions, the cap check and the echo check (`output-cap.ts`,
   * `output-echo.ts`): a seller that bills beyond the reply limit it was given, with an answer that measures more than
   * twice that limit, or that bills output the model did not write, is DIFF. Every test still runs (`all-tests-v1`).
   * On by default. Every auditor must use the same value.
   */
  outputChecks: z.boolean().optional(),
  /**
   * The randomness check (FLIPS, `flips.ts`), last in every audit. On by default. Whether it counts toward the verdict is
   * not a setting: the table of which tests count (`AUDIT_TEST_COUNTS`) records it only for now. Every auditor must use
   * the same value.
   */
  flips: z.boolean().optional(),
  /**
   * The billing check after a seller's questions (`billing.ts`): a multi-turn agent conversation in the seller's own
   * API, judged from its signed usage. A seller that bills it beyond what was sent and delivered, or reports cache usage
   * no cache can produce, is DIFF; its cache recognition is report and routing evidence only.
   * On by default. Every auditor must use the same value.
   */
  billing: z.boolean().optional(),
  /**
   * Retired: a first DIFF is no longer rechecked by the same auditor but confirmed by another one.
   * Accepted and ignored so configs written for earlier releases still load.
   */
  diffConfirmationRuns: z.unknown().optional(),
  /**
   * Sellers are audited only when their price for a model is at most its reference price
   * (OpenRouter by default) times this ratio: 1 (default) is the reference price, 1.1 allows 10% more.
   */
  auditPriceRatio: z.number().finite().positive('must be a finite number > 0').optional(),
  contrastSelection: VerifierContrastSelectionSchema.optional(),
  upstreams: z.record(z.string(), VerifierUpstreamSchema).optional(),
  referenceEndpoint: VerifierReferenceEndpointSchema.optional(),
  models: z.record(z.string(), VerifierModelSettingsSchema).optional(),
  /**
   * Testing only: audit just these built-in models instead of all of them, so `verifier run`,
   * `verifier watch` and the round-robin assignment cover only these. Every auditor in a test must
   * use the same list (the assignment depends on it); never set it on a production verifier.
   */
  testModels: z.array(z.string().min(1)).min(1).optional(),
  /**
   * Testing only: a dry run on a local fork publishes its evidence into `directory` instead of IPFS, and `verifier run`
   * and `submit` read other auditors' evidence from `gatewayUrl` (a local HTTP server over that directory) instead of
   * the public gateways (`test-publication.ts`). Refused unless the chain RPC is on this machine; never set it on a
   * production verifier.
   */
  testPublication: z.object({
    directory: z.string().min(1),
    gatewayUrl: z.string().url(),
  }).strict().optional(),
  /**
   * Testing only: shorter waits for a dry run on a local fork (`test-timing.ts`), each optional: a failed seller's retry
   * (`sellerRetrySpacingSeconds`, rules 30 minutes), the delay before a confirmation may start
   * (`confirmationMinDelaySeconds`, 1 hour), an undecided confirmation's next attempt
   * (`confirmationRecheckSpacingSeconds`, 10 minutes) and a confirmer's turn (`confirmationWindowSeconds`, 12 hours).
   * Read at run time only: the rules and their hash keep the production values. Refused unless the chain RPC is on this
   * machine; never set it on a production verifier. Every auditor in a test must use the same values.
   */
  testTiming: z.object({
    sellerRetrySpacingSeconds: positiveIntegerSchema.optional(),
    confirmationMinDelaySeconds: positiveIntegerSchema.optional(),
    confirmationRecheckSpacingSeconds: positiveIntegerSchema.optional(),
    confirmationWindowSeconds: positiveIntegerSchema.optional(),
  }).strict().optional(),
  referenceMaxRequestsPerBuild: positiveIntegerSchema.optional(),
  referenceBatchRetryCount: z.number().int().min(0, 'must be an integer >= 0').optional(),
  referenceRetryBaseDelayMs: positiveIntegerSchema.optional(),
  referenceMaxNoProgressRounds: positiveIntegerSchema.optional(),
  referenceSelfTestRuns: positiveIntegerSchema.optional(),
  /**
   * KBF layout-filter passes for new banks (default 2; 0 turns it off). Each pass re-asks the pool of
   * new probes in single-domain batches of ten and drops probes whose answer moves. A bank keeps its
   * own setting. Part of the audit rules: see `verifierRuleOverrides`.
   */
  referenceLayoutFilterPasses: z.number().int().min(0, 'must be an integer >= 0').optional(),
  /**
   * When no thinking-suppression strategy works for a reference model, keep building in
   * "bare" mode with a 50x token budget instead of stopping (KBF reference code: --allow-thinking).
   */
  referenceAllowThinking: z.boolean().optional(),
  referenceMaxConcurrentRequests: positiveIntegerSchema.optional(),
  referenceMaxConcurrentRequestsPerModel: positiveIntegerSchema.optional(),
  referenceMinimumProbeCount: probeCountSchema.optional(),
  referenceMaximumProbeCount: probeCountSchema.optional(),
  referenceProbeStep: probeCountSchema.optional(),
  referenceMinimumStatisticalPower: z.number().finite().positive().max(1).optional(),
}).superRefine((config, context) => {
  const minimumProbeCount = config.referenceMinimumProbeCount ?? 100
  const maximumProbeCount = config.referenceMaximumProbeCount ?? 500
  const probeStep = config.referenceProbeStep ?? 10
  if (minimumProbeCount > maximumProbeCount) {
    context.addIssue({
      code: 'custom',
      path: ['referenceMinimumProbeCount'],
      message: 'must not exceed referenceMaximumProbeCount',
    })
  } else if ((maximumProbeCount - minimumProbeCount) % probeStep !== 0) {
    context.addIssue({
      code: 'custom',
      path: ['referenceProbeStep'],
      message: 'must divide the configured probe-count range',
    })
  }

  const endpoint = config.referenceEndpoint
  const usesOpenRouterCatalog = config.contrastSelection?.catalogSource === 'openrouter'
    || (config.contrastSelection?.catalogSource === undefined && endpoint?.contrastModelBank === undefined)
  const maxContrastModels = config.contrastSelection?.maxModels ?? 3
  if (config.contrastSelection?.catalogSource === 'openrouter' && endpoint?.contrastModelBank !== undefined) {
    context.addIssue({
      code: 'custom',
      path: ['referenceEndpoint', 'contrastModelBank'],
      message: 'must be omitted when contrastSelection.catalogSource is "openrouter"',
    })
  }
  if (endpoint?.models !== undefined) {
    context.addIssue({
      code: 'custom',
      path: ['referenceEndpoint', 'models'],
      message: 'is no longer supported: the audited model list is built into the CLI. '
        + 'Remove it and put per-model settings (upstream, referenceProvider, contrastModels, excludedDomains) in verifier.models',
    })
  }

  const settingsKeys = new Map<string, string>()
  for (const service of Object.keys(config.models ?? {})) {
    const key = findAuditedModelKey(service)
    if (!key) {
      context.addIssue({
        code: 'custom',
        path: ['models', service],
        message: 'is not an audited model; the audited model list is built into the CLI',
      })
    } else if (settingsKeys.has(key)) {
      context.addIssue({
        code: 'custom',
        path: ['models', service],
        message: `configures the same model as verifier.models.${settingsKeys.get(key)}`,
      })
    } else {
      settingsKeys.set(key, service)
    }
  }

  for (const [service, model] of Object.entries(config.models ?? {})) {
    const modelPath = ['models', service] as const
    if (model.enabled !== undefined) {
      context.addIssue({
        code: 'custom',
        path: [...modelPath, 'enabled'],
        message: 'is no longer supported: an auditor audits every model assigned to it. Remove it',
      })
    }
    if (model.referenceProvider && model.referenceRoute) {
      context.addIssue({
        code: 'custom',
        path: [...modelPath, 'referenceProvider'],
        message: 'must be omitted when referenceRoute sends reference requests through an Antseed peer',
      })
    }
    if (model.upstream) {
      const upstream = config.upstreams?.[model.upstream.name]
      if (!upstream) {
        context.addIssue({
          code: 'custom',
          path: [...modelPath, 'upstream', 'name'],
          message: 'must name an entry in verifier.upstreams',
        })
      }
      if (model.referenceRoute) {
        context.addIssue({
          code: 'custom',
          path: [...modelPath, 'upstream'],
          message: 'must be omitted when referenceRoute sends reference requests through an Antseed peer',
        })
      }
      if (model.referenceProvider && upstream && upstream.type !== 'openrouter') {
        context.addIssue({
          code: 'custom',
          path: [...modelPath, 'referenceProvider'],
          message: 'is only supported with an openrouter upstream',
        })
      }
      if (upstream?.type === 'antseed' && !model.upstream.pricing) {
        context.addIssue({
          code: 'custom',
          path: [...modelPath, 'upstream', 'pricing'],
          message: 'is required for an antseed upstream',
        })
      }
    }
    if ((model.contrastModels?.length ?? 0) > maxContrastModels) {
      context.addIssue({
        code: 'custom',
        path: [...modelPath, 'contrastModels'],
        message: `must contain at most ${maxContrastModels} entries`,
      })
    }
    if (usesOpenRouterCatalog && model.pricing !== undefined) {
      context.addIssue({
        code: 'custom',
        path: [...modelPath, 'pricing'],
        message: 'must be omitted when contrast models come from the OpenRouter catalog',
      })
    }
  }
})

export type VerifierCLIConfig = z.infer<typeof VerifierConfigSchema>
export type VerifierActivityConfig = z.infer<typeof VerifierActivitySchema>
export type VerifierContrastSelectionConfig = z.infer<typeof VerifierContrastSelectionSchema>
export type VerifierModelPricingConfig = z.infer<typeof VerifierModelPricingSchema>
export type VerifierAntseedReferenceRouteConfig = z.infer<typeof VerifierAntseedReferenceRouteSchema>
export type VerifierReferenceProviderConfig = z.infer<typeof VerifierReferenceProviderSchema>
export type VerifierReferenceModelConfig = z.infer<typeof VerifierReferenceModelSchema>
export type VerifierModelSettings = z.infer<typeof VerifierModelSettingsSchema>
export type VerifierContrastModelConfig = z.infer<typeof VerifierContrastModelSchema>
export type VerifierUpstreamConfig = z.infer<typeof VerifierUpstreamSchema>
export type VerifierReferenceEndpointConfig = z.infer<typeof VerifierReferenceEndpointSchema>

function formatConfigPath(rootPath: string, issuePath: PropertyKey[]): string {
  let formatted = rootPath
  for (const segment of issuePath) {
    if (typeof segment === 'number') {
      formatted += `[${segment}]`
    } else if (typeof segment === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(segment)) {
      formatted += `.${segment}`
    } else {
      formatted += `[${JSON.stringify(String(segment))}]`
    }
  }
  return formatted
}

export function appendVerifierConfigErrors(
  rootPath: string,
  value: unknown,
  errors: string[],
): void {
  if (value === undefined) return
  const result = VerifierConfigSchema.safeParse(value)
  if (result.success) return

  for (const issue of result.error.issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        errors.push(`${formatConfigPath(rootPath, [...issue.path, key])} is not supported`)
      }
      continue
    }
    errors.push(`${formatConfigPath(rootPath, issue.path)} ${issue.message}`)
  }
}
