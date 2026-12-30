/**
 * Unified wire enums, constants and interfaces (SPEC sections 2-7).
 *
 * This file has no runtime dependencies, so every stage (crypto, TLS, Wasm,
 * runtime, verifier) can import it without cycles.
 */

// ---------------------------------------------------------------------------
// Section 2: scalars & enums
// ---------------------------------------------------------------------------

export type Hex32 = string;     // 64 lowercase hex
export type Hex48 = string;     // 96 lowercase hex
export type PeerIdHex = string; // 40 lowercase hex (no 0x)

export const ENCLAVE_SIGN_ALG = {
  SECP256K1: 0x01, // Canonical default: 33B compressed SEC1 pubkey, 65B r||s||v (v=27|28), low-S enforced
  ED25519:   0x02, // Optional pluggable: 32B raw pubkey, 64B signature
} as const;
export type EnclaveSignAlgId = (typeof ENCLAVE_SIGN_ALG)[keyof typeof ENCLAVE_SIGN_ALG];
export type EnclaveSignAlgName = 'secp256k1' | 'ed25519';

export const QUOTE_PURPOSE = {
  INTERACTIVE: 0x01, // Buyer challenge-response session attestation
  DISCOVERY:   0x02, // Chain-anchored discovery quote (NEVER accepted for paid sessions)
  PROVISION:   0x03, // Stage-1 sealing quote (before K_sign exists)
} as const;
export type QuotePurpose = (typeof QUOTE_PURPOSE)[keyof typeof QUOTE_PURPOSE];

export type TcbStatus = 'UpToDate' | 'SWHardeningNeeded' | 'OutOfDate' | 'Revoked' | 'Unknown';

export type ExecutionMode =
  | 'mode_a_open_reseller'
  | 'mode_a_open_logic'
  | 'mode_b_private_verbatim'
  | 'mode_b_private_transformed';

export type OutputDisposition =
  | 'verbatim_upstream_passthrough' // mode_a_open_reseller ONLY (PASS_THROUGH_EXACT + sealed verbatim)
  | 'verbatim_handle'               // mode_a_open_logic or mode_b_* untouched sealed handle/stream
  | 'host_audited_transform'        // sealed handle -> host built-in (envelope-wrap-v1 | pii-redact-v1)
  | 'wasm_synthesized'              // guest respond_bytes (mode_a_open_logic or mode_b_private_transformed)
  | 'error_sanitized';              // closed scrubbed error enum (never grants positive provenance credit)

export type PromptEnvelopeMode =
  | 'PASS_THROUGH_EXACT'
  | 'PREFIX_AUGMENT'
  | 'AGENT_TRANSFORMED';

export type EgressClass =
  | 'canonical_llm_only'
  | 'sealed_kb_plus_canonical_llm'
  | 'external_tools';

export type PrivacyScope =
  | 'integrity_only'        // Host OS terminates transport OR external_tools egress OR an upstream that may keep history
  | 'node_confidential'     // antseed-e2e-v1 active inside TEE + non-external egress + stateless upstream
  | 'e2e_tee_confidential'; // node_confidential + downstream provider TEE verified

export type UpstreamPrivacyClass = 'standard_api' | 'zdr_api' | 'tee_upstream';

/** How the enclave authenticates to an upstream. */
export type AuthScheme = 'api_key' | 'oauth2_bearer';

/** What kind of account the credential belongs to. It bounds the privacy a badge may claim, never the execution tier. */
export type CredentialClass =
  | 'commercial_api'   // static key of a commercial API account
  | 'cloud_iam_oauth'  // short-lived bearer tokens of a cloud IAM or enterprise OAuth2 client, stateless API
  | 'consumer_oauth';  // delegated tokens of an end-user account, whose backend may keep a history

/** `form` is RFC 6749's encoding; several providers take JSON instead. */
export type OAuthRequestEncoding = 'json' | 'form';

export type BillingContract =
  | 'exact_upstream_usage'  // Locked for mode_a_open_reseller
  | 'margin_in_rate'        // Default for mode_b_*
  | 'capped_pass_through';  // Optional explicit overhead cap + fresh/cached split

export type InjectedBytesBucket = '0' | '1-1kb' | '1-8kb' | '8-32kb' | '32kb+';

export type HostTransformId = 'envelope-wrap-v1' | 'pii-redact-v1';

export type ScrubbedUpstreamErrorCode =
  | 'UPSTREAM_BAD_REQUEST'
  | 'UPSTREAM_AUTH_FAILED'
  | 'UPSTREAM_RATE_LIMITED'
  | 'UPSTREAM_OVERLOADED'
  | 'UPSTREAM_SERVER_ERROR'
  | 'UPSTREAM_TLS_FAILED'
  | 'UPSTREAM_TRUNCATED'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_POLICY_DENIED';

export type TeeBadgeTier =
  | 'none'
  | 'tee_hw_only'
  | 'te_verified_reseller'
  | 'te_verified_open_logic'
  | 'te_verified_private_logic'
  | 'te_private_agent_transformed';

/** Weakest first. */
export const BADGE_TIER_ORDER: readonly TeeBadgeTier[] = [
  'none', 'tee_hw_only', 'te_private_agent_transformed', 'te_verified_private_logic', 'te_verified_open_logic',
  'te_verified_reseller',
];

export type BadgeDisclosure =
  | 'upstream_zdr_not_enforced_by_tee'
  | 'host_os_plaintext_transport'
  | 'private_prompt_influence'
  | 'residual_metadata_covert_channel'
  | 'external_tool_egress'
  | 'post_processed_output'
  | 'host_audited_transform' // delivered bytes are a measured host transform, not the upstream's own bytes
  | 'oauth_account_history_not_prevented'; // the upstream account may keep prompts in a history nobody here can switch off

// ---------------------------------------------------------------------------
// Section 5: Wasm ABI constants
// ---------------------------------------------------------------------------

export const WASM_IMPORT_MODULE = 'antseed_rt';
export const HOST_ABI_VERSION = 'antseed-wasm-abi-v1';

/** The frozen 13-function host import ABI, in SPEC table order. */
export const HOST_IMPORT_NAMES = [
  'req_meta',
  'req_body_read',
  'asset_read',
  'det_random',
  'upstream_call_sealed',
  'upstream_stream_to_buyer',
  'upstream_handle_info',
  'upstream_call_inspectable',
  'upstream_read_body',
  'respond_from_handle',
  'respond_transform_handle',
  'respond_bytes',
  'respond_error',
] as const;
export type HostImportName = (typeof HOST_IMPORT_NAMES)[number];

export type WasmSandboxErrorCode =
  | 'OUT_OF_BOUNDS_SLICE'
  | 'DOUBLE_STREAM_OR_SINK_LOCKED'
  | 'SEALED_HANDLE_READ_FORBIDDEN'
  | 'INVALID_HANDLE_FORGERY'
  | 'REENTRANT_HOST_CALL'
  | 'ZERO_UPSTREAM_SYNTHESIS'
  | 'TRANSFORM_CAP_EXCEEDED'
  | 'OUT_OF_FUEL'
  | 'CALL_DEPTH_EXCEEDED'
  | 'WALL_TIMEOUT'
  | 'GUEST_TRAP_UNREACHABLE';

/** Recoverable i32 error codes returned to the guest. */
export const ABI_ERR = {
  OK: 0,
  ERR_EPERM: -1,
  ERR_NOT_FOUND: -2,
  ERR_INVALID_ARG: -3,
  ERR_ENVELOPE_VIOLATION: -4,
  ERR_FANOUT_LIMIT: -5,
  ERR_BAD_HANDLE: -9,
  ERR_BUF_TOO_SMALL: -12,
  ERR_UPSTREAM_TLS: -20,
  ERR_STREAM_ABORTED: -21,
  ERR_UPSTREAM_HTTP: -22,
} as const;
export type AbiErrName = keyof typeof ABI_ERR;
export type AbiErrCode = (typeof ABI_ERR)[AbiErrName];

/** Locked `env_mode` integers. */
export const ENV_MODE_INT = {
  PASS_THROUGH_EXACT: 0,
  PREFIX_AUGMENT: 1,
  AGENT_TRANSFORMED: 2,
} as const satisfies Record<PromptEnvelopeMode, number>;
export type EnvModeInt = (typeof ENV_MODE_INT)[PromptEnvelopeMode];

/** Locked `respond_transform_handle` op ids. */
export const TRANSFORM_OP_ID = {
  'envelope-wrap-v1': 1,
  'pii-redact-v1': 2,
} as const satisfies Record<HostTransformId, number>;
export type TransformOpId = (typeof TRANSFORM_OP_ID)[HostTransformId];

/** Locked `respond_error` closed enum (zero guest text). */
export const RESPOND_ERROR_CODE = {
  RATE_LIMITED: 1,
  UPSTREAM_ERROR: 2,
  GUARDRAIL_BLOCKED: 3,
  INVALID_REQUEST: 4,
  SERVICE_UNAVAILABLE: 5,
} as const;
export type RespondErrorName = keyof typeof RESPOND_ERROR_CODE;
export type RespondErrorCode = (typeof RESPOND_ERROR_CODE)[RespondErrorName];

export const RESPOND_ERROR_HTTP_STATUSES = [400, 403, 429, 502, 503, 504] as const;
export type RespondErrorHttpStatus = (typeof RESPOND_ERROR_HTTP_STATUSES)[number];

// ---------------------------------------------------------------------------
// Section 2: Mode-to-Capability Matrix (enforced by host AND buyer verifier)
// ---------------------------------------------------------------------------

export interface ModeCapability {
  allowedEnvelopeModes: readonly PromptEnvelopeMode[];
  /** Allowed dispositions for 2xx responses. `error_sanitized` is always allowed for non-2xx. */
  allowedSuccessDispositions: readonly OutputDisposition[];
  /** Upper bound for `policyManifest.maxUpstreamCalls` (attempts, retries included). */
  maxUpstreamCalls: number;
  /** Max calls that may succeed per request; the remaining attempts are 5xx/429 retries. */
  maxSuccessfulUpstreamCalls: number;
  maxWasmBytes: number;
  maxMemoryPages: number;
  maxFuel: bigint;
  /** Host imports a module may declare in this mode (SPEC section 5.2 "Allowed Modes"). */
  allowedHostImports: readonly HostImportName[];
  badgeTier: TeeBadgeTier;
  fullTeVerified: boolean;
}

const MIB = 1024 * 1024;

const VERBATIM_ONLY_BANNED: readonly HostImportName[] = [
  'upstream_call_inspectable',
  'upstream_read_body',
  'respond_bytes',
];
const RESELLER_BANNED: readonly HostImportName[] = [
  ...VERBATIM_ONLY_BANNED,
  'asset_read',
  'respond_transform_handle',
];

const ALL_ENVELOPES: readonly PromptEnvelopeMode[] = [
  'PASS_THROUGH_EXACT',
  'PREFIX_AUGMENT',
  'AGENT_TRANSFORMED',
];

/**
 * A second upstream call is a retry only after a failure that may pass: HTTP
 * 429 or 5xx, or a 200 response that broke off. Never after a complete 200 or a
 * refusal such as 400, 401 or 403. Checked by the host ABI and by Algorithm B.
 */
export function isRetryableUpstreamResult(httpStatus: number, streamCompletedCleanly: boolean): boolean {
  return httpStatus === 429 || (httpStatus >= 500 && httpStatus <= 599) || (httpStatus === 200 && !streamCompletedCleanly);
}

/** Modes that answer from one upstream call, so any further call must be a retry. */
export const isSingleDeliveryMode = (mode: ExecutionMode): boolean => MODE_CAPABILITIES[mode].maxSuccessfulUpstreamCalls === 1;

export const MODE_CAPABILITIES: Readonly<Record<ExecutionMode, ModeCapability>> = {
  mode_a_open_reseller: {
    allowedEnvelopeModes: ['PASS_THROUGH_EXACT'],
    allowedSuccessDispositions: ['verbatim_upstream_passthrough'],
    maxUpstreamCalls: 2,
    maxSuccessfulUpstreamCalls: 1,
    maxWasmBytes: 32 * MIB,
    maxMemoryPages: 1024,
    maxFuel: 500_000_000n,
    allowedHostImports: HOST_IMPORT_NAMES.filter((n) => !RESELLER_BANNED.includes(n)),
    badgeTier: 'te_verified_reseller',
    fullTeVerified: true,
  },
  mode_a_open_logic: {
    allowedEnvelopeModes: ALL_ENVELOPES,
    allowedSuccessDispositions: ['verbatim_handle', 'host_audited_transform', 'wasm_synthesized'],
    maxUpstreamCalls: 8,
    maxSuccessfulUpstreamCalls: 8,
    maxWasmBytes: 32 * MIB,
    maxMemoryPages: 1024,
    maxFuel: 500_000_000n,
    allowedHostImports: HOST_IMPORT_NAMES,
    badgeTier: 'te_verified_open_logic',
    fullTeVerified: true,
  },
  mode_b_private_verbatim: {
    allowedEnvelopeModes: ['PASS_THROUGH_EXACT', 'PREFIX_AUGMENT'],
    allowedSuccessDispositions: ['verbatim_handle', 'host_audited_transform'],
    maxUpstreamCalls: 2,
    maxSuccessfulUpstreamCalls: 1,
    maxWasmBytes: 2 * MIB,
    maxMemoryPages: 256,
    maxFuel: 100_000_000n,
    allowedHostImports: HOST_IMPORT_NAMES.filter((n) => !VERBATIM_ONLY_BANNED.includes(n)),
    badgeTier: 'te_verified_private_logic',
    fullTeVerified: true,
  },
  mode_b_private_transformed: {
    allowedEnvelopeModes: ALL_ENVELOPES,
    allowedSuccessDispositions: ['verbatim_handle', 'host_audited_transform', 'wasm_synthesized'],
    maxUpstreamCalls: 8,
    maxSuccessfulUpstreamCalls: 8,
    maxWasmBytes: 2 * MIB,
    maxMemoryPages: 256,
    maxFuel: 100_000_000n,
    allowedHostImports: HOST_IMPORT_NAMES,
    badgeTier: 'te_private_agent_transformed',
    fullTeVerified: false,
  },
};

const EGRESS_CLASSES: readonly EgressClass[] = ['canonical_llm_only', 'sealed_kb_plus_canonical_llm', 'external_tools'];
const BILLING_CONTRACTS: readonly BillingContract[] = ['exact_upstream_usage', 'margin_in_rate', 'capped_pass_through'];

/** SPEC 6.2 defaults. A private transformed module may only tighten them. */
export const DEFAULT_MAX_OUTPUT_LENGTH_RATIO_BPS = 15_000;
export const DEFAULT_MIN_SHINGLE_OVERLAP_BPS = 3_000;

/**
 * Checks every per-mode invariant of a policy manifest. Run by the enclave
 * before it locks a workload and by the buyer in Algorithm A, so it accepts
 * arbitrary JSON. Returns the first violation, or undefined.
 */
export function policyManifestViolation(manifest: WorkloadPolicyManifestV1): string | undefined {
  const p = manifest as Partial<WorkloadPolicyManifestV1> | null;
  if (typeof p !== 'object' || p === null || p.version !== 1) return 'unsupported policy manifest version';
  if (typeof p.name !== 'string' || typeof p.workloadVersion !== 'string') return 'missing name or workloadVersion';
  const mode = p.executionMode;
  if (typeof mode !== 'string' || !Object.hasOwn(MODE_CAPABILITIES, mode)) return 'unknown executionMode';
  const capability = MODE_CAPABILITIES[mode];
  if (!EGRESS_CLASSES.includes(p.egressClass as EgressClass)) return 'unknown egressClass';
  if (!BILLING_CONTRACTS.includes(p.billingContract as BillingContract)) return 'unknown billingContract';
  const upstreams: unknown = p.allowedUpstreams;
  if (
    !Array.isArray(upstreams) || upstreams.length === 0 || new Set(upstreams).size !== upstreams.length
    || !upstreams.every((u) => typeof u === 'string' && u.length > 0)
  ) return 'allowedUpstreams must be distinct non-empty ids';
  if (typeof p.allowInspectableIntermediate !== 'boolean') return 'allowInspectableIntermediate must be a boolean';

  const bounds: ReadonlyArray<readonly [keyof WorkloadPolicyManifestV1, number, number]> = [
    ['maxUpstreamCalls', 1, capability.maxUpstreamCalls],
    ['maxInjectedSystemBytes', 0, Number.MAX_SAFE_INTEGER],
    ['maxInjectedContextBytes', 0, Number.MAX_SAFE_INTEGER],
    ['maxTotalInjectedBytes', 0, Number.MAX_SAFE_INTEGER],
    ['maxOverheadTokens', 0, p.billingContract === 'capped_pass_through' ? Number.MAX_SAFE_INTEGER : 0],
    ['maxOutputLengthRatioBps', 0, 0xffff_ffff],
    ['minShingleOverlapBps', 0, 10_000],
    ['maxFuel', 1, Number(capability.maxFuel)],
    ['maxMemoryPages', 1, capability.maxMemoryPages],
  ];
  for (const [field, min, max] of bounds) {
    const value = p[field];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      return `${field} must be an integer in ${min}..${max} for ${mode}`;
    }
  }

  if (mode === 'mode_a_open_reseller') {
    if (p.billingContract !== 'exact_upstream_usage') return 'open_reseller requires exact_upstream_usage billing';
    if (p.egressClass !== 'canonical_llm_only') return 'open_reseller requires canonical_llm_only egress';
  }
  if (!capability.allowedHostImports.includes('upstream_call_inspectable') && p.allowInspectableIntermediate) {
    return `${mode} forbids inspectable intermediate calls`;
  }
  if (mode === 'mode_b_private_verbatim' && p.egressClass === 'external_tools') {
    return 'private_verbatim forbids external_tools egress';
  }
  // Under exact billing a private module could charge the buyer for hidden prompt padding.
  if (mode.startsWith('mode_b_') && p.billingContract === 'exact_upstream_usage') {
    return 'exact_upstream_usage billing is reserved for open modules';
  }
  // Otherwise a private module could switch its own anti-decoy check off.
  if (
    mode === 'mode_b_private_transformed'
    && (p.maxOutputLengthRatioBps! > DEFAULT_MAX_OUTPUT_LENGTH_RATIO_BPS
      || p.minShingleOverlapBps! < DEFAULT_MIN_SHINGLE_OVERLAP_BPS)
  ) return 'private_transformed may only tighten the anti-decoy thresholds';
  return undefined;
}

// ---------------------------------------------------------------------------
// Section 3.3: hardware quote boundary
// ---------------------------------------------------------------------------

export interface TdMeasurements {
  mrTd: Uint8Array;       // 48B
  rtMr0: Uint8Array;      // 48B
  rtMr1: Uint8Array;      // 48B
  rtMr2: Uint8Array;      // 48B
  rtMr3: Uint8Array;      // 48B
  reportData: Uint8Array; // 64B
  debug: boolean;
}

export interface RawTdxVerification {
  status: TcbStatus;
  td: TdMeasurements | null;
}

export type VerifyQuoteFn = (
  quote: Uint8Array,
  collateral: unknown | undefined,
  nowSecs: number,
) => Promise<RawTdxVerification>;

export interface HardwareQuoteProvider {
  generateQuote(reportData: Uint8Array): Promise<Uint8Array>;
  extendRtmr3(eventDigest48: Uint8Array): void;
  getMeasurements(): Omit<TdMeasurements, 'reportData'>;
}

// ---------------------------------------------------------------------------
// Sections 3.5 / 3.6: sealing & E2E envelopes
// ---------------------------------------------------------------------------

export type UpstreamCredential =
  | { kind: 'api_key'; secret: string }
  | {
      kind: 'oauth2_bearer';
      accessToken: string;
      expiresAtMs: number;
      /** Absent: the access token is used until it expires. */
      refreshToken?: string;
      clientId?: string;
      clientSecret?: string;
      scopes?: string[];
    };

export interface ProvisioningBundleV1 {
  executionMode: ExecutionMode;
  egressClass: EgressClass;
  wasmBytesB64: string;
  policyManifest: WorkloadPolicyManifestV1;
  /** assetId -> UTF-8 asset content. */
  sealedAssets?: Record<string, string>;
  /** upstreamId -> API key. Short form of an `api_key` credential. */
  upstreamApiKeys?: Record<string, string>;
  /** upstreamId -> credential. One upstream may not appear in both maps. */
  upstreamCredentials?: Record<string, UpstreamCredential>;
  erc8004AgentId?: string;
  sellerContract?: PeerIdHex;
}

export interface SealedProvisioningBundleV1 {
  version: 1;
  sellerEphPubKey: Hex32;
  ivB64: string;         // 12B
  ciphertextB64: string;
  tagB64: string;        // 16B
}

/**
 * One rotated OAuth2 credential, encrypted under a key only this hardware can
 * derive. The host stores it, but can neither read nor alter it.
 */
export interface SealedCredentialBlobV1 {
  version: 1;
  workloadId: Hex32;
  upstreamId: string;
  /** Grows by one with every token rotation; 0 is the provisioning bundle itself. */
  rotationVersion: number;
  ivB64: string;         // 12B
  ciphertextB64: string;
  tagB64: string;        // 16B
}

export interface E2eRequestEnvelopeV1 {
  version: 1;
  scheme: 'antseed-e2e-v1';
  buyerPeerId: PeerIdHex;
  sellerPeerId: PeerIdHex;
  channelId: string;
  requestId: string;
  buyerEphPubKey: Hex32;
  ciphertextB64: string;
  tagB64: string;        // 16B
}

export interface E2eResponseChunkV1 {
  version: 1;
  requestId: string;
  seq: number;
  isFinal: boolean;
  ciphertextB64: string;
  tagB64: string;        // 16B
}

// ---------------------------------------------------------------------------
// Section 4: TLS egress trust
// ---------------------------------------------------------------------------

export interface CtLogKeyConfig {
  logId: string;
  /** SPKI PEM of the log's ECDSA P-256 key. */
  publicKeyPem: string;
}

export interface SignedSctV1 {
  logId: string;
  timestampMs: number;
  /** DER ECDSA P-256 / SHA-256 signature. */
  signatureB64: string;
}

export type UpstreamApiFormat = 'anthropic' | 'openai';

/** Where an upstream's access tokens are refreshed. Pinned by the trust manifest, NEVER seller-chosen. */
export interface OAuthTokenEndpointConfig {
  host: string;
  path: string;
  issuerSpkiPins: readonly Hex32[];
  minSctCount: number;
  allowedCtLogIds: readonly string[];
  /** Defaults to 'json' (matching Antseed's OAuthTokenProvider); 'form' sends application/x-www-form-urlencoded. */
  requestEncoding?: OAuthRequestEncoding;
  /** Manifest-pinned static headers for token refresh requests (NEVER seller-chosen). */
  fixedHeaders?: Readonly<Record<string, string>>;
}

/** As measured in `UpstreamTlsTrustBundle`: with the ONLY trust anchor for this endpoint. */
export interface TlsOAuthTokenEndpoint extends OAuthTokenEndpointConfig {
  rootCertPem: string;
}

/** Shared by the signed trust manifest and the measured trust bundle. */
export interface UpstreamAuthPolicy {
  /** Default: `['api_key']`. */
  allowedAuthSchemes?: readonly AuthScheme[];
  /** Default: `'commercial_api'`. */
  credentialClass?: CredentialClass;
  /** Whether the upstream keeps nothing once `store: false` is sent. Default: true, except for `consumer_oauth`. */
  enforcesStatelessStoreFalse?: boolean;
  /** Static headers for upstream calls, e.g. `anthropic-beta`. NEVER seller-chosen; protected headers are refused. */
  fixedHeaders?: Readonly<Record<string, string>>;
  oauthTokenEndpoint?: OAuthTokenEndpointConfig;
}

export interface TlsUpstreamTarget extends UpstreamAuthPolicy {
  upstreamId: string;
  host: string;
  apiFormat: UpstreamApiFormat;
  /** The ONLY trust anchor for this upstream. */
  rootCertPem: string;
  issuerSpkiPins: Hex32[];
  allowedPaths: string[];
  minSctCount: number;
  allowedCtLogIds: string[];
  upstreamPrivacyClass: UpstreamPrivacyClass;
  oauthTokenEndpoint?: TlsOAuthTokenEndpoint;
}

export interface ResolvedUpstreamAuthPolicy {
  allowedAuthSchemes: readonly AuthScheme[];
  credentialClass: CredentialClass;
  enforcesStateless: boolean;
}

/** The one place where the defaults of `UpstreamAuthPolicy` are applied. */
export function resolveUpstreamAuthPolicy(u: UpstreamAuthPolicy): ResolvedUpstreamAuthPolicy {
  const credentialClass = u.credentialClass ?? 'commercial_api';
  return {
    allowedAuthSchemes: u.allowedAuthSchemes ?? ['api_key'],
    credentialClass,
    enforcesStateless: u.enforcesStatelessStoreFalse ?? credentialClass !== 'consumer_oauth',
  };
}

/** Set by the pinned client itself, so that no configuration can replace a credential or change the framing. */
export const PROTECTED_REQUEST_HEADERS: readonly string[] = [
  'host', 'authorization', 'x-api-key', 'anthropic-version', 'content-type', 'content-length', 'accept',
  'accept-encoding', 'connection', 'transfer-encoding', 'proxy-authorization', 'cookie', 'expect', 'te', 'trailer', 'upgrade',
];

const AUTH_SCHEMES: readonly AuthScheme[] = ['api_key', 'oauth2_bearer'];
const CREDENTIAL_CLASSES: readonly CredentialClass[] = ['commercial_api', 'cloud_iam_oauth', 'consumer_oauth'];

function areFixedHeadersValid(headers: Readonly<Record<string, string>> | undefined): boolean {
  const entries = Object.entries(headers ?? {});
  return new Set(entries.map(([name]) => name.toLowerCase())).size === entries.length && entries.every(
    ([name, value]) => /^[A-Za-z0-9-]+$/.test(name) && !PROTECTED_REQUEST_HEADERS.includes(name.toLowerCase())
      && typeof value === 'string' && /^[\x20-\x7e]*$/.test(value),
  );
}

const DNS_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(?:\.(?!$)|$)){4}$/;

function isIpv6(host: string): boolean {
  const halves = host.split('::');
  if (halves.length > 2) return false;
  let groups = 0;
  for (const [i, half] of halves.entries()) {
    if (half === '') {
      if (halves.length === 1) return false;
      continue;
    }
    const parts = half.split(':');
    for (const [j, part] of parts.entries()) {
      // An embedded IPv4 address stands for the last two groups.
      if (i === halves.length - 1 && j === parts.length - 1 && IPV4_RE.test(part)) groups += 2;
      else if (/^[0-9A-Fa-f]{1,4}$/.test(part)) groups += 1;
      else return false;
    }
  }
  return halves.length === 2 ? groups <= 7 : groups === 8;
}

/** A DNS hostname or an IP literal: no port, user info, path, brackets or trailing dot. */
export function isValidHost(host: unknown): host is string {
  if (typeof host !== 'string' || host.length === 0 || host.length > 253) return false;
  if (host.includes(':')) return isIpv6(host);
  const labels = host.split('.');
  // A name whose last label is a number is an IPv4 address to every URL parser, so it must be a valid one.
  return /^[0-9]+$/.test(labels.at(-1)!) ? IPV4_RE.test(host) : labels.every((label) => DNS_LABEL_RE.test(label));
}

const isDistinctList = (value: unknown, element: RegExp): value is string[] =>
  Array.isArray(value) && value.length > 0 && new Set(value).size === value.length
  && value.every((v) => typeof v === 'string' && element.test(v));

/** One certificate. Whether it parses and is a CA is checked where `node:crypto` is available. */
const CERTIFICATE_PEM_RE = /^-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END CERTIFICATE-----\s*$/;

function isTokenEndpointValid(endpoint: OAuthTokenEndpointConfig & { rootCertPem?: string }): boolean {
  const { host, path, issuerSpkiPins, minSctCount, allowedCtLogIds, requestEncoding = 'json', rootCertPem } = endpoint;
  return isValidHost(host)
    && typeof path === 'string' && /^\/[\x21-\x7e]*$/.test(path) && !/[?#]|\.\./.test(path)
    && isDistinctList(issuerSpkiPins, /^[0-9a-f]{64}$/)
    && isDistinctList(allowedCtLogIds, /^[\x21-\x7e]{1,128}$/)
    && Number.isSafeInteger(minSctCount) && minSctCount >= 1 && minSctCount <= allowedCtLogIds.length
    && (requestEncoding === 'json' || requestEncoding === 'form')
    && (rootCertPem === undefined || (typeof rootCertPem === 'string' && CERTIFICATE_PEM_RE.test(rootCertPem)));
}

export type UpstreamAuthPolicyViolation =
  | 'invalid_upstream_auth_policy'
  | 'invalid_upstream_privacy_policy'
  | 'invalid_upstream_fixed_headers'
  | 'oauth_endpoint_not_pinned';

/**
 * Checks one upstream's credential rules. Run by the enclave on its measured
 * bundle and by the buyer on the signed manifest (Algorithm A).
 */
export function upstreamAuthPolicyViolation(u: UpstreamAuthPolicy): UpstreamAuthPolicyViolation | undefined {
  const { allowedAuthSchemes, credentialClass, enforcesStateless } = resolveUpstreamAuthPolicy(u);
  if (
    !Array.isArray(allowedAuthSchemes) || allowedAuthSchemes.length === 0
    || !allowedAuthSchemes.every((s) => AUTH_SCHEMES.includes(s)) || !CREDENTIAL_CLASSES.includes(credentialClass)
    || typeof enforcesStateless !== 'boolean'
  ) return 'invalid_upstream_auth_policy';
  // An account that may keep a history can never be listed as stateless.
  if (credentialClass === 'consumer_oauth' && enforcesStateless) return 'invalid_upstream_privacy_policy';
  const endpoint = u.oauthTokenEndpoint;
  if (!areFixedHeadersValid(u.fixedHeaders) || !areFixedHeadersValid(endpoint?.fixedHeaders)) return 'invalid_upstream_fixed_headers';
  if (endpoint === undefined) return allowedAuthSchemes.includes('oauth2_bearer') ? 'oauth_endpoint_not_pinned' : undefined;
  // Checked even if no allowed scheme uses it: a broken entry must not wait there for a later policy change.
  if (typeof endpoint !== 'object' || endpoint === null || !isTokenEndpointValid(endpoint)) return 'invalid_upstream_auth_policy';
  return undefined;
}

/** Measured into the runtime image; its hash is `tlsTrustBundleHash`. */
export interface UpstreamTlsTrustBundle {
  version: 1;
  upstreams: TlsUpstreamTarget[];
  ctLogs: CtLogKeyConfig[];
}

// ---------------------------------------------------------------------------
// Section 6: runtime structures
// ---------------------------------------------------------------------------

/** Immutable view of the buyer request, parsed once by the host. */
export interface SealedBuyerRequest {
  readonly canonicalModel: string;
  readonly messages: readonly unknown[];
  readonly buyerSystem?: unknown;
  readonly buyerInputBytes: number;
  readonly buyerVisibleFreshInputTokens: number;
  /** Normalised from every token-limit alias. Absent means the buyer set no limit. */
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly topP?: number;
  /** Normalised from `stop` / `stop_sequences`; never empty. */
  readonly stop?: readonly string[];
  readonly thinking?: unknown;
  readonly reasoningEffort?: string;
  readonly tools?: readonly unknown[];
  readonly toolChoice?: unknown;
  readonly responseFormat?: unknown;
  readonly stream: boolean;
}

/** Closed metadata schema for `envelope-wrap-v1`; unknown keys are rejected. */
export interface EnvelopeWrapMetaV1 {
  schemaVersion: 1;
  routeClass?: 'fast' | 'balanced' | 'deep' | 'fallback';
  guardrailVerdict?: 'pass' | 'flagged_sensitive' | 'policy_bounded';
  confidenceBps?: number; // int 0..10000
  citations?: Array<{
    docId: string;        // /^[a-zA-Z0-9._:/-]{1,64}$/
    chunkIndex: number;   // int >= 0
    scoreBps?: number;    // int 0..10000
  }>;                     // max 16
}

export type HostTransformAudit =
  | { op: 'envelope-wrap-v1'; metaBytes: number }
  | { op: 'pii-redact-v1'; redactionCount: number; redactedBytes: number };

/** Token amounts the seller asks the buyer to authorise for one request. */
export interface NeedAuthClaim {
  freshInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

// ---------------------------------------------------------------------------
// Section 7.1: policy manifest & enclave config
// ---------------------------------------------------------------------------

export interface WorkloadPolicyManifestV1 {
  version: 1;
  name: string;
  workloadVersion: string;
  executionMode: ExecutionMode;
  egressClass: EgressClass;
  billingContract: BillingContract;
  allowedUpstreams: string[];
  allowInspectableIntermediate: boolean;
  maxUpstreamCalls: number;
  maxInjectedSystemBytes: number;
  maxInjectedContextBytes: number;
  maxTotalInjectedBytes: number;
  maxOverheadTokens: number;       // 0 unless billingContract === 'capped_pass_through'
  maxOutputLengthRatioBps: number; // default 15000
  minShingleOverlapBps: number;    // default 3000
  maxFuel: number;                 // safe int <= 500_000_000
  maxMemoryPages: number;          // <= 256 (Mode B) or <= 1024 (Mode A)
}

export interface EnclaveConfigDocumentV1 {
  version: 1;
  runtimeVersion: string;
  hostAbiVersion: typeof HOST_ABI_VERSION;
  tlsTrustBundleHash: Hex32;
  executionMode: ExecutionMode;
  egressClass: EgressClass;
  workloadId: Hex32;
  wasmModuleHash: Hex32;
  policyManifestHash: Hex32;
  sealedAssetsRootHash: Hex32;
  egressPolicyHash: Hex32;
  allowedUpstreams: string[];
  enclaveSignAlg: EnclaveSignAlgName;
  enclaveSignPubKey: string;
  enclaveEncPubKey: Hex32;
  peerId: PeerIdHex;
  erc8004AgentId?: string;
  sellerContract?: PeerIdHex;
  bootedAtMs: number;
  keyExpiresAtMs: number;
}

// ---------------------------------------------------------------------------
// Section 7.2: execution receipt (VerificationMux 0x81)
// ---------------------------------------------------------------------------

/** Read back from the outbound body, so it describes what the upstream was really sent. `storeDisabled` is the exception. */
export interface EffectiveParamsV1 {
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string[];
  thinkingEnabled: boolean;
  reasoningEffort?: string;
  toolsCount: number;
  hasResponseFormat: boolean;
  /** The upstream keeps nothing: its approved policy enforces statelessness. False for one that may keep a history. */
  storeDisabled: boolean;
}

export interface PromptBindingV1 {
  envelopeMode: PromptEnvelopeMode;
  /** The outbound messages and system prompt are structurally the buyer's, with nothing added. */
  buyerPayloadExactMatch: boolean;
  /** The text of every buyer message occurs in order, possibly inside longer messages. */
  buyerTextOrderedPreserved: boolean;
  /**
   * Strict: every buyer message is a whole message of the outbound request, in
   * order, and the buyer's system prompt is whole. Text may be added around them.
   */
  buyerPayloadPreserved: boolean;
  exactPassthrough: boolean;
  paramsDowngraded: boolean;
  effectiveParams: EffectiveParamsV1;
  injectedBytesBucket: InjectedBytesBucket;
}

export interface UpstreamCallProvenanceV1 {
  callIndex: number;
  upstreamId: string;
  upstreamHost: string;
  upstreamPath: string;
  httpMethod: 'POST' | 'GET';
  httpStatus: number;
  tlsVersion: 'TLSv1.3';
  tlsCipher: string;
  leafCertSha256: Hex32;
  leafSpkiSha256: Hex32;
  issuerSpkiSha256: Hex32;
  leafCertNotBeforeMs: number;
  leafCertNotAfterMs: number;
  sctCount: number;
  ctLogIds: string[];
  requestedModel: string;
  servedModel: string;
  upstreamRequestId: string;
  sanitizedUpstreamReqHash?: Hex32; // Mode A ONLY; MUST be undefined in Mode B
  upstreamRespHash: Hex32;
  streamCompletedCleanly: boolean;
  inspectable: boolean;
  upstreamPrivacyClass: UpstreamPrivacyClass;
  /** How this call was authenticated. The credential itself never appears in a receipt. */
  authScheme: AuthScheme;
  credentialClass: CredentialClass;
  promptBinding: PromptBindingV1;
  usage: UpstreamUsage;
  scrubbedErrorCode?: ScrubbedUpstreamErrorCode;
  startedAtMs: number;
  completedAtMs: number;
}

/** `inputTokens === freshInputTokens + cachedInputTokens`. */
export interface UpstreamUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  freshInputTokens: number;
}

export interface AntiDecoyAuditV1 {
  claimedPrimaryModel: string;
  primaryCallCount: number;
  primaryCalledWithBuyerInput: boolean;
  primaryOutputTokens: number;
  primaryResponseTextBytes: number;
  deliveredTextBytes: number;
  primaryOutputLengthRatioBps: number;
  primaryShingleOverlapBps: number;
  mixedModelUsed: boolean;
  passed: boolean;
}

export interface BillingAuditV1 {
  billingContract: BillingContract;
  upstreamFreshInputTokens: number;
  upstreamCachedInputTokens: number;
  upstreamOutputTokens: number;
  buyerVisibleFreshInputTokens: number;
  buyerVisibleCachedInputTokens: number;
  deliveredOutputTokens: number;
  maxBillableFreshInputTokens: number;
  maxBillableCachedInputTokens: number;
  maxBillableOutputTokens: number;
  upstreamAuthoritative: boolean;
}

export interface TeeExecutionReceiptV1 {
  version: 1;
  requestId: string;
  channelId: string;
  receiptSeq: number;
  buyerPeerId: PeerIdHex;
  sellerPeerId: PeerIdHex;
  advertisedService: string;
  statusCode: number;
  buyerRequestHash: string;  // '0x' + keccak256(utf8(canonicalJcs({ method, path, bodyB64 })))
  buyerResponseHash: string; // '0x' + keccak256(rawPlaintextResponseBodyBytes)
  e2eEncrypted: boolean;
  buyerEphPubHash?: Hex32;
  enclaveInstanceId: Hex32;
  enclaveSignAlg: EnclaveSignAlgName;
  runtimeConfigHash: Hex32;
  workloadId: Hex32;
  executionMode: ExecutionMode;
  egressClass: EgressClass;
  wasmModuleHash: Hex32;
  egressPolicyHash: Hex32;
  outputDisposition: OutputDisposition;
  verbatimCallIndex?: number;
  hostTransformId?: HostTransformId;
  transformAudit?: HostTransformAudit;
  upstreamCalls: UpstreamCallProvenanceV1[];
  antiDecoy?: AntiDecoyAuditV1;
  billingAudit: BillingAuditV1;
  fuelConsumed: number;
  timeAnchor: { source: 'roughtime' | 'base-block' | 'build-floor'; anchorTimeMs: number };
  responseStartedAtMs: number;
  responseCompletedAtMs: number;
  enclaveSignature: string; // over utf8("antseed-tee-receipt-v1\0") || utf8(canonicalJcs(receiptWithoutSig))
}

// ---------------------------------------------------------------------------
// Sections 3.5 / 7.3: attestation bundle, session, fraud evidence
// ---------------------------------------------------------------------------

export type SessionClaimId =
  | 'seller-node-tee-genuine'
  | 'seller-node-measured-runtime'
  | 'seller-enclave-key-bound'
  | 'seller-wasm-policy'
  | 'seller-bound';
/**
 * `seller-receipt-authentic` says only that the enclave signed this receipt for
 * this exchange. `seller-upstream-provenance` also says a verified upstream
 * produced what was delivered, so an error response never earns it.
 */
export type ReceiptClaimId = 'seller-receipt-authentic' | 'seller-upstream-provenance' | 'seller-e2e-transport';
export type VerifierClaimName = `antseed-verifier:${SessionClaimId | ReceiptClaimId}`;

/** Same shape as `ClaimResult` in packages/antseed-verifier. */
export interface ClaimResult {
  claim: VerifierClaimName;
  ok: boolean;
  detail?: string;
}

export function claimResult(id: SessionClaimId | ReceiptClaimId, ok: boolean, detail?: string): ClaimResult {
  return { claim: `antseed-verifier:${id}`, ok, ...(detail === undefined ? {} : { detail }) };
}

export function claimPassed(claims: readonly ClaimResult[], id: SessionClaimId | ReceiptClaimId): boolean {
  return claims.some((c) => c.claim === `antseed-verifier:${id}` && c.ok);
}

export interface AttestationBundleV1 {
  version: 1;
  quoteB64: string;
  configDoc: EnclaveConfigDocumentV1;
  policyManifest: WorkloadPolicyManifestV1;
  /** Seller secp256k1 signature over (challengeNonce32, bundleDigest, peerId). */
  sellerBoundSignature: string;
}

/** A buyer re-attests at least this often. */
export const SESSION_TTL_MS = 300_000;

export type RuntimeImageId = Pick<ApprovedRuntimeImage, 'mrtd' | 'rtmr0' | 'rtmr1' | 'rtmr2' | 'tlsTrustBundleHash'>;

/** Produced by Algorithm A; pins everything Algorithm B checks receipts against. */
export interface EnclaveSession {
  peerId: PeerIdHex;
  enclaveInstanceId: Hex32;
  enclaveSignAlg: EnclaveSignAlgName;
  enclaveSignPubKey: string;
  enclaveEncPubKey: Hex32;
  runtimeConfigHash: Hex32;
  workloadId: Hex32;
  wasmModuleHash: Hex32;
  egressPolicyHash: Hex32;
  executionMode: ExecutionMode;
  egressClass: EgressClass;
  allowedUpstreams: string[];
  keyExpiresAtMs: number;
  /** min(attestation time + SESSION_TTL_MS, key expiry, manifest expiry); re-attest at this time. */
  sessionExpiresAtMs: number;
  /** The measured image, re-checked against the current trust manifest on every use. */
  runtimeImage: RuntimeImageId;
  manifestDigest: Hex32;
  manifestGeneration: number;
  manifestValidUntilMs: number;
  /** The manifest and root signers of the attestation, for callers that track no newer manifest. */
  pinnedManifest: AntseedTeeTrustManifest;
  trustedRootSigners: readonly string[];
  policyManifest: WorkloadPolicyManifestV1;
  /** Active trust-manifest entries for exactly `allowedUpstreams`. */
  approvedUpstreams: ApprovedUpstreamConfig[];
  /** Mutable replay state, updated as receipts are accepted. */
  seenRequestIds: Set<string>;
  seenSeqToDigest: Map<number, Hex32>;
}

export interface EquivocationFraudProof {
  kind: 'equivocation';
  enclaveInstanceId: Hex32;
  enclaveSignPubKey: string;
  receiptSeq: number;
  firstReceiptDigest: Hex32;
  conflictingReceiptDigest: Hex32;
  firstReceipt?: TeeExecutionReceiptV1;
  conflictingReceipt: TeeExecutionReceiptV1;
}

export interface FraudExhibit {
  /** Stable machine-readable reason, e.g. `model_mismatch`. */
  reason: string;
  detail?: string;
  receiptDigest?: Hex32;
  receipt?: TeeExecutionReceiptV1;
  equivocationFraudProof?: EquivocationFraudProof;
}

export interface TeeBadgeVerdict {
  tier: TeeBadgeTier;
  fullTeVerified: boolean;
  /** The delivered content comes from a verified upstream response, unchanged or through a host transform. */
  upstreamSourceVerified: boolean;
  /** The delivered bytes are exactly the upstream's bytes. */
  deliveredBytesVerbatim: boolean;
  /** The delivered bytes are a measured host transform of a verified upstream response. */
  hostTransformVerified: boolean;
  /** Always equal to `deliveredBytesVerbatim`. */
  verbatimUpstreamVerified: boolean;
  privacyScope: PrivacyScope;
  claimSummary: string;
  disclosures: BadgeDisclosure[];
}

// ---------------------------------------------------------------------------
// Section 7.3: trust manifest
// ---------------------------------------------------------------------------

export type ApprovalStatus = 'active' | 'revoked';

export interface ApprovedRuntimeImage {
  mrtd: Hex48;
  rtmr0: Hex48;
  rtmr1: Hex48;
  rtmr2: Hex48;
  tlsTrustBundleHash: Hex32;
  buildFloorTs: number; // ms since epoch
  status: ApprovalStatus;
}

export interface ApprovedModeAWasmModule {
  wasmModuleHash: Hex32;
  executionMode: 'mode_a_open_reseller' | 'mode_a_open_logic';
  status: ApprovalStatus;
}

export interface ApprovedUpstreamConfig extends UpstreamAuthPolicy {
  upstreamId: string;
  host: string;
  allowedPaths: string[];
  issuerSpkiPins: Hex32[];
  minSctCount: number;
  allowedCtLogIds: string[];
  /** advertised service -> model ids accepted as serving it. */
  modelAliasMap: Record<string, string[]>;
  status: ApprovalStatus;
}
export type ApprovedUpstreamEntry = ApprovedUpstreamConfig;

export interface AntseedTeeTrustManifest {
  version: 1;
  /** Safe integer >= 1 that grows with every publication; buyers refuse to go back. */
  manifestGeneration: number;
  hardwareRootCaPem: string;
  approvedRuntimeImages: ApprovedRuntimeImage[];
  approvedModeAWasmModules: ApprovedModeAWasmModule[];
  approvedUpstreams: ApprovedUpstreamConfig[];
  revokedEnclaveKeys: string[];
  validFromMs: number;
  validUntilMs: number;
  /** M-of-N secp256k1 signatures over utf8("antseed-trust-manifest-v1\0") || utf8(canonicalJcs(manifestWithoutSigs)). */
  signatures: Array<{ signerPubKey: string; signature: string }>;
}
