/**
 * Public entry point of @antseed/node/worker-e2e: buyer-to-worker encryption
 * for colony pools (worker-crypto.ts), the proof gate every worker passes
 * (worker-proof.ts), sealed DGX Spark platform attestation, and the buyer's client. Spec: docs/protocol/colony-pool.md.
 */
export * from './worker-crypto.js';
export * from './worker-payment.js';
export {
  APPLE_ATTESTATION_REISSUE_S,
  APPLE_ENTERPRISE_ATTESTATION_ROOT_CA,
  DEVICE_ATTESTATION_MAX_AGE_S,
  deviceAttestationChallenge,
  deviceAttestationNonce,
  isDeviceAttestation,
  verifyDeviceAttestation,
  type DeviceAttestation,
  type DeviceAttestationReport,
  type DeviceAttestationSubject,
} from './apple-attestation.js';
export * from './usage-receipt.js';
export {
  MAX_PLATFORM_LOG_BYTES,
  MAX_PLATFORM_LOG_ENTRIES,
  NUVOTON_TPM_ROOT_CA,
  PLATFORM_BOOT_PCRS,
  PLATFORM_QUOTE_PCRS,
  SEALED_CODE_PATH,
  makeCredential,
  platformChipId,
  verifyPlatformEvidence,
  type PlatformChallenge,
  type PlatformEvidence,
  type PlatformIdentity,
  type PlatformReference,
  type PlatformReport,
  type PlatformVerification,
  type PlatformVerifyOptions,
} from './platform-attestation.js';
export * from './worker-proof.js';
export { NodeWorkerE2EClient, sellerPayeeAddress, type NodeWorkerE2EClientOptions } from './client.js';
export type { ResponseUsage } from '@antseed/buyer-core/response-usage';
