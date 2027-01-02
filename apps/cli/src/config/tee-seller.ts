/**
 * The seller node's attestation source, which the verifier's prover reads (`NODE_TEE_SOURCE`).
 * The TEE seller image's launcher (`deploy/tee-seller/launch.mjs`) always sets it (`dstack` or
 * `confidential-space`) before starting the CLI.
 */
export const TEE_SELLER_ENV = 'ANTSEED_VERIFIER_NODE_TEE'

/**
 * Whether this seller runs in a measured TEE environment and must load its config file and
 * environment alone: settings saved in the data dir (`config.overrides.json`, `seller-alerts.json`,
 * `secrets/seller-alerts.json`) are neither applied nor written, and the dashboard stays off.
 *
 * Checked via `ANTSEED_VERIFIER_NODE_TEE` rather than probing `/sys/kernel/config/tsm/report`:
 * buyers only accept a seller's config as measured under `dstack` (app-compose + event log) or
 * `confidential-space` (attestation token), and `deploy/tee-seller/launch.mjs` always sets this
 * variable for both; a bare `configfs` quote carries no measured config and does not pass
 * `approvedBuild` in `packages/antseed-verifier`.
 */
export function isTeeSeller(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env[TEE_SELLER_ENV]?.trim())
}

/** Why a TEE seller's settings can't be saved from the dashboard or the CLI. */
export const TEE_SELLER_READ_ONLY = 'A TEE seller runs from its config file and its environment alone, so settings cannot be saved here. Change the config where the seller is deployed, then restart it.'

/** Read-only notice for TEE alert settings, which come from the current config file and apply on restart. */
export const TEE_SELLER_ALERTS_READ_ONLY = 'A TEE seller runs from its config file and its environment alone, so settings cannot be saved here. Values shown come from the current config file and apply on restart (a running TEE seller keeps the alert settings it loaded at start).'
