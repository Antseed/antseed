import { accessSync, constants } from 'node:fs'
import { TEE_VERIFIER_ID } from '@antseed/node/tee-status'
import { ANTSEED_VERIFIER_SDKS_ENV } from '../plugins/verifier.js'

/**
 * The seller node's attestation source, which the verifier's prover reads. The TEE seller image's launcher
 * (`deploy/tee-seller/launch.mjs`) always sets it before it starts the CLI.
 */
export const TEE_SELLER_ENV = 'ANTSEED_VERIFIER_NODE_TEE'

/**
 * The Linux configfs-TSM report interface, present inside a confidential VM guest. With `TEE_SELLER_ENV` unset, the
 * verifier's prover attests the node through it (its `configfs` source is the default), by creating a report entry
 * in it, which takes write access (root).
 */
export const CONFIGFS_TSM_REPORT_DIR = '/sys/kernel/config/tsm/report'

/**
 * Whether this process can mint a quote through configfs-TSM: the report directory is there, and it may create an
 * entry in it, which takes write and search access.
 */
function configfsTsmWritable(): boolean {
  try {
    accessSync(CONFIGFS_TSM_REPORT_DIR, constants.W_OK | constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The verifier ids `seller start` advertises, comma-separated as given: `--verifiers`, else `ANTSEED_VERIFIER_SDKS`,
 * else `seller.verifiers`. An empty flag or variable wins too (no verifier).
 */
export function requestedVerifierSpec(options: { verifiersFlag?: string; env?: NodeJS.ProcessEnv; configVerifiers?: readonly unknown[] }): string {
  return options.verifiersFlag ?? (options.env ?? process.env)[ANTSEED_VERIFIER_SDKS_ENV] ?? options.configVerifiers?.join(',') ?? ''
}

/** What else decides whether a seller attests as a TEE node, besides its environment. */
export interface TeeSellerContext {
  /** `--verifiers` CLI option, if supplied (takes precedence over env and config, matching `seller start`). */
  verifiersFlag?: string
  /** `seller.verifiers` from the config file, as read (`verifiersFromRawConfig`). */
  configVerifiers?: readonly unknown[]
  /** Override for whether `/sys/kernel/config/tsm/report` exists and is writable (for tests). */
  hasConfigfsTsm?: boolean
}

/**
 * Whether this seller attests as a TEE node: the variable is set, to any source, or the seller enables
 * `antseed-verifier` (`requestedVerifierSpec`, as `seller start` picks them) where this process can write the
 * configfs-TSM interface, so the prover attests through it by default. Such a seller runs from its config file and its
 * environment alone: settings saved in the data dir are neither applied nor written, and the dashboard, which saves
 * them, stays off. A seller that enables `antseed-verifier` only for its upstream's attestation, where that interface is
 * missing or not writable, is not one.
 */
export function isTeeSeller(env: NodeJS.ProcessEnv = process.env, context?: TeeSellerContext): boolean {
  if (env[TEE_SELLER_ENV]?.trim()) return true
  const spec = requestedVerifierSpec({ ...context, env })
  const enabled = spec.split(',').some((id) => id.trim().toLowerCase() === TEE_VERIFIER_ID)
  return enabled && (context?.hasConfigfsTsm ?? configfsTsmWritable())
}

/** `seller.verifiers` of a config file as read (no defaults applied), when it is a list. */
export function verifiersFromRawConfig(raw: unknown): unknown[] | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const seller = (raw as Record<string, unknown>).seller
  if (!seller || typeof seller !== 'object') return undefined
  const verifiers = (seller as Record<string, unknown>).verifiers
  return Array.isArray(verifiers) ? verifiers : undefined
}

/** Why a TEE seller's settings can't be saved from the dashboard or the CLI. */
export const TEE_SELLER_READ_ONLY = 'A TEE seller runs from its config file and its environment alone, so settings cannot be saved here. Change the config where the seller is deployed, then restart it.'
