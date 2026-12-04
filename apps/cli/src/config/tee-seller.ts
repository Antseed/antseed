/**
 * The seller node's attestation source, which the verifier's prover reads. The TEE seller image's launcher
 * (`deploy/tee-seller/launch.mjs`) always sets it before it starts the CLI.
 */
export const TEE_SELLER_ENV = 'ANTSEED_VERIFIER_NODE_TEE'

/**
 * Whether this seller attests as a TEE node (the variable is set, to any source). Such a seller runs from its config
 * file and its environment alone: settings saved in the data dir are neither applied nor written, and the dashboard,
 * which saves them, stays off.
 */
export function isTeeSeller(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env[TEE_SELLER_ENV]?.trim())
}

/** Why a TEE seller's settings can't be saved from the dashboard or the CLI. */
export const TEE_SELLER_READ_ONLY = 'A TEE seller runs from its config file and its environment alone, so settings cannot be saved here. Change the config where the seller is deployed, then restart it.'
