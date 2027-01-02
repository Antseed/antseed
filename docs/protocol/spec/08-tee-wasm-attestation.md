# 08 - TEE + Wasm Attestation

This document is the **single, frozen, implementation-ready specification** for `packages/tee-wasm/`. Every type, wire format, cryptographic primitive, Wasm ABI signature, static validation rule, verification algorithm, file path, and adversarial test (`RT-01`..`RT-20`) is defined below with zero ambiguity.

The reasons behind the design are in [`packages/tee-wasm/ARCHITECTURE.md`](../../../packages/tee-wasm/ARCHITECTURE.md).

---

## 1. Runtime Environment & Toolchain Contract

Verified on this machine (zero network installs required):
- **Node.js `v24.21.0`** (ESM, native `WebAssembly.Suspending` & `WebAssembly.promising` JSPI with zero flags, `node:crypto`, `node:tls`, `node:https`, `node:worker_threads`).
- **Workspace tools** (invoked from repo root via `pnpm exec`): `vitest`, `tsx`, `tsc`.
- **Workspace crypto deps** (resolvable via Node module resolution up to root `node_modules/`): `@noble/curves`, `@noble/hashes`, `ethers` (or pure `node:crypto` + `@noble/curves/secp256k1` & `@noble/hashes/sha3`).
- **Zig `0.17.1`**: compiles `guests/*.zig` -> `guests/dist/*.wasm` using the exact verified MVP command:
  ```bash
  zig build-exe "$SRC" \
    -target wasm32-freestanding \
    -mcpu=mvp \
    -fno-entry \
    -rdynamic \
    -O ReleaseSmall \
    -fstrip \
    --stack 65536 \
    --initial-memory=131072 \
    --max-memory="$MAX_MEM_BYTES" \
    -femit-bin="$OUT"
  ```
  - Mode A guests (`mode_a_reseller`, `mode_a_router`): `--max-memory=67108864` (1024 pages = 64 MiB).
  - Mode B guests (`mode_b_private_agent`, `mode_b_host_transform`, `mode_b_private_synth`): `--max-memory=16777216` (256 pages = 16 MiB).
  - **Mandatory:** `--max-memory` MUST be passed so `lld` emits bounded memory (`flags: 0x01`, `min: 2`, `max: 256|1024`). Compiled `.wasm` binaries live in `guests/dist/*.wasm` so tests run even without invoking Zig.
- **OpenSSL `4.1.1`**: used by `src/tls/ca-fixtures.ts` (or in-memory subprocess with temp dir cleaned up immediately) to mint real 3-tier X.509 ECDSA P-256 certificate chains (Root CA -> Intermediate CA -> Leaf with DNS SANs).

### Encoding & Formatting Conventions
- All multi-byte integers in binary preimages are **big-endian** (`u8`, `u16be`, `u32be`, `u64be`).
- All hex strings are **lowercase without `0x`**, EXCEPT `buyerRequestHash` and `buyerResponseHash` which are **`0x`-prefixed 66-char `keccak256` hex** (matching `packages/buyer-core/src/response-auth.ts`).
- `PeerIdHex`: 40 lowercase hex chars (20-byte EVM address, no `0x`).
- `Hex32`: 64 lowercase hex chars (32 bytes); `Hex48`: 96 lowercase hex chars (48 bytes).
- **Canonical JSON (JCS-compatible):** recursive object key lexicographical UTF-16 code-unit sort (`Object.keys(v).sort()`), omitting `undefined` object properties, compact JSON (`JSON.stringify` with no whitespace), rejecting non-finite numbers (`NaN`/`Infinity`), `BigInt`, accessor properties (every property is read once, as a plain value) and cycles. All signed ratios/scores use **integer basis points** (`0..10000` or `u32`) — never floating-point decimals.

---

## 2. Unified Wire Enums & Core TypeScript Interfaces (`src/types.ts`)

```ts
export type Hex32 = string;     // 64 lowercase hex
export type Hex48 = string;     // 96 lowercase hex
export type PeerIdHex = string; // 40 lowercase hex (no 0x)

export const ENCLAVE_SIGN_ALG = {
  SECP256K1: 0x01, // Canonical default: 33B compressed SEC1 pubkey, 65B r||s||v (v=27|28), low-S enforced
  ED25519:   0x02, // Optional pluggable: 32B raw pubkey, 64B signature
} as const;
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
  | 'verbatim_handle'               // mode_a_open_logic or mode_b_private_verbatim untouched sealed handle/stream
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
  | 'node_confidential'     // antseed-e2e-v1 active inside TEE + non-external egress + stateless upstream (effectiveParams.storeDisabled)
  | 'e2e_tee_confidential'; // node_confidential + downstream provider TEE verified

export type UpstreamPrivacyClass = 'standard_api' | 'zdr_api' | 'tee_upstream';

export type BillingContract =
  | 'exact_upstream_usage'  // Locked for mode_a_open_reseller
  | 'margin_in_rate'        // Default for mode_b_*
  | 'capped_pass_through';  // Optional explicit overhead cap + fresh/cached split

// Upstream credentials (section 4.4)
export type AuthScheme = 'api_key' | 'oauth2_bearer';
export type CredentialClass = 'commercial_api' | 'cloud_iam_oauth' | 'consumer_oauth';
export type OAuthRequestEncoding = 'json' | 'form';
export type UpstreamCredential =
  | { kind: 'api_key'; secret: string }
  | { kind: 'oauth2_bearer'; accessToken: string; expiresAtMs: number; refreshToken?: string; clientId?: string; clientSecret?: string; scopes?: string[] };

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

export type BadgeDisclosure =
  | 'upstream_zdr_not_enforced_by_tee'
  | 'host_os_plaintext_transport'
  | 'private_prompt_influence'
  | 'residual_metadata_covert_channel'
  | 'external_tool_egress'
  | 'post_processed_output'
  | 'host_audited_transform'
  | 'oauth_account_history_not_prevented';

export interface TeeBadgeVerdict {
  tier: TeeBadgeTier;
  fullTeVerified: boolean;
  upstreamSourceVerified: boolean;   // content comes from a verified upstream response, unchanged or host-transformed
  deliveredBytesVerbatim: boolean;   // delivered bytes are exactly the upstream's bytes
  hostTransformVerified: boolean;    // delivered bytes are a measured host transform of a verified upstream response
  verbatimUpstreamVerified: boolean; // always equal to deliveredBytesVerbatim
  privacyScope: PrivacyScope;
  claimSummary: string;
  disclosures: BadgeDisclosure[];
}
```

### Mode-to-Capability Matrix (Enforced by BOTH Host Runtime AND Buyer Verifier)

| `executionMode` | Allowed `PromptEnvelopeMode` | Allowed 2xx `OutputDisposition` | Max Upstream Calls / Req | Max Wasm / RAM / Fuel | Resulting `TeeBadgeTier` | `fullTeVerified` |
|---|---|---|---|---|---|---|
| `mode_a_open_reseller` | `PASS_THROUGH_EXACT` only | `verbatim_upstream_passthrough` only | `1` successful (`2` max attempts, see retry rule) | 32 MiB / 1024 pg (64 MiB) / `500_000_000n` | `te_verified_reseller` | `true` |
| `mode_a_open_logic` | All 3 | `verbatim_handle`, `host_audited_transform`, `wasm_synthesized` | Manifest `<= 8` | 32 MiB / 1024 pg (64 MiB) / `500_000_000n` | `te_verified_open_logic` | `true` |
| `mode_b_private_verbatim` | `PASS_THROUGH_EXACT`, `PREFIX_AUGMENT` | `verbatim_handle`, `host_audited_transform` (`respond_bytes` statically banned!) | **`1` successful** (`2` max attempts, see retry rule) | **2 MiB / 256 pg (16 MiB) / `100_000_000n`** | `te_verified_private_logic` | `true` |
| `mode_b_private_transformed` | All 3 | `verbatim_handle`, `host_audited_transform`, `wasm_synthesized` | Manifest `<= 8` | **2 MiB / 256 pg (16 MiB) / `100_000_000n`** | `te_private_agent_transformed` | **`false`** |

**Verdict booleans follow the receipt's `OutputDisposition`, not the mode:**

| `outputDisposition` | `upstreamSourceVerified` | `deliveredBytesVerbatim` = `verbatimUpstreamVerified` | `hostTransformVerified` |
|---|---|---|---|
| `verbatim_upstream_passthrough`, `verbatim_handle` | `true` | `true` | `false` |
| `host_audited_transform` | `true` | **`false`** | `true` |
| `wasm_synthesized` | `false` | `false` | `false` |
| `error_sanitized`, zero upstream calls, or any failed check (always `tier: 'none'`) | `false` | `false` | `false` |

**Retry rule (`mode_a_open_reseller`, `mode_b_private_verbatim`; enforced by the host ABI AND by Algorithm B):** a second upstream call is allowed only after a retryable failure of the first:
- `httpStatus === 429` or `500 <= httpStatus <= 599`;
- a `200` response that broke off (`streamCompletedCleanly === false`);
- in the host ABI also a failed TLS connection, a dropped connection or a timeout before any response arrived. These leave no receipt entry; the receipt lists only calls that got a response.

Never after a complete `200`, a refusal such as `400`/`401`/`403`, or a policy denial such as a redirect. The host answers a disallowed second call with `ERR_FANOUT_LIMIT` (`-5`). A `scrubbedErrorCode` alone does not make a call retryable, because `400`/`401`/`403` carry one too.

*Hard Rule:* Any `mode_b_*` workload with `egressClass === 'external_tools'` is **ineligible** for `te_verified_private_logic` (max tier `te_private_agent_transformed`) and forced to `privacyScope = 'integrity_only'`.

---

## 3. Cryptography, Hardware Quote & 2-Stage Boot (`src/crypto/`)

### 3.1 Strict Duplicate-Key-Rejecting JSON Parser (`src/crypto/canonical.ts`)
Must reject any JSON object containing duplicate keys at **any** nesting depth (e.g., `{"model":"claude-opus-4-6","model":"claude-haiku-4-5"}`) before parsing into JS objects (closes `RT-04`, `ATK-14`). Implement a compact recursive-descent JSON lexer/parser (~120 LOC) that tracks a per-object `Set<string>` of unescaped key names and throws `DuplicateJsonKeyError` on collision, while also verifying valid JSON syntax (no trailing garbage, no unescaped control chars).

### 3.2 Canonical Keys & Signing (`src/crypto/keys.ts`)
- **`secp256k1` (`algId = 0x01`, default for `K_sign` and seller `peerId`)**:
  - Uses `@noble/curves/secp256k1` + `@noble/hashes/sha3` (`keccak_256`).
  - Public key: 33-byte compressed SEC1 hex (66 hex chars).
  - EVM `peerId`: last 20 bytes of `keccak_256(uncompressedPubKey.slice(1))` as 40 lowercase hex chars.
  - Signing: compute `digest = keccak_256(signingBytes)`, sign RFC 6979 with `lowS: true`, serialize 65 bytes `r(32) || s(32) || v(1)` where `v = recovery + 27` (`27 | 28`), hex-encoded (130 chars).
  - Verification: MUST reject `sig.length !== 65`, reject `v !== 27 && v !== 28`, **reject high-S (`s > SECP256K1_N / 2n`)**, recover compressed 33-byte pubkey from `(digest, r, s, v - 27)` and check constant-time equality against expected `enclaveSignPubKey` (or derived `peerId` for `seller-bound`).
- **`ed25519` (`algId = 0x02`, optional)**: `node:crypto` Ed25519 raw 32-byte pubkey, 64-byte signature directly over `signingBytes`.
- **`enclaveInstanceId`**: `SHA-256(u8(algId) || enclaveSignPubKeyBytes)` as `Hex32`.
- **`X25519` (`K_seal` / `enclaveEncPubKey`)**: `node:crypto` X25519 raw 32-byte public key. After `diffieHellman`, MUST reject all-zero shared secrets (`ss.every(b => b === 0)`).
- **Canonical Request & Response Hash Preimages (`hashRequest` / `hashResponse`)**:
  - `buyerRequestHash`: `'0x' + keccak_256(utf8(canonicalJcs({ method, path, bodyB64 })))` computed over the canonical plaintext request (`bodyB64 = Buffer.from(rawRequestBodyBytes).toString('base64')`) **before** E2E encryption.
  - `buyerResponseHash`: `'0x' + keccak_256(rawPlaintextResponseBodyBytes)` computed over the exact reconstructed plaintext response body bytes (after decrypting E2E chunks, excluding the transport header `x-antseed-streaming`).

### 3.3 Swappable Hardware Quote Boundary (`src/crypto/hardware-quote.ts`)
Matches `packages/antseed-verifier/src/caps/tee-tdx.ts` directly:

```ts
export interface TdMeasurements {
  mrTd: Uint8Array;      // 48B
  rtMr0: Uint8Array;     // 48B
  rtMr1: Uint8Array;     // 48B
  rtMr2: Uint8Array;     // 48B
  rtMr3: Uint8Array;     // 48B
  reportData: Uint8Array;// 64B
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
```

**Prototype Simulated TDX Quote Wire Format (100% real ECDSA P-256 X.509 chain):**
- Offline **Simulated Silicon Root CA** (ECDSA P-256 X.509 cert, pinned in `AntseedTeeTrustManifest.hardwareRootCaPem`) signs a **PCK Cert** (ECDSA P-256 X.509 cert with `notBefore`/`notAfter`).
- `quoteBody` (331 bytes):
  `magic("ASTX", 4B) || version(u16be=4) || teeType(u32be=0x00000081) || tcbStatusCode(u8: 0=UpToDate, 1=SWHardeningNeeded, 2=OutOfDate, 3=Revoked, 4=Unknown) || tdAttributes(8B: byte[0] bit 0 = debug) || mrTd(48B) || rtMr0(48B) || rtMr1(48B) || rtMr2(48B) || rtMr3(48B) || reportData(64B) || issuedAtSecs(u64be)`.
- Wire bytes: `quoteBody(331B) || u32be(pckDer.length) || pckDer || u32be(sigDer.length) || ecdsaP256Sha256(pckPrivKey, quoteBody)`.
- `createSimulatedVerifyQuoteFn(pinnedRootCaPem)`:
  1. Parses `quoteBody`, `pckDer`, `sigDer` (rejecting trailing bytes or bad magic/version/teeType).
  2. Uses `new crypto.X509Certificate(pckDer)` to verify `pck.verify(rootCert.publicKey)` and `pckValidFromSecs <= nowSecs <= pckValidToSecs`.
  3. Verifies ECDSA P-256 SHA-256 signature `sigDer` over `quoteBody` using `pck.publicKey`.
  4. Returns `{ status, td }` with real parsed `mrTd`, `rtMr0..3`, `reportData`, `debug`.
- `extendRtmr3(eventDigest48)` computes `rtMr3 = SHA-384(rtMr3 || eventDigest48)` (exact Intel TDX `TDG.MR.RTMR.EXTEND` semantics, initialized to `0x00^48`).

### 3.4 `antseed-rd-v2` Exact 64-Byte `report_data` Layout (`src/crypto/report-data.ts`)

```text
antseed-rd-v2(purpose, nonce32, ing) = SHA-512(
  utf8("antseed-rd-v2")                              // 13 bytes
  || u8(purpose)                                     // 0x01=INTERACTIVE | 0x02=DISCOVERY | 0x03=PROVISION
  || u32be(32) || nonce32                            // exact 32 bytes
  || 0x01 || u32be(20)  || hexToBytes(peerId)        // ALL purposes
  || 0x02 || u32be(32)  || hexToBytes(enclaveEncPubKey) // ALL purposes
  || [0x03 || u32be(1+K) || u8(algId) || hexToBytes(enclaveSignPubKey)] // REQUIRED for 0x01 & 0x02; FORBIDDEN for 0x03
  || [0x04 || u32be(32)  || hexToBytes(runtimeConfigHash)]              // REQUIRED for 0x01 & 0x02; FORBIDDEN for 0x03
  || [0x05 || u32be(32)  || hexToBytes(chainAnchorHash)]                // REQUIRED for 0x02; OPTIONAL for 0x01; FORBIDDEN for 0x03
  || [0x06 || u32be(32)  || hexToBytes(tlsTrustBundleHash)]             // REQUIRED for 0x03; FORBIDDEN for 0x01 & 0x02
)
```
Enforce strict per-purpose field presence rules in `buildAntseedRdV2()` — throw immediately if a forbidden field is present or a required field is absent.

### 3.5 Strict 2-Stage Boot & Sealing Protocol (`src/runtime/enclave-runtime.ts`)
State machine: `'BOOT_INIT' -> 'PROVISIONING' -> 'SERVING' -> 'TERMINATED'`.

1. **Stage 1 (`PROVISIONING`)**:
   - Enclave generates `K_seal` (X25519) ONLY. `K_sign = null`.
   - `getProvisioningQuote(nonce32)` mints `quotePurpose = 0x03` committing `(nonce32, peerId, enclaveEncPubKey, tlsTrustBundleHash)`.
   - Seller verifies Stage-1 quote and seals `ProvisioningBundleV1` (`{ executionMode, egressClass, wasmBytesB64, policyManifest, sealedAssets?: Record<string, string>, upstreamApiKeys?: Record<string, string>, upstreamCredentials?: Record<string, UpstreamCredential>, erc8004AgentId?, sellerContract? }`) using:
     - Ephemeral X25519 `sellerEph`, `ss = X25519(sellerEphPriv, enclaveEncPubKey)` (reject all-zero).
     - `salt = SHA-256(utf8("antseed-seal-v1") || sellerEphPub(32) || enclaveEncPubKey(32))`
     - `info = utf8("antseed-seal-bundle-v1") || hexToBytes(peerId) || hexToBytes(tlsTrustBundleHash)`
     - `key = HKDF-SHA256(ss, salt, info, 32)`, `iv = randomBytes(12)`
     - `aad = utf8("antseed-seal-aad-v1") || hexToBytes(peerId) || enclaveEncPubKey(32) || hexToBytes(tlsTrustBundleHash)`
     - `AES-256-GCM(key, iv, aad, utf8(canonicalJcs(bundle)))`.
2. **Atomic Lock -> Stage 2 (`SERVING`)** inside `provision(sealedBundle)`:
   - Reject with `ERR_LOADER_LOCKED` if `state !== 'PROVISIONING'`.
   - Decrypt & authenticate bundle with `K_seal_priv`.
   - Validate `policyManifest` invariants (mode vs egressClass, billingContract, fan-out caps, injection caps) and run `validateAndInstrumentWasm(rawWasmBytes, validationPolicy, maxFuel)` (on failure -> zeroize keys, transition to `'TERMINATED'`).
   - Compute canonical hashes:
     - `wasmModuleHash = SHA-256(rawWasmBytes)`
     - `policyManifestHash = SHA-256(utf8(canonicalJcs(policyManifest)))`
     - `egressPolicyHash = SHA-256(utf8(canonicalJcs(sortedAllowedUpstreams)))`
     - `sealedAssetsRootHash = SHA-256(utf8(canonicalJcs(sortedAssetIdToSha256Map)))` (empty object `{}` if none)
     - `workloadId = SHA-256(utf8("antseed-workload-v1") || u32be(utf8Len(executionMode)) || utf8(executionMode) || hexToBytes(wasmModuleHash) || hexToBytes(policyManifestHash) || hexToBytes(sealedAssetsRootHash) || hexToBytes(egressPolicyHash))`
   - Resolve one permitted credential for every allowed upstream and open host-stored sealed credentials (section 4.4). On failure: `ERR_PROVISIONING_REJECTED` with `cause: OAuthCredentialError`, wipe, `'TERMINATED'`.
   - Lock loader permanently (`loaderLocked = true`).
   - Extend hardware `RTMR3`:
     ```text
     rtmr3EventDigest = SHA-384(utf8("antseed-wasm-load-v1") || u32be(32) || hexToBytes(workloadId))
     quoteProvider.extendRtmr3(rtmr3EventDigest)
     ```
   - **ONLY NOW** generate `K_sign` (`secp256k1` by default) in enclave RAM.
   - Freeze `EnclaveConfigDocumentV1`, compute `runtimeConfigHash = SHA-256(utf8(canonicalJcs(configDoc)))`, transition to `'SERVING'`.
   - `getInteractiveAttestation(challengeNonce32, sellerSigner)` mints `quotePurpose = 0x01` quote + `seller-bound` signature over `keccak_256(utf8("antseed-seller-bound-v1") || challengeNonce32 || bundleDigest || hexToBytes(peerId))`, where `bundleDigest = SHA-256(utf8(canonicalJcs({ quoteB64, configDoc, policyManifest })))` (covering all attestation evidence minus `sellerBoundSignature`).

### 3.6 In-Enclave Buyer ↔ Enclave E2E Confidentiality (`antseed-e2e-v1`)
Mandatory for `privacyScope = 'node_confidential' | 'e2e_tee_confidential'`:
- Buyer generates fresh ephemeral X25519 `(buyerEphPriv, buyerEphPub)` per request and computes `ss = X25519(buyerEphPriv, session.enclaveEncPubKey)` (reject all-zero).
- Key derivation:
  ```text
  salt = SHA-256(utf8("antseed-e2e-v1") || buyerEphPub(32) || enclaveEncPubKey(32))
  info = utf8("antseed-e2e-keys-v1") || hexToBytes(buyerPeerId) || hexToBytes(sellerPeerId)
         || u32be(utf8Len(channelId)) || utf8(channelId)
         || u32be(utf8Len(requestId)) || utf8(requestId)
  okm  = HKDF-SHA256(ss, salt, info, 88)
  reqKey = okm[0..32]; reqIv = okm[32..44]; respKey = okm[44..76]; respIv = okm[76..88]
  ```
- **Request (`E2eRequestEnvelopeV1`)**:
  `aad = utf8("antseed-e2e-req-v1") || hexToBytes(buyerPeerId) || hexToBytes(sellerPeerId) || u32be(len(channelId)) || utf8(channelId) || u32be(len(requestId)) || utf8(requestId) || buyerEphPub(32)`. Encrypts canonical encoded request JSON with `AES-256-GCM(reqKey, reqIv, aad, plaintext)`.
- **Response / SSE Chunks (`E2eResponseChunkV1`)**:
  For `seq = 0, 1, 2, ...` (`isFinal: boolean`):
  - `chunkIv = respIv XOR (0x00^4 || u64be(seq))`
  - `aad = utf8("antseed-e2e-resp-v1") || hexToBytes(buyerPeerId) || hexToBytes(sellerPeerId) || u32be(len(channelId)) || utf8(channelId) || u32be(len(requestId)) || utf8(requestId) || u64be(seq) || u8(isFinal ? 1 : 0)`
  - Encrypts chunk plaintext with `AES-256-GCM(respKey, chunkIv, aad, chunkPlaintext)`.
  - Buyer decrypts each chunk in real time, enforcing strictly sequential `seq = 0..N` terminating with `isFinal === true`.
- **Untrusted Host Proxy Simulation**: The demo & `RT-20` route every buyer request/response through an observing `HostTransportProxy` that inspects all wire bytes — proving zero plaintext prompt or response bytes ever appear outside the enclave when `e2eEncrypted === true`!

---

## 4. In-Enclave TLS 1.3 Egress & Local HTTPS Fixtures (`src/tls/`)

### 4.1 Real X.509 Chains & CT SCTs (`src/tls/ca-fixtures.ts`)
Using `openssl`, generate real ECDSA P-256 3-tier X.509 chains at test/demo startup:
1. **Trusted Upstream Chain (`PinnedRootCA -> IntermediateCA -> Leaf`)**:
   - `api.anthropic.com` leaf cert (`SAN: DNS:api.anthropic.com`, valid `[now - 1h, now + 24h]`)
   - `api.openai.com` leaf cert (`SAN: DNS:api.openai.com`, valid `[now - 1h, now + 24h]`)
   - **Expired Leaf Variant** (`api.anthropic.com` signed by the SAME trusted Intermediate CA, but `notBefore = now - 48h`, `notAfter = now - 24h` — used for `RT-20` clock-rollback attack!)
2. **Rogue Attacker Chain (`RogueRootCA -> RogueIntermediate -> FakeLeaf(SAN: DNS:api.anthropic.com)`)**:
   - Used for `RT-01` MITM proxy test (even with `process.env.NODE_EXTRA_CA_CERTS` pointing to `RogueRootCA`!).
3. **Real Signed CT SCTs, embedded in the leaf certificate**: two pinned CT Log ECDSA P-256 keypairs (`ct-log-alpha`, `ct-log-beta`) sign `SHA-256(utf8("antseed-sct-v1") || tbsWithoutSctDer || u64be(sctTimestampMs))`. The enclave verifies them against the CT log keys in the measured `UpstreamTlsTrustBundle` and requires `>= 2` distinct valid logs.
   - **Minting (as in RFC 6962):** mint a precertificate without SCTs, let the logs sign its `tbsCertificate`, then mint the final leaf with the same key, serial number, names, SAN and validity plus the X.509 extension `1.3.6.1.4.1.11129.2.4.2`. The two may differ only in that extension, which is checked byte for byte.
   - **Extension value:** an `OCTET STRING` that holds the UTF-8 bytes of canonical `{ version: 1, scts: [{ logId, timestampMs, signatureB64 }] }`. The OID and the precertificate scheme are those of RFC 6962; the content is this package's own format, not the RFC's binary SCT list.
   - **`extractCertSctBundle`:** a strict DER parser (definite, minimal lengths; no trailing bytes) removes the extension and re-encodes the three enclosing lengths, which gives `tbsWithoutSctDer`. A repeated extension or malformed DER is refused.
   - **Bad-SCT fixtures (`CaFixtures.badSct`):** leaves with no, one, forged or another certificate's SCTs, issued by the *trusted* intermediate for the right host, so only the SCT check can refuse them.

### 4.2 Hardened In-Enclave TLS 1.3 Client (`src/tls/pinned-egress.ts`)
Every outbound request inside the enclave MUST enforce ALL of the following:
1. **Zero OS / Env CA Trust**: Pass explicit `ca: [upstream.rootCertPem]` to `https.request` / `tls.connect` (Node's explicit `ca` option overrides default roots AND ignores `NODE_EXTRA_CA_CERTS`). Set `rejectUnauthorized: true`, `minVersion: 'TLSv1.3'`, `servername: upstream.host` (SNI).
2. **Strict Hostname, SAN & Issuer SPKI Pinning**:
   - Connect to resolved host/local mock address while passing `servername: upstream.host` and `Host: upstream.host`.
   - Call `tls.checkServerIdentity(upstream.host, peerCert)` explicitly (rejects SAN mismatch).
   - Extract full chain via `socket.getPeerCertificate(true)`; compute `leafCertSha256 = SHA-256(leaf.raw)`, `leafSpkiSha256 = SHA-256(leafPubKeySpkiDer)`, and `issuerSpkiSha256 = SHA-256(issuerPubKeySpkiDer)`; require `upstream.issuerSpkiPins.includes(issuerSpkiSha256)`.
   - Extract `leafCertNotBeforeMs = Date.parse(leaf.valid_from)` and `leafCertNotAfterMs = Date.parse(leaf.valid_to)`; check against enclave trusted clock (`enclaveClockMs() >= buildFloorTs`). *(For testing `RT-20(b)` without mutating host OS time: `PinnedEgressClient` accepts an optional `simulatedEnclaveClockMs` override; when set to a past timestamp for the clock-rollback test, TLS performs full cryptographic signature + CA chain + SPKI + SAN verification via `X509Certificate.verify` against `simulatedEnclaveClockMs` so the enclave genuinely completes TLS against the expired trusted cert and emits a signed receipt whose `leafCertNotAfterMs < buyerNowMs` is then cryptographically caught and rejected by Buyer Algorithm B!)*
   - Verify `>= upstream.minSctCount` (`2` in the fixtures) distinct CT log signatures over the leaf's `tbsWithoutSctDer` (section 4.1).
   - **All of these checks finish before the first HTTP byte is written.** If one fails, the socket is destroyed, and the upstream has received no header, credential or prompt.
3. **Protocol Hygiene**:
   - Reject any path not in `upstream.allowedPaths`, any `..`, query string, or `\r`/`\n` in path/headers.
   - Always send `Accept-Encoding: identity`; reject any response with non-identity `Content-Encoding` (`gzip`, `br`, `deflate`).
   - **Disable redirects**: any `statusCode >= 300 && statusCode < 400` immediately fails with `UPSTREAM_POLICY_DENIED` (`RT-02`).
   - Inject `Authorization` / `x-api-key` strictly from the enclave-private credential vault (never from guest). The measured `fixedHeaders` are added too; they may not name a protected header (section 4.4).
4. **Canonical Response & SSE Streaming Parser**:
   - **JSON mode**: parse with duplicate-key-rejecting parser; extract `servedModel`, `upstreamRequestId`, `usage` (Anthropic `input_tokens`/`output_tokens`/`cache_read_input_tokens` AND OpenAI `prompt_tokens`/`completion_tokens`/`prompt_tokens_details.cached_tokens`).
   - **SSE streaming mode**: increment `SHA-256(upstreamBody)` and E2E chunk encryption on every raw chunk; ignore SSE comments (`: ...\n\n` — zero effect on token count, kills `RT-11`!); parse `data: {...}` events to extract `servedModel`, `upstreamRequestId`, authoritative `usage`, and the terminal event of the endpoint in use. A terminal event of another endpoint does not count:

     | Endpoint | Terminal event |
     |---|---|
     | `/v1/messages` | `message_stop` (SSE `event:` name or JSON `type`) |
     | `/v1/chat/completions` | `data: [DONE]` |
     | `/v1/responses` | JSON `type === 'response.completed'`; no `[DONE]` is expected. A stream that ends with `response.incomplete` counts as truncated; `response.failed` is an upstream error. |

   - **Authoritative usage:** only when the upstream reported both the input and the output count as safe integers `>= 0`. A missing, empty (`usage: {}`), partial or malformed usage object is not authoritative, and such a response cannot be billed or pass Algorithm B as a success.
   - Set `streamCompletedCleanly = true` **ONLY** when HTTP response ends cleanly (`res.complete === true`, no `aborted`/`error`/premature TCP RST) **AND** (if SSE) terminal SSE event was observed (`RT-07`, `RT-18`).
5. **Closed Error Scrubbing (`RT-14`, `F-12`)**:
   - If `httpStatus !== 200`, discard raw upstream error headers & body immediately inside the TLS client, map status to `ScrubbedUpstreamErrorCode`, and never expose upstream error text or API key fragments to Wasm or buyer.

### 4.3 Local Mock HTTPS Upstream Servers (`src/tls/mock-upstreams.ts`)
Real `node:https` TLS 1.3 servers listening on `127.0.0.1` ephemeral ports:
- **Anthropic Mock (`api.anthropic.com`)**: `/v1/messages` supporting buffered JSON AND chunked SSE (`message_start` -> `content_block_delta` chunks -> `message_delta` with `usage` -> `message_stop`), configurable faults (429/503 for failover test, mid-stream TCP RST `socket.destroy()` for `RT-18`, `: keepalive` comment padding for `RT-11`, 401/500 echoing `x-api-key` header for `RT-14`, model-mismatch response for `RT-03`, expired-cert server for `RT-20`).
- **OpenAI Mock (`api.openai.com`)**: `/v1/chat/completions` (SSE ends with a `usage` chunk and `data: [DONE]`) & `/v1/responses` (SSE ends with `response.completed` carrying `usage`, without `[DONE]`), both with JSON and `store: false` verification. `rawUsage` replaces the usage object for tests.
- **Rogue MITM Proxy**: presents `RogueRootCA` cert for `api.anthropic.com` (`RT-01`).
- **302 Redirect Trap**: valid TLS server returning `302 Location: https://evil.local/steal` (`RT-02`).
- **OAuth2 Token Server (`oauth.antseed-mock.local`)**: `/token` (form) and `/v1/oauth/token` (JSON). Every refresh token works once; a second use returns `400 invalid_grant`. Each path accepts only its own `Content-Type` (`415` otherwise). A rogue twin uses the `RogueRootCA`.
- **Bad-SCT Servers (`badSct`)**: model and token servers with the certificates of the same name from section 4.1.
- **Instrumentation**: every server counts the decrypted bytes it received (`receivedBytes`), so a test can prove that nothing was sent, not only that no complete request arrived.
- **Bearer Upstreams**: `cloud-iam-claude` (`iam.anthropic.example`, `cloud_iam_oauth`) and `claude-oauth` (`api.anthropic.com`, `consumer_oauth`) return 401 unless the token server currently accepts the bearer token.

### 4.4 Rotating OAuth2 Credentials (`src/runtime/oauth-credentials.ts`)
General support for upstreams that authenticate with short-lived bearer tokens: cloud IAM (for example Vertex AI or Azure), delegated enterprise OAuth2, and consumer or subscription accounts. A credential class describes what an account can do. Whether a manifest may list such an upstream is a policy decision outside this section.

**Pinned policy.** These optional fields exist in the measured `UpstreamTlsTrustBundle` and in the signed `approvedUpstreams[]`. The seller cannot set them:

| Field | Default | Meaning |
|---|---|---|
| `allowedAuthSchemes` | `['api_key']` | Credential kinds the upstream accepts |
| `credentialClass` | `'commercial_api'` | Kind of account behind the credential |
| `enforcesStatelessStoreFalse` | `credentialClass !== 'consumer_oauth'` | The API can be told not to store requests. Must not be `true` for `consumer_oauth` |
| `fixedHeaders` | none | Static headers for model requests |
| `oauthTokenEndpoint` | none | `{ host, path, issuerSpkiPins, minSctCount, allowedCtLogIds, requestEncoding?: 'json' \| 'form', fixedHeaders? }`; required for `oauth2_bearer`. `requestEncoding` defaults to `'json'`. The trust bundle adds `rootCertPem` |

An `oauthTokenEndpoint` is checked wherever it is present, even if only API keys are allowed:
- `host`: a DNS hostname or an IP literal, without port, user info or path. `path`: starts with `/`, visible ASCII, no `?`, `#` or `..`.
- `issuerSpkiPins`: distinct 64-digit lowercase hex values, at least one. `allowedCtLogIds`: distinct ids of 1 to 128 visible ASCII characters, at least one. `minSctCount`: an integer from 1 to the number of allowed logs.
- `rootCertPem`: exactly one certificate that parses and is a CA. The enclave checks this at provisioning and before every refresh.

A refresh needs `oauth2_bearer` in `allowedAuthSchemes`. The scheme is checked before a credential is requested, so an upstream that allows only API keys can never cause a refresh.

`fixedHeaders` may not contain `host`, `authorization`, `x-api-key`, `anthropic-version`, `content-type`, `content-length`, `accept`, `accept-encoding`, `connection`, `transfer-encoding`, `proxy-authorization`, `cookie`, `expect`, `te`, `trailer` or `upgrade`, in any letter case.

**Refresh.**
1. *Proactive*: before a request, when `nowMs >= expiresAtMs - refreshSkewMs` (default 30,000 ms) and a refresh token exists.
2. *Reactive*: after an HTTP 401 the response is discarded unread, the token refreshed and the request repeated once. If another request has already replaced the failed token, its successor is used without a refresh. The guest and the receipt see one upstream call.
3. *Single flight*: concurrent callers share one refresh per upstream, so a single-use refresh token is never sent twice in parallel. A caller that times out does not cancel it for the others.
4. *Content*: exactly `grant_type`, `refresh_token` and, if provisioned, `client_id` and `client_secret`. No buyer or guest data is reachable from this code.
5. *Transport*: the same client as for model calls (section 4.2). A failed handshake, chain, name, issuer or SCT check means that no HTTP byte was sent. `oauthConnectTargets` changes only the address, never the checked name. Non-200 responses are discarded unread. Error reasons are fixed texts.
6. *Answer*: `token_type` must be a string equal to `bearer` in any letter case. `expires_in` must be an integer from 1 to 31,536,000 seconds, `expires_at` (seconds or milliseconds) an integer in the future and at most 365 days away. At least one is required. If both are present they may differ by at most 60 s, and the earlier one counts. Anything else is `UPSTREAM_AUTH_FAILED`.
7. *No refresh token*: the access token is used until `expiresAtMs`, then refused locally with `CREDENTIAL_EXPIRED`.

**Lifecycle (`lifecycleState`).** A refresh token may work only once, so a failed refresh is judged by whether the token may already be spent. `PinnedEgressError` carries `requestTransmitted` and `httpStatus` for this:

| State | Reached when | Next refresh |
|---|---|---|
| `ready` | Initially and after success. Also after a failure before the first HTTP byte, a `429` or a redirect | Allowed |
| `refreshing` | A refresh is running | Shared |
| `persistence_pending` | Rotated, but the host has not confirmed storage | Storage is retried first |
| `reprovision_required` | The token server answered `400`, `401` or `403` | `CREDENTIAL_REPROVISION_REQUIRED`, nothing is sent |
| `outcome_unknown` | Any other failure after sending: reset, timeout, `5xx`, malformed answer | `CREDENTIAL_OUTCOME_UNKNOWN`, nothing is sent |

The last two are final for this enclave instance; the seller has to provision a new credential. An access token that is still valid remains in use. `EnclaveRuntime.credentialStatus(upstreamId)` shows the state to the host.

**Sealed persistence (`antseed-cred-seal-v1`).** Each rotation raises `rotationVersion` and gives the host a `SealedCredentialBlobV1` (`{ version: 1, workloadId, upstreamId, rotationVersion, ivB64, ciphertextB64, tagB64 }`) to store:
- `domain = utf8("antseed-cred-seal-v1")`
- `key = HKDF-SHA256(hardwareSealKey, SHA-256(domain), domain || hexToBytes(workloadId) || u32be(utf8Len(upstreamId)) || utf8(upstreamId), 32)`, `iv = randomBytes(12)`
- `aad = utf8(canonicalJcs({ domain, workloadId, upstreamId, rotationVersion }))`
- `AES-256-GCM(key, iv, aad, utf8(canonicalJcs({ accessToken, refreshToken?, expiresAtMs, clientId?, clientSecret?, scopes?, rotationVersion })))`

**Confirmed storage.** `onSealedCredential(blob)` may be asynchronous. Returning or resolving confirms that the blob is stored:
1. After a rotation the new credential is kept in memory as `persistence_pending`. The rollback floor stays where it is.
2. Once storage is confirmed, the floor rises to the new version and the credential may be used.
3. If the callback throws or rejects, the caller gets `CREDENTIAL_PERSISTENCE_FAILED` (`UPSTREAM_AUTH_FAILED` outside the credential manager; after an upstream 401, that 401). The next request offers the same blob again, without another refresh.

Without a callback, rotated credentials are `ephemeral`: they are used at once and end with the enclave. A rotation version that would exceed the safe integer range is refused before the refresh token is sent.

At provisioning the enclave compares the blob with `minCredentialVersions`:

| Host behaviour | `OAuthCredentialError.code` |
|---|---|
| Older blob, or no blob although the minimum is above 0 | `CREDENTIAL_ROLLBACK_DETECTED` |
| Blob of another workload or upstream | `CREDENTIAL_CROSS_WORKLOAD_REPLAY` |
| Changed field, something other than a blob, or sealed on other hardware | `CREDENTIAL_UNSEAL_FAILED` |
| `clientId` differs from the one in the provisioning bundle. A new `clientSecret` is accepted | `CREDENTIAL_CLIENT_MISMATCH` |
| Credential kind not permitted for the upstream | `CREDENTIAL_POLICY_DENIED` |
| Missing, malformed or conflicting credential | `CREDENTIAL_INVALID` |

**Limits.**
- Resuming after a restart needs three things from the caller: the same `hardwareSealKey`, the newest `SealedCredentialBlobV1` from the host's storage, and `minCredentialVersions` from a monotonic counter that the host cannot reset. By default the runtime has none of them: the seal key is random per instance and the version floors live in memory, so neither persistence nor rollback protection reaches past a restart.
- `minCredentialVersions` stands for a hardware monotonic counter. The caller supplies it, so rollback protection is only as good as that number.
- A storage callback that never settles blocks that upstream: requests time out, but no token is lost.
- If the enclave stops between a rotation and the host's write, or the token server's answer is lost, the newest refresh token is gone and the seller has to provision again.
- `workloadId` is part of the seal, so a changed module or policy needs a new credential.

---

## 5. Wasm ABI, Static Validator, Fuel Rewriter & Sandbox (`src/wasm/`)

### 5.1 Guest Exports (ONLY 2 — `antseed_alloc` DELETED)
- `memory`: defined linear memory (never imported), non-shared, `flags === 0x01` (explicit `max <= policy.maxMemoryPages`).
- `antseed_handle_request() -> i32`: single entry point; returns `0` on success or `-errno`.

### 5.2 Frozen 13-Function Host Import ABI (`module = "antseed_rt"`)
All host-to-guest transfers use caller-supplied `(out_ptr, out_cap)`.

| # | Import Name | Signature | JSPI Async | Allowed Modes |
|---|---|---|---|---|
| 1 | `req_meta` | `(out_ptr: i32, out_cap: i32) -> i32` | Sync | All |
| 2 | `req_body_read` | `(offset: i32, out_ptr: i32, len: i32) -> i32` | Sync | All |
| 3 | `asset_read` | `(asset_id: i32, offset: i32, out_ptr: i32, len: i32) -> i32` | Sync | `mode_a_open_logic`, `mode_b_*` |
| 4 | `det_random` | `(out_ptr: i32, len: i32) -> i32` | Sync | All |
| 5 | `upstream_call_sealed` | `(profile_id: i32, env_ptr: i32, env_len: i32, env_mode: i32) -> i32` | **Async** | All |
| 6 | `upstream_stream_to_buyer` | `(profile_id: i32, env_ptr: i32, env_len: i32, env_mode: i32) -> i32` | **Async** | All |
| 7 | `upstream_handle_info` | `(handle: i32, out_ptr: i32, out_cap: i32) -> i32` | Sync | All |
| 8 | `upstream_call_inspectable` | `(profile_id: i32, env_ptr: i32, env_len: i32, env_mode: i32) -> i32` | **Async** | **`mode_a_open_logic` & `mode_b_private_transformed` ONLY** (statically REJECTED in `mode_a_open_reseller` & `mode_b_private_verbatim`!) |
| 9 | `upstream_read_body` | `(handle: i32, offset: i32, out_ptr: i32, len: i32) -> i32` | Sync | Same as #8 (`mode_a_open_logic` & `mode_b_private_transformed` ONLY) |
| 10 | `respond_from_handle` | `(handle: i32) -> i32` | Sync | All |
| 11 | `respond_transform_handle` | `(handle: i32, op_id: i32, meta_ptr: i32, meta_len: i32) -> i32` | Sync | `mode_a_open_logic`, `mode_b_*` |
| 12 | `respond_bytes` | `(status: i32, hdr_ptr: i32, hdr_len: i32, body_ptr: i32, body_len: i32) -> i32` | Sync | **`mode_a_open_logic` & `mode_b_private_transformed` ONLY** (statically REJECTED in `mode_a_open_reseller` & `mode_b_private_verbatim`!) |
| 13 | `respond_error` | `(http_status: i32, error_code_enum: i32) -> i32` | Sync | All |

**Locked `env_mode` integer values:** `0 = PASS_THROUGH_EXACT`, `1 = PREFIX_AUGMENT`, `2 = AGENT_TRANSFORMED`.

**Locked `respond_transform_handle` `op_id` values:**
- `1` = **`envelope-wrap-v1`**: `meta_len <= 1024`, dup-key-rejected JSON conforming strictly to `EnvelopeWrapMetaV1` (`schemaVersion: 1`, optional `routeClass ∈ {'fast','balanced','deep','fallback'}`, optional `guardrailVerdict ∈ {'pass','flagged_sensitive','policy_bounded'}`, optional integer `confidenceBps` `0..10000`, optional `citations` array max 16 of `{ docId: /^[a-zA-Z0-9._:/-]{1,64}$/, chunkIndex: int>=0, scoreBps?: 0..10000 }` — unknown keys & free-text strings hard-rejected with `-3`). Emits canonical JSON `{"antseedEnvelopeVersion":1,"providerMeta":{...},"upstreamContent":"<exact sealed content>"}`.
- `2` = **`pii-redact-v1`**: **`meta_len === 0` REQUIRED** (non-zero returns `-3`). Parses the JSON response strictly and redacts **string values in content fields only**. Object keys and protocol fields (`id`, `model`, `type`, `role`, `object`, `index`, `event`, `finish_reason`, `stop_reason`, `stop_sequence`, `tool_use_id`, `tool_call_id`, `call_id`) are never changed; tool-call arguments are content. If nothing matches, the original bytes are returned. SSE and invalid JSON are refused. Fixed host-compiled regexes only (email -> `[REDACTED_EMAIL]`, US SSN -> `[REDACTED_SSN]`, API keys `sk-*`/`sk-ant-*`/`Bearer *`/`ghp_*`/`AKIA*` -> `[REDACTED_SECRET]`, Luhn-valid 13–19 digit cards -> `[REDACTED_CARD]`). Enforces `redactedBytes <= max(256, floor(upstreamTextBytes * 0.25))` (else traps `TRANSFORM_CAP_EXCEEDED`).

**Locked `respond_error` closed enums:**
- `http_status ∈ {400, 403, 429, 502, 503, 504}`
- `error_code_enum ∈ {1: 'RATE_LIMITED', 2: 'UPSTREAM_ERROR', 3: 'GUARDRAIL_BLOCKED', 4: 'INVALID_REQUEST', 5: 'SERVICE_UNAVAILABLE'}` (zero guest text). Locks `sinkState = 'COMMITTED'` and sets `outputDisposition = 'error_sanitized'`.

**Exact Handler -> `OutputDisposition` Mapping:**
- `upstream_stream_to_buyer` (clean EOF) & `respond_from_handle`: `'verbatim_upstream_passthrough'` iff `executionMode === 'mode_a_open_reseller' && envMode === 0`; else `'verbatim_handle'`.
- `respond_transform_handle`: `'host_audited_transform'`.
- `respond_bytes`: `'wasm_synthesized'`.
- `respond_error` or aborted stream (`UPSTREAM_TRUNCATED`): `'error_sanitized'` (non-2xx status).

**Recoverable `i32` error codes:** `0` (`OK`), `-1` (`ERR_EPERM`), `-2` (`ERR_NOT_FOUND`), `-3` (`ERR_INVALID_ARG`), `-4` (`ERR_ENVELOPE_VIOLATION`), `-5` (`ERR_FANOUT_LIMIT`), `-9` (`ERR_BAD_HANDLE`), `-12` (`ERR_BUF_TOO_SMALL`), `-20` (`ERR_UPSTREAM_TLS`), `-21` (`ERR_STREAM_ABORTED`), `-22` (`ERR_UPSTREAM_HTTP`).

**Non-Recoverable Hard Traps (`WasmSandboxError`):**
`OUT_OF_BOUNDS_SLICE`, `DOUBLE_STREAM_OR_SINK_LOCKED`, `SEALED_HANDLE_READ_FORBIDDEN`, `INVALID_HANDLE_FORGERY`, `REENTRANT_HOST_CALL`, `ZERO_UPSTREAM_SYNTHESIS`, `TRANSFORM_CAP_EXCEEDED`, `OUT_OF_FUEL`, `CALL_DEPTH_EXCEEDED`, `WALL_TIMEOUT`, `GUEST_TRAP_UNREACHABLE`.

**Critical ABI Safety Rules:**
- **`det_random` limits (both backends):** at most `4096` bytes per call and `65536` bytes per request. A call over either limit returns `ERR_INVALID_ARG` (`-3`), writes nothing and does not use up the budget.
- **Retry eligibility:** the dispatcher remembers the outcome of the last upstream call and applies the retry rule of section 2 before any connection is opened.
- **JSON keys in guests:** `guests/abi.zig` unescapes keys (`\"`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t`, `\uXXXX`) before comparing them, so `"\u006dodel"` is `model`, as in the host's strict parser.
- **Host-transform choice:** `mode_b_host_transform.wasm` takes the operation from sealed asset `1` only (default `1` if the asset is missing). The buyer's request cannot choose it.
- **Overflow-safe slice bounds (`src/wasm/abi.ts`):** reject `!Number.isInteger(ptr) || !Number.isInteger(len) || ptr < 0 || len < 0 || len > maxLen`; check `BigInt(ptr >>> 0) + BigInt(len >>> 0) <= BigInt(mem.buffer.byteLength)`. Always re-read `mem.buffer` fresh (never retain across `await`).
- **JSPI copy-before-await & single-flight lock:** Assert `!ctx.inAsyncCall` (else trap `REENTRANT_HOST_CALL`), copy guest input slice into host `Buffer` synchronously before `await`, re-acquire `mem.buffer` after `await`.
- **Single-shot `sinkState` (`'OPEN' -> 'STREAMING' -> 'COMMITTED' | 'ABORTED'`):** `upstream_stream_to_buyer` transitions `'OPEN' -> 'STREAMING'` **synchronously before TLS connect**. Any call to `upstream_stream_to_buyer`, `respond_from_handle`, `respond_transform_handle`, `respond_bytes`, or `respond_error` when `sinkState !== 'OPEN'` **hard traps `DOUBLE_STREAM_OR_SINK_LOCKED`**.
- **Handle isolation:** Per-request `Map<number, HostHandle>` (IDs start at `1`, destroyed at request end). `upstream_read_body` on a `sealed` handle traps `SEALED_HANDLE_READ_FORBIDDEN`; on unknown ID traps `INVALID_HANDLE_FORGERY`. `respond_from_handle` / `respond_transform_handle` on an `inspectable` or unknown handle traps `INVALID_HANDLE_FORGERY`.

### 5.3 Strict MVP-Only Static Validator (`src/wasm/validator.ts`)
Runs on `rawWasmBytes` **after** `wasmSha256 = SHA-256(rawWasmBytes)` and **before** fuel rewriting:
- Caps: `maxWasmBytes` (Mode A `32 MiB`, Mode B `2 MiB`), `maxMemoryPages` (Mode A `1024`, Mode B `256`), `maxTableElements = 1024`, `maxFunctions = 4096`, `maxLocalsPerFn = 256`, `maxGlobals = 256`, `maxDataSegments = 64`, `maxElemSegments = 64`, `maxTotalInstructions = 250_000`.
- Allowed section IDs: `0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11`. **HARD-REJECT** `8` (`Start`), `12` (`DataCount`), `13` (`Tag`), or `> 11`.
- Type (1): MVP numeric (`0x7F/0x7E/0x7D/0x7C`), result arity `<= 1`.
- Import (2): `kind === 0x00` (function) ONLY; `module === 'antseed_rt'`; exact signature match; per-mode allowlist.
- Table (4): `count <= 1`, `funcref (0x70)`, `initial <= 1024`, `max <= 1024`.
- Memory (5): **exactly `1` memory**, `flags === 0x01` (explicit max, non-shared, non-mem64), `initial <= max <= policy.maxMemoryPages`.
- Global (6): `count <= 256`, MVP numeric types + constant init expr only.
- Export (7): must export `memory` (idx 0) and `antseed_handle_request` (`() -> i32`); forbid `__antseed_*` prefix.
- Element (9) & Data (11): MUST use active table-0 element segments (`flags === 0x00`) in Section 9 and active memory-0 data segments (`flags === 0x00`) in Section 11 ONLY (hard-reject passive, declarative, or multi-table/multi-memory segment flags); segment counts `<= 64` each.
- Code (10) exhaustive opcode allowlist: allow MVP `0x00..0x05`, `0x0B..0x11`, `0x1A..0x1B`, `0x20..0x24` (local/global indices checked against original counts), `0x28..0x40`, `0x41..0xBF`, plus O(1) sign-ext `0xC0..0xC4`. **HARD-REJECT ALL `0xFC`** (kills `memory.fill`, `memory.copy`, `table.grow`), `0xFD`, `0xFE`, `0xFB`, `0x06..0x09`, `0x12..0x13` (tail calls), `0x18..0x19`, `0x1C`, `0x1F`, `0xD0..0xD6`, and any unknown byte.

### 5.4 Zero-Nesting Fuel + Call-Depth Rewriter (`src/wasm/fuel.ts`)
Appends (never shifts existing indices or relative `br`/`br_if`/`br_table` depths):
- Types (reusing if present): `(i64)->()`, `()->()`, `()->i64`, `()->i32`.
- Private mutable globals: `$G_FUEL: (mut i64) = maxFuel`, `$G_DEPTH: (mut i32) = 0`.
- Internal helper functions:
  - `$__charge_fuel(cost: i64)`: `$G_FUEL -= cost; if ($G_FUEL < 0) unreachable`.
  - `$__enter_fn(cost: i64)`: `$G_DEPTH += 1; if ($G_DEPTH > 128) unreachable; $G_FUEL -= cost; if ($G_FUEL < 0) unreachable`.
  - `$__exit_fn()`: `$G_DEPTH -= 1`.
  - Exported `__antseed_fuel_remaining() -> i64`, `__antseed_depth_get() -> i32`.
- Rewrite each original function body:
  - Prologue (before instr 0): `i64.const <entryCost>; call $__enter_fn`.
  - After every `loop (0x03 bt)`, `if (0x04 bt)`, `else (0x05)`, and non-final `end (0x0B at depth > 0)`: `i64.const <blockCost>; call $__charge_fuel`.
  - Before every `memory.grow (0x40 0x00)`: `i64.const 10000; call $__charge_fuel`.
  - Before every `return (0x0F)` AND before depth-0 final `end (0x0B)`: `call $__exit_fn`.
- Assert `WebAssembly.validate(instrumented) === true`.
- On `WebAssembly.RuntimeError`: classify via `__antseed_fuel_remaining() < 0n` -> `OUT_OF_FUEL`, `__antseed_depth_get() > 128` -> `CALL_DEPTH_EXCEEDED`, else `GUEST_TRAP_UNREACHABLE`. Compute `fuelConsumed = maxFuel - max(0n, remaining)`.

### 5.5 Worker + JSPI Sandbox Execution (`src/wasm/sandbox.ts`)
- Default `sandboxBackend: 'worker'` (plus `'in-process'` option sharing identical validator/fuel/ABI code).
- In `'worker'` mode: spawn a dedicated Node 24 `worker_threads.Worker` (`src/wasm/sandbox-worker.ts`) receiving ONLY `{ instrumentedBytes, reqMetaJson, reqBody, readonlyAssets }` — **zero `K_sign`, `K_seal`, API keys, or cross-buyer state ever enter the Worker V8 heap**.
- Inside the Worker, async host imports wrap `postMessage` RPCs in `new WebAssembly.Suspending(async (...) => rpcCall(...))` and run `await WebAssembly.promising(instance.exports.antseed_handle_request)()`.
- Parent enforces **active guest-CPU timer** (paused during upstream TLS awaits) + **outer wall-clock timer**; on timeout calls `await worker.terminate()` and fails with `WALL_TIMEOUT`.

---

## 6. Prompt Envelopes, Anti-Decoy & Billing (`src/runtime/`)

### 6.1 Host-Constructed Prompt Envelopes (`src/runtime/prompt-envelope.ts`)
- Host parses buyer request using the duplicate-key-rejecting JSON parser into immutable `SealedBuyerRequest` (`canonicalModel`, `messages`, `buyerSystem?`, `buyerInputBytes`, `buyerVisibleFreshInputTokens`, `maxTokens?`, `temperature?`, `topP?`, `stop?`, `thinking?`, `reasoningEffort?`, `tools?`, `toolChoice?`, `responseFormat?`, `stream`). `max_tokens` / `max_completion_tokens` / `max_output_tokens` are one parameter, and so are `stop` / `stop_sequences`. Two spellings with different values are refused.
- **Parameter preservation (`evaluateParamPreservation`)** is the single definition of a downgrade, used by every envelope mode and by Algorithm B:

  | Parameter | Downgrade |
  |---|---|
  | `maxTokens` | Buyer set `N`: any limit `< N`. **Buyer omitted it: any limit at all**, because omitted means unbounded. `null` always. |
  | `temperature`, `topP`, `thinking`, `tools`, `toolChoice`, `responseFormat` | A value the buyer set is changed or missing. Also: `thinking` explicitly disabled when the buyer omitted it, and `toolChoice: none` when the buyer sent tools without a choice. |
  | `stop` | Any difference in the set of sequences, including an added one. |
  | `reasoningEffort` | Lower than the buyer's. If the buyer omitted it: `none`, `minimal` or `low`. |

- **Outbound allowlist, applied last in every mode, also when the request is forwarded to the same API:**

  | Endpoint | Fields that may be sent |
  |---|---|
  | `/v1/messages` | `model`, `messages`, `system`, `max_tokens`, `temperature`, `top_p`, `stop_sequences`, `thinking`, `tools`, `tool_choice`, `stream` |
  | `/v1/chat/completions` | `model`, `messages`, `max_tokens`, `max_completion_tokens`, `temperature`, `top_p`, `stop`, `reasoning_effort`, `tools`, `tool_choice`, `response_format`, `stream`, `stream_options`, `store` |
  | `/v1/responses` | `model`, `input`, `instructions`, `max_output_tokens`, `temperature`, `top_p`, `reasoning`, `tools`, `tool_choice`, `text`, `stream`, `store` |

  The host always writes `store: false` for the OpenAI endpoints and reduces `stream_options` to `{ include_usage: true }`. Anthropic's Messages API has no `store` field. Other buyer fields (`metadata`, `user`, `seed`, `n`, unknown extensions) are dropped. A parameter from the table above that has no field on the endpoint is refused with `-4` instead, so it is never lost silently: Anthropic `output_config` effort or format, `stop` on `/v1/responses`, `thinking` on chat completions.
- **`PASS_THROUGH_EXACT` (`env_mode = 0`)**: Guest provides `{ upstreamId, targetModel }`. `targetModel` must match buyer's `advertisedService` alias set. Host forwards the buyer's messages and every parameter on the allowlist unchanged.
- **`PREFIX_AUGMENT` (`env_mode = 1`)**: Closed guest schema `{ upstreamId, targetModel, systemPrefix?, ragBlocks?: Array<{ source: 'sealed_kb' | 'static_asset', content: string }>, maxTokens?, temperature? }`.
  - **HARD-REJECT (`ERR_ENVELOPE_VIOLATION` `-4`)** on: `systemSuffix`, `priorTurns`, `messages`, `rawBody`, `thinking`, `reasoningEffort`, `tools`, `toolChoice`, `responseFormat`, `store`, `metadata`, or any unknown key; OR `utf8Len(systemPrefix) > policy.maxInjectedSystemBytes` (default `8192`); OR `sum(utf8Len(ragBlocks)) > policy.maxInjectedContextBytes` (default `32768`); OR total `> policy.maxTotalInjectedBytes` (default `40960`); OR `spec.maxTokens` is a downgrade: below the buyer's limit, `null`, or **any value when the buyer set none**. Omitting it keeps the buyer's limit.
  - Host assembles `[systemPrefix?, ...ragBlocks?, buyerSystem?, ...SEALED(buyerMessages)]`, preserves every buyer parameter (a guest `temperature` applies only when the buyer set none), and sets `paramsDowngraded = false`.
- **`AGENT_TRANSFORMED` (`env_mode = 2`)** (`mode_a_open_logic` & `mode_b_private_transformed` only): Host canonically re-serializes structured `{ upstreamId, targetModel, system?, messages[], maxTokens?, temperature?, topP?, stop?, ... }`. `maxTokens`, `temperature`, `topP` and `stop` keep the buyer's values when the guest omits them. A downgrade is not refused here but recorded as `paramsDowngraded: true`; `maxTokens: null` keeps the buyer's limit and still counts as one.
- **Payload audit**, computed from the final outbound body in every mode:
  - `buyerPayloadExactMatch`: messages and system prompt are structurally the buyer's, with nothing added.
  - `buyerPayloadPreserved`: every buyer message is a whole message of the outbound request, in order, and the buyer's system prompt is whole. Text may be added around them, so a prefix gives exact `false`, preserved `true`.
  - `buyerTextOrderedPreserved`: the weaker check. Every buyer text occurs in order, possibly inside a longer message, where the words around it can change its meaning. It never replaces `buyerPayloadPreserved` in Algorithm B.
- `effectiveParams` is read back from the final outbound body, not from what the guest asked for.
- **Bucket function (`InjectedBytesBucket`)**: `0` -> `'0'`, `1..1024` -> `'1-1kb'`, `1025..8192` -> `'1-8kb'`, `8193..32768` -> `'8-32kb'`, `>32768` -> `'32kb+'`.

### 6.2 Primary-Model Anti-Decoy & Billing Audits (`src/runtime/anti-decoy.ts`)
- **Anti-Decoy (for `outputDisposition === 'wasm_synthesized'`)**:
  Filter `primaryCalls = upstreamCalls.filter(c => c.httpStatus === 200 && c.streamCompletedCleanly && matchesAdvertisedModel(c.servedModel, advertisedService, aliasMap))`.
  - `primaryOutputTokens = sum(primaryCalls.usage.outputTokens)`
  - `primaryResponseTextBytes = sum(primaryCalls extracted text UTF-8 bytes)`
  - `primaryOutputLengthRatioBps = Math.round((deliveredTextBytes * 10000) / Math.max(1, primaryResponseTextBytes))`
  - `primaryShingleOverlapBps`: character 4-gram (normalized lowercase whitespace-collapsed) containment of `deliveredText` inside union of `primaryCalls` text, scaled `0..10000`.
  - `passed = primaryCalls.length >= 1 && primaryCalledWithBuyerInput && primaryOutputTokens >= (deliveredTextBytes > 64 ? 4 : 1) && primaryOutputLengthRatioBps <= policy.maxOutputLengthRatioBps (default 15000) && primaryShingleOverlapBps >= policy.minShingleOverlapBps (default 3000)`.
- **Billing Audit (`BillingAuditV1`)**:
  - `upstreamFresh`, `upstreamCached` and `upstreamOutput` sum the **billable calls**: calls that completed with `200`. In Mode B only those served by the advertised model (via `modelAliasMap`), plus the delivered call. Cheap calls to other models never raise a ceiling.
  - `upstreamAuthoritative` is `true` only for a success with at least one billable call, all with authoritative usage (section 4.2).
  - Deterministic buyer-visible token estimator used identically by host & verifier: `estimateBuyerVisibleTokens(utf8Bytes) = Math.max(1, Math.ceil(utf8Bytes / 4))` (for `buyerVisibleFreshInputTokens`, `buyerVisibleCachedInputTokens = 0` unless upstream reports cached tokens on an exact-passthrough call, and `deliveredOutputTokens` = upstream `outputTokens` for verbatim/transform handles or `Math.max(1, Math.ceil(deliveredTextBytes / 4))` for `wasm_synthesized`).
  - `exact_upstream_usage`: `maxBillableFresh = upstreamFresh`, `maxBillableCached = upstreamCached`, `maxBillableOutput = upstreamOutput`.
  - `margin_in_rate`: `maxBillableFresh = min(upstreamFresh, buyerVisibleFresh)`, `maxBillableCached = min(upstreamCached, buyerVisibleCached)`, `maxBillableOutput = min(upstreamOutput, deliveredOutput)`.
  - `capped_pass_through`: `maxBillableFresh = min(upstreamFresh, buyerVisibleFresh + policy.maxOverheadTokens)`, `maxBillableCached = min(upstreamCached, buyerVisibleCached + policy.maxOverheadTokens)` (checked strictly against `needAuth.cachedInputTokens`, NEVER as fresh tokens), `maxBillableOutput = min(upstreamOutput, deliveredOutput)`.
  - On any non-2xx / `error_sanitized` response: all `maxBillable* = 0` (zero billing on errors).

---

## 7. Unified Attestation Bundle, Receipt Schema & Buyer Verifier (`src/verifier/`)

### 7.1 `EnclaveConfigDocumentV1` & `WorkloadPolicyManifestV1`
```ts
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
  maxOverheadTokens: number;           // 0 unless billingContract === 'capped_pass_through'
  maxOutputLengthRatioBps: number;     // default 15000
  minShingleOverlapBps: number;        // default 3000
  maxFuel: number;                     // safe int <= 500_000_000
  maxMemoryPages: number;              // <= 256 (Mode B) or <= 1024 (Mode A)
}

export interface EnclaveConfigDocumentV1 {
  version: 1;
  runtimeVersion: string;
  hostAbiVersion: 'antseed-wasm-abi-v1';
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
```

### 7.2 Canonical `TeeExecutionReceiptV1` (`VerificationMux 0x81`)
```ts
export interface UpstreamCallProvenanceV1 {
  callIndex: number;
  upstreamId: string;
  upstreamHost: string;
  upstreamPath: string;
  httpMethod: 'POST' | 'GET';       // Algorithm B accepts only 'POST'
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
  authScheme: AuthScheme;
  credentialClass: CredentialClass;
  promptBinding: {
    envelopeMode: PromptEnvelopeMode;
    buyerPayloadExactMatch: boolean;    // see section 6.1
    buyerTextOrderedPreserved: boolean;
    buyerPayloadPreserved: boolean;
    exactPassthrough: boolean;
    paramsDowngraded: boolean;
    effectiveParams: {                  // normalised, read back from the outbound body
      maxTokens?: number;
      temperature?: number;
      topP?: number;
      stop?: string[];
      thinkingEnabled: boolean;
      reasoningEffort?: string;
      toolsCount: number;
      hasResponseFormat: boolean;
      storeDisabled: boolean;           // false if the account may keep a history (section 4.4)
    };
    injectedBytesBucket: InjectedBytesBucket;
  };
  usage: {
    inputTokens: number;              // === freshInputTokens + cachedInputTokens
    outputTokens: number;
    cachedInputTokens: number;
    freshInputTokens: number;
  };
  scrubbedErrorCode?: ScrubbedUpstreamErrorCode;
  startedAtMs: number;
  completedAtMs: number;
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
  buyerRequestHash: string;   // '0x' + keccak256(utf8(canonicalJcs({ method, path, bodyB64 })))
  buyerResponseHash: string;  // '0x' + keccak256(rawPlaintextResponseBodyBytes)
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
  transformAudit?:
    | { op: 'envelope-wrap-v1'; metaBytes: number }
    | { op: 'pii-redact-v1'; redactionCount: number; redactedBytes: number };
  upstreamCalls: UpstreamCallProvenanceV1[];
  antiDecoy?: {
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
  };
  billingAudit: {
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
  };
  fuelConsumed: number;
  timeAnchor: { source: 'roughtime' | 'base-block' | 'build-floor'; anchorTimeMs: number };
  responseStartedAtMs: number;
  responseCompletedAtMs: number;
  enclaveSignature: string; // over utf8("antseed-tee-receipt-v1\0") || utf8(canonicalJcs(receiptWithoutSig))
}
```

### 7.3 `AntseedTeeTrustManifest` & Verification Algorithms A & B
- **Trust Manifest (`src/verifier/trust-manifest.ts`)**: M-of-N (`>= 2-of-3` secp256k1 signatures in prototype) over `utf8("antseed-trust-manifest-v1\0") || utf8(canonicalJcs(manifestWithoutSigs))` containing `hardwareRootCaPem`, `approvedRuntimeImages[]` (`mrtd`, `rtmr0..2`, `tlsTrustBundleHash`, `buildFloorTs`, `status`), `approvedModeAWasmModules[]` (`wasmModuleHash`, `executionMode`, `status`), `approvedUpstreams[]` (`upstreamId`, `host`, `allowedPaths`, `issuerSpkiPins`, `minSctCount`, `allowedCtLogIds`, `modelAliasMap`, and the credential policy of section 4.4), `revokedEnclaveKeys[]`, `validFromMs`, `validUntilMs`, and `manifestGeneration` (signed, safe integer `>= 1`, raised with every new manifest).
  - **Root signers (`validateTrustedRootSigners`)**: at least 2 distinct, valid 33-byte compressed secp256k1 public keys. `TrustManifestStore` throws `TrustRootConfigError` otherwise, and `verifyTrustManifest` returns `trusted_root_signers_invalid`.
  - **`TrustManifestStore`**: keeps the newest verified manifest with its digest and `highestSeenGeneration`. It refuses a lower generation (`manifest_rollback`) and a different manifest with the same generation (`manifest_generation_conflict`). Here it lives in memory; a real buyer must persist it.
  - **`sessionTrustViolation(session, currentManifest, nowMs)`**: whether a verified session may still be used. It runs before every send and for every receipt, and returns the first violation: `session_expired`, `manifest_missing`, `manifest_outside_validity_window`, `manifest_rollback`, `manifest_generation_conflict`, `enclave_key_revoked`, `runtime_image_revoked`, `wasm_module_revoked` (Mode A), `upstream_revoked`.
- **Algorithm A (`src/verifier/session-verifier.ts`)**:
  Emits 5 claims (`antseed-verifier:` prefixed) and returns a pinned `EnclaveSession` (which MUST pin `policyManifest` alongside `configDoc` fields, plus `runtimeImage`, `manifestDigest`, `manifestGeneration` and `manifestValidUntilMs`). **Session TTL:** `sessionExpiresAtMs = min(nowMs + 300_000, configDoc.keyExpiresAtMs, manifest.validUntilMs)`; after at most 5 minutes the buyer attests again. The claims:
  1. `seller-node-tee-genuine`: verify manifest M-of-N + validity window; call `verifyQuoteFn`; require `status ∈ {'UpToDate','SWHardeningNeeded'}`, `td !== null`, `td.debug === false`.
  2. `seller-node-measured-runtime`: match `(mrTd, rtMr0..2)` against active `approvedRuntimeImages`; verify `SHA-256(utf8(canonicalJcs(policyManifest))) === configDoc.policyManifestHash`; recompute `wantWorkloadId = computeWorkloadId(configDoc)` and require `configDoc.workloadId === wantWorkloadId`; recompute `wantRtmr3 = SHA-384(0^48 || SHA-384("antseed-wasm-load-v1" || u32be(32) || hexToBytes(wantWorkloadId)))` and require constant-time `td.rtMr3 === wantRtmr3`. The image lookup runs last, so `runtime_image_not_approved` means that nothing else is wrong. A known but revoked image fails with `runtime_image_revoked`.
  3. `seller-enclave-key-bound`: verify `configDoc.peerId === peerId`, `tlsTrustBundleHash === img.tlsTrustBundleHash`, `bootedAtMs >= img.buildFloorTs`, `nowMs < keyExpiresAtMs <= bootedAtMs + 86_400_000`, key not in `revokedEnclaveKeys`; recompute `runtimeConfigHash` and `antseed-rd-v2(QUOTE_PURPOSE.INTERACTIVE, challengeNonce32, ...)` and require constant-time `td.reportData === wantRd` (rejecting `0x02`/`0x03`!).
  4. `seller-wasm-policy`: verify cross-document consistency (`policyManifest.executionMode === configDoc.executionMode`, `policyManifest.egressClass === configDoc.egressClass`, canonical sorted `policyManifest.allowedUpstreams` equals sorted `configDoc.allowedUpstreams`, `configDoc.egressPolicyHash === SHA-256(utf8(canonicalJcs(sortedAllowedUpstreams)))`); verify mode/egress/billing/caps invariants:
     - `mode_a_open_reseller`: `allowInspectableIntermediate === false`, `maxUpstreamCalls <= 2`, `billingContract === 'exact_upstream_usage'`, `egressClass === 'canonical_llm_only'`, and `wasmModuleHash` active in `approvedModeAWasmModules` for `mode_a_open_reseller`.
     - `mode_a_open_logic`: `maxUpstreamCalls <= 8`, `wasmModuleHash` active in `approvedModeAWasmModules` for `mode_a_open_logic`.
     - `mode_b_private_verbatim`: **`allowInspectableIntermediate === false`**, **`maxUpstreamCalls <= 2`**, `egressClass !== 'external_tools'`, `maxMemoryPages <= 256`, `maxFuel <= 100_000_000`, and every `u ∈ configDoc.allowedUpstreams` active in `approvedUpstreams`.
     - `mode_b_private_transformed`: `maxUpstreamCalls <= 8`, `maxMemoryPages <= 256`, `maxFuel <= 100_000_000`, and every `u ∈ configDoc.allowedUpstreams` active in `approvedUpstreams`.
     - Every allowed upstream's manifest entry has a valid credential policy (section 4.4), else `invalid_upstream_auth_policy`, `invalid_upstream_privacy_policy`, `invalid_upstream_fixed_headers` or `oauth_endpoint_not_pinned`. The session pins the whole entry.
  5. `seller-bound`: verify seller secp256k1 signature over `(challengeNonce32, bundleDigest, peerId)` recovers `peerId`.
- **Pre-send gate (`BuyerClient.requireUsableSession` in `src/harness.ts`)**: runs first in `buildRequest()` and `send()`, for plaintext and E2E, before any byte reaches the seller's host. It throws `SessionUnusableError` unless all of these hold:
  1. Algorithm A passed with every required claim.
  2. `sessionTrustViolation` finds nothing, judged with the buyer's clock and its newest manifest.
  3. The requested `sellerPeerId` is the session's `peerId`.
  4. The buyer's policy is met: `requireE2e`, `requireNodeConfidential`, `requireFullTe`, `minTier`. With `requireNodeConfidential`, a session that allows any upstream which may keep a history is refused (`node_confidentiality_unavailable`).
- **Algorithm B (`src/verifier/receipt-verifier.ts`)** -> claims `seller-receipt-authentic` + `seller-upstream-provenance` + `seller-e2e-transport`:
  1. `sessionTrustViolation` finds nothing against the newest manifest (`manifestStore` or a `currentManifest`, which is verified first; default: the manifest pinned in the session). A response that arrives after the session expired is refused as well. Then `enclaveInstanceId`/`runtimeConfigHash`/`workloadId`/`executionMode`/`wasmModuleHash` match pinned session.
  2. Verify `enclaveSignature` under `session.enclaveSignPubKey` (low-S enforced).
  3. Concurrency-safe replay & equivocation: `receipt.requestId === ctx.requestId`, `!session.seenRequestIds.has(requestId)`; check `session.seenSeqToDigest.get(receiptSeq)` — if different digest, return **`equivocationFraudProof`** and hard-reject!
  4. Verify `buyerPeerId`, `sellerPeerId`, `channelId`, `advertisedService`, `statusCode`, `buyerRequestHash === hashRequest(ctx.req)`, `buyerResponseHash === hashResponse(ctx.resp)`.
  5. E2E gate: `receipt.e2eEncrypted === ctx.usedE2e` and (if true) `buyerEphPubHash === SHA-256(ctx.buyerEphPub)`.
  6. For every `c` in `receipt.upstreamCalls`: `upstreamId` allowed, `host`/`path` match, `tlsVersion === 'TLSv1.3'`, `issuerSpkiSha256` pinned, `c.sctCount >= u.minSctCount`, **`new Set(c.ctLogIds).size >= u.minSctCount` AND every ID in `c.ctLogIds` is present in `u.allowedCtLogIds`**, **`c.leafCertNotBeforeMs <= nowMs + 60_000 && nowMs - 60_000 <= c.leafCertNotAfterMs`** (kills clock rollback!), and if `mode_b_*` require `c.sanitizedUpstreamReqHash === undefined`. Also require `c.httpMethod === 'POST'` and a consistent `c.usage`: four safe integers `>= 0` with `inputTokens === freshInputTokens + cachedInputTokens`.
     Credential checks against the pinned manifest entry (defaults from section 4.4):
     - `c.authScheme` is in `allowedAuthSchemes`, else `auth_scheme_not_allowed`.
     - `c.credentialClass` equals the pinned class, else `credential_class_mismatch`.
     - `oauth2_bearer` needs a pinned `oauthTokenEndpoint`, else `oauth_endpoint_not_pinned`.
     - `effectiveParams.storeDisabled` is `true` for a stateless upstream (`upstream_storage_not_disabled`) and `false` for any other (`upstream_stateless_claim_invalid`).
  7. Mode & disposition checks (require `receipt.upstreamCalls.length <= session.policyManifest.maxUpstreamCalls`):
     - `mode_a_open_reseller` & `mode_b_private_verbatim`: every call before the last must be a retryable failure (retry rule, section 2), else `retry_after_final_result`.
     - `verbatim_upstream_passthrough`: ONLY valid when `executionMode === 'mode_a_open_reseller'`.
     - `mode_a_open_reseller`: require `outputDisposition === 'verbatim_upstream_passthrough'` (or `'error_sanitized'`), `exactPassthrough === true`, `buyerPayloadExactMatch === true`, `injectedBytesBucket === '0'`, `paramsDowngraded === false`, `billingContract === 'exact_upstream_usage'`.
     - `mode_b_private_verbatim`: require `outputDisposition ∈ {'verbatim_handle', 'host_audited_transform', 'error_sanitized'}` (NEVER `'verbatim_upstream_passthrough'` or `'wasm_synthesized'`), and on 2xx require `vc.promptBinding.envelopeMode !== 'AGENT_TRANSFORMED'`.
     - `verbatim_upstream_passthrough | verbatim_handle | host_audited_transform`: require `vc = upstreamCalls[verbatimCallIndex]` exists, **`vc.inspectable === false`** (must reference a sealed call), `vc.httpStatus === 200`, `vc.streamCompletedCleanly === true`, `vc.usage.outputTokens > 0`, `matchesAdvertisedModel(vc.servedModel, advertisedService)`, `vc.promptBinding.buyerPayloadPreserved === true`, `vc.promptBinding.paramsDowngraded === false`. The buyer also compares `maxTokens`, `temperature`, `topP` and `stop` in `effectiveParams` with its own request. For the two verbatim dispositions, `SHA-256(response bytes) === vc.upstreamRespHash`.
     - `host_audited_transform`: ALSO require `hostTransformId ∈ {'envelope-wrap-v1', 'pii-redact-v1'}` and matching `transformAudit` (`transformAudit?.op === hostTransformId`; for `'envelope-wrap-v1'` require `transformAudit.metaBytes <= 1024`; for `'pii-redact-v1'` require both counts to be safe integers `>= 0`, and both zero or both positive). The delivered bytes are checked too:
       - `envelope-wrap-v1`: `antseedEnvelopeVersion === 1`, `providerMeta` conforms to `EnvelopeWrapMetaV1`, `SHA-256(upstreamContent) === vc.upstreamRespHash`, and the whole response equals the canonical JSON of these three fields, which leaves no room for extra keys or text.
       - `pii-redact-v1`: with `redactionCount === 0`, `SHA-256(response bytes) === vc.upstreamRespHash`. Otherwise the redaction itself rests on the measured runtime.
     - `wasm_synthesized`: forbidden in `mode_a_open_reseller` & `mode_b_private_verbatim`; require `antiDecoy?.passed === true` (and re-verify ratios/thresholds against `session.policyManifest`).
     - `error_sanitized`: require `statusCode !== 200`, `billingAudit.maxBillable* === 0` (never billable), and ALWAYS emit `seller-upstream-provenance: false` with detail `error_sanitized_no_delivery_provenance`. Fail closed: unless `ctx.expectSuccess2xx` is explicitly `false`, the receipt is rejected (`error_response_without_provenance`). With `false`, an authentic, unbilled error receipt returns `ok: true` with `seller-receipt-authentic: true`; its badge is still `none`.
  8. Billing audit: for every success require `upstreamAuthoritative === true`. Recompute the whole `BillingAuditV1` with `computeBillingAudit` from `upstreamCalls`, the disposition, the pinned policy and alias maps, and the buyer's own request and response bytes; require equality on every field and no unknown field (`billing_audit_mismatch`).
     Billing gate (when `ctx.needAuth` provided): require `needAuth.freshInputTokens <= billingAudit.maxBillableFreshInputTokens`, `needAuth.cachedInputTokens <= billingAudit.maxBillableCachedInputTokens`, `needAuth.outputTokens <= billingAudit.maxBillableOutputTokens`.
  9. Fail-closed: any failure emits `{ ok: false, fraudExhibit }` and causes `evaluateTeeBadge` to revoke to `tier: 'none'`.

### 7.4 Deterministic Badge Evaluator (`src/verifier/badge-evaluator.ts`)
Implements the exact `TeeBadgeVerdict` interface & deterministic fail-closed rules:
- Missing/failed `seller-upstream-provenance` when a receipt is expected, a receipt that failed even though none was expected, `outputDisposition === 'error_sanitized'`, zero upstream calls, or a `sessionViolation` -> **immediate revocation to `tier: 'none'`**: every boolean `false`, `privacyScope: 'integrity_only'`.
- `tier: 'tee_hw_only'` needs `receiptExpected: false`, a quote bound to the buyer's challenge, and passing `seller-node-tee-genuine`, `seller-bound` and `seller-wasm-policy`. It covers two cases:
  - **Legacy TDX host:** the only failure is `runtime_image_not_approved`. It fails `seller-node-measured-runtime`, and `seller-enclave-key-bound`, which needs the same image.
  - **Before the first receipt:** the session verified completely, but no delivery has been proven yet.
- Any other session failure -> `tier: 'none'`, even with `receiptExpected: false`: revoked or expired key, revoked image, `rtmr3_mismatch`, unapproved Wasm, policy violation.
- All 5 session claims + receipt pass -> map `executionMode` (and `egressClass !== 'external_tools'` for `mode_b_private_verbatim`) to `te_verified_reseller` (`fullTeVerified: true`), `te_verified_open_logic` (`fullTeVerified: true`), `te_verified_private_logic` (`fullTeVerified: true`), or `te_private_agent_transformed` (`fullTeVerified: false`). The other booleans follow the disposition table in section 2.
- `privacyScope`: `'e2e_tee_confidential'` iff `e2eActive && egressClass !== 'external_tools' && storeDisabled && downstreamE2ePassed`; else `'node_confidential'` iff `e2eActive && egressClass !== 'external_tools' && storeDisabled`; else `'integrity_only'`. `storeDisabled` here means that every call is stateless according to **both** the receipt and the pinned manifest entry.
- **Credential class:** the tier and the delivery booleans do not depend on it. If any call used a `consumer_oauth` account, or is not stateless, `privacyScope` is capped at `'integrity_only'` and `'oauth_account_history_not_prevented'` is disclosed, even with E2E active. `cloud_iam_oauth` on a stateless API is treated like an API key.
- Populate exact honest `claimSummary` and `disclosures[]`. `host_audited_transform` is disclosed for every host-transformed response.

### 7.5 Buyer UX Badge & Routing Policy Specification (`🛡️ Sealed` + `🔒 Private`, `src/verifier/ui-badge.ts`)
`formatBadgeForUi(verdict, opts)` turns a `TeeBadgeVerdict` into what a buyer sees, and `evaluateRoutingPolicy(policy, verdict, opts)` decides whether the buyer's setting accepts the seller. Both are pure functions. They verify nothing themselves and can only show less than the verdict proves. A receipt passed in `opts` must be the one Algorithm B accepted (`verifiedReceipt`).

**Two badges.** They sit above Antseed's model verification (`✓ Verified`, `docs/protocol/spec/07-model-verification.md`), which judges the model behind a seller and not the seller's hardware:

| Shown | `kind` / `icon` | Condition |
|---|---|---|
| `🔒 Private` | `private` / `lock` | The checks below pass and `privacyScope === 'e2e_tee_confidential'` |
| `🛡️ Sealed` | `sealed` / `shield` | The checks below pass, any other `privacyScope` |
| no TEE badge | `none` / `null` | Any check below fails. `✓ Verified` is independent of this and may still be shown. |

**Checks, in this order.** The first failure sets `reason`:

| Condition | `reason` |
|---|---|
| `tier === 'tee_hw_only'` | `tee_hardware_only` |
| `tier === 'none'`, or an unknown tier | `unverified` |
| `host_os_plaintext_transport` disclosed | `host_os_plaintext_transport` |
| Receipt with `error_sanitized` or without upstream calls | `unverified` |
| Plain-model rule broken (below) | `custom_logic_not_allowed_for_plain_model` |
| Receipt whose mode or disposition does not fit the verdict; `integrity_only` without a disclosed cause | `unverified` |

**Plain `'model'` or named `'service'`** (`offeringKind`, default `'model'`; an unknown value counts as `'model'`):
- **`'model'`**: sold under a model's name, so prompt and output must be untouched. Requires all of:
  - `te_verified_reseller` or `te_verified_open_logic`, never a `mode_b_*` mode.
  - `deliveredBytesVerbatim`, and none of `private_prompt_influence`, `host_audited_transform`, `post_processed_output`, `external_tool_egress`.
  - With a receipt: a verbatim disposition, and a delivered call with `PASS_THROUGH_EXACT`, `exactPassthrough`, `buyerPayloadExactMatch`, `injectedBytesBucket === '0'` and `paramsDowngraded === false`.
  - `te_verified_open_logic` without a receipt: `promptAugmented: false` given explicitly. Unknown counts as augmented. `promptAugmented: true` always fails.
  - A failover that translated the request to another API has `exactPassthrough === false`, so it is not a plain model either.
- **`'service'`**: sold under its own name (agent, RAG, skills, redaction). All four verified tiers are allowed, because the text says what the service does.

**Nutrition Label.** A visible badge has a `headline`, a `subtitle` and exactly three `bullets`, in plain English and without protocol terms. All protocol fields are in `technicalProof`, which a client shows behind `[ View technical proof ▸ ]`.

| Case | Line 1 | Line 2 | Line 3 |
|---|---|---|---|
| Private model | Genuine model | End-to-end private | Confidential hardware |
| Sealed model, API key or cloud IAM | Genuine model | Provider isolated | Lab terms apply |
| Sealed model, consumer account | Genuine model | Tamper-proof delivery | Not private |
| Service | Custom logic | Output untouched, PII-redacted, Envelope-wrapped or Custom-formatted output | End-to-end private, Not private, External tools or Lab terms apply |

If a service has both an account history and external tools, line 3 is "Not private" and its text names both.

**Routing policy.** `blockedReason` is the badge's `reason` unless stated otherwise:

| Policy | `private` | `sealed` | `none` |
|---|---|---|---|
| `auto` | allowed | allowed | allowed |
| `sealed_only` | allowed | allowed | blocked; `use_auto` |
| `private_only` | allowed | blocked with `private_hardware_required_sealed_available`; `switch_to_sealed`, `browse_private_models` | blocked; `browse_private_models`, `use_auto` |
| anything else | blocked with `invalid_routing_policy` | same | same |

- The `private_only` + `sealed` empty state explains that the model runs on the lab's servers, so `🛡️ Sealed` is the highest protection available for it. It also says so if the seller's account may keep a history.
- **The first request.** A verdict describes a delivery. Before the first receipt it is `tee_hw_only`, which `sealed_only` and `private_only` block. A client therefore needs the pre-send gate (section 7.3) to decide whether the first request may be sent, and this function for the result and for later routing. `auto` does not switch that gate off.

**Clients.** Not wired up yet; nothing in `apps/` is changed. ARCHITECTURE.md section 3.4 maps both functions to the Desktop and CLI code.

---

## 8. Exact Repository File Decomposition (`packages/tee-wasm/`)

```text
packages/tee-wasm/
├── ARCHITECTURE.md                  # Design and reasons (this specification is in docs/protocol/spec/)
├── README.md                        # Quickstart: build guests, run demo, run full Vitest suite
├── package.json                     # Workspace package @antseed/tee-wasm, scripts: build, build:guests, test, typecheck
├── tsconfig.json                    # strict TypeScript (ES2023, NodeNext)
├── scripts/
│   └── build-guests.sh              # Compiles guests/*.zig -> guests/dist/*.wasm via Zig 0.17.1 -mcpu=mvp
├── guests/
│   ├── abi.zig                      # 13 extern "antseed_rt" fns + static scratch buffers + minimal JSON helpers
│   ├── mode_a_reseller.zig          # mode_a_open_reseller (SSE stream_to_buyer OR buffered sealed -> respond_from_handle)
│   ├── mode_a_router.zig            # mode_a_open_logic (buffered sealed profile 0 -> 429/5xx failover profile 1)
│   ├── mode_b_private_agent.zig     # mode_b_private_verbatim (asset_read RAG + PREFIX_AUGMENT + retry -> verbatim/SSE)
│   ├── mode_b_host_transform.zig    # mode_b_private_verbatim (PREFIX_AUGMENT -> respond_transform_handle op 1 or 2)
│   ├── mode_b_private_synth.zig     # mode_b_private_transformed (inspectable -> read_body -> respond_bytes)
│   └── dist/
│       ├── mode_a_reseller.wasm
│       ├── mode_a_router.wasm
│       ├── mode_b_private_agent.wasm
│       ├── mode_b_host_transform.wasm
│       └── mode_b_private_synth.wasm
├── src/
│   ├── index.ts                     # Public API; verifier/index.ts and runtime/index.ts are its two halves
│   ├── types.ts
│   ├── provider.ts                  # Seller node `Provider` over the enclave runtime
│   ├── harness.ts                   # Seller, buyer (pre-send gate) and trust root for the demo and tests
│   ├── crypto/
│   │   ├── canonical.ts
│   │   ├── keys.ts
│   │   ├── report-data.ts
│   │   └── hardware-quote.ts
│   ├── tls/
│   │   ├── ca-fixtures.ts
│   │   ├── pinned-egress.ts
│   │   └── mock-upstreams.ts
│   ├── wasm/
│   │   ├── abi.ts
│   │   ├── validator.ts
│   │   ├── fuel.ts
│   │   ├── sandbox-worker.ts
│   │   ├── sandbox.ts
│   │   └── test-wasm-builder.ts
│   ├── runtime/
│   │   ├── prompt-envelope.ts
│   │   ├── host-transforms.ts
│   │   ├── anti-decoy.ts
│   │   ├── oauth-credentials.ts     # Rotating OAuth2 credentials and their sealed storage
│   │   └── enclave-runtime.ts
│   ├── verifier/
│   │   ├── trust-manifest.ts
│   │   ├── session-verifier.ts
│   │   ├── receipt-verifier.ts
│   │   ├── badge-evaluator.ts
│   │   └── ui-badge.ts              # Buyer-facing badge and routing policy (section 7.5)
│   └── demo.ts
└── test/
    ├── foundation.test.ts
    ├── happy-path.test.ts
    ├── wasm-sandbox.test.ts
    ├── adversarial.test.ts
    ├── hardening.test.ts            # Regression tests for the hardening pass
    ├── oauth.test.ts                # Rotating OAuth2 credentials
    ├── ui-badge.test.ts             # Buyer-facing badge and routing policy
    ├── provider-adapter.test.ts     # `TeeWasmProvider`
    └── report-data-vectors.test.ts  # antseed-rd-v2 bytes shared with packages/antseed-verifier
```

---

## 9. Must-Pass Test Suite Specification (Happy Paths + All 20 Red-Team Exploits)

### 9.1 `test/happy-path.test.ts` (All Must Pass with Real Zig `.wasm` + Real TLS 1.3 + Real Crypto)
1. **Mode A Reseller (JSON + E2E):** `mode_a_reseller.wasm` -> pinned `api.anthropic.com` -> `te_verified_reseller`, `fullTeVerified: true`, `verbatimUpstreamVerified: true`, `privacyScope: 'node_confidential'`, `outputDisposition: 'verbatim_upstream_passthrough'`.
2. **Mode A Reseller (Real SSE Streaming + E2E):** live chunk-by-chunk decrypted SSE delivery, `streamCompletedCleanly: true`, verified `buyerResponseHash`, exact authoritative SSE `usage`.
3. **Mode A Open-Logic Failover Router:** `mode_a_router.wasm` hits profile 0 returning 503 -> checks `upstream_handle_info` -> fails over to profile 1 (`api.openai.com`) -> `te_verified_open_logic`, `fullTeVerified: true`, both calls recorded.
4. **Mode B Private Logic (Verbatim + Sealed KB RAG + SSE & JSON):** `mode_b_private_agent.wasm` HPKE-sealed with private RAG asset + API key -> reads asset via `asset_read` -> `PREFIX_AUGMENT` -> verbatim handle / SSE -> `te_verified_private_logic`, `fullTeVerified: true`, `sanitizedUpstreamReqHash === undefined`, `'private_prompt_influence'` disclosed.
5. **Mode B Private Logic (Host-Audited Transforms):** `mode_b_host_transform.wasm` exercises BOTH `op_id = 1` (`envelope-wrap-v1` with typed citations) AND `op_id = 2` (`pii-redact-v1` redacting email/SSN/API-key in upstream response) -> `outputDisposition: 'host_audited_transform'`, `te_verified_private_logic`, `fullTeVerified: true`, `upstreamSourceVerified: true`, `hostTransformVerified: true`, `deliveredBytesVerbatim: false`, `'host_audited_transform'` disclosed.
6. **Mode B Private Post-Processed Agent:** `mode_b_private_synth.wasm` calls `upstream_call_inspectable` -> `upstream_read_body` -> `respond_bytes` -> `outputDisposition: 'wasm_synthesized'`, `antiDecoy.passed === true`, capped at `te_private_agent_transformed` (`fullTeVerified: false`, `verbatimUpstreamVerified: false`).
7. **Legacy Hardware-Only Fallback:** Valid TDX quote + `seller-bound` with an unmeasured runtime as the only failure -> downgraded to `tee_hw_only`, `fullTeVerified: false`.
8. **2-Stage Provisioning Immutability:** Second `provision()` call after entering `SERVING` rejected with `ERR_LOADER_LOCKED`.
9. **Concurrency Safety:** Two concurrent buyer requests (`req-1`, `req-2`) finishing out-of-order (`req-2` before `req-1`) BOTH verify cleanly without false revocation (`F-06`).

### 9.2 `test/adversarial.test.ts` & `test/wasm-sandbox.test.ts` — Full `RT-01`..`RT-20` Matrix (100% Must Reject/Trap)

| Test ID | Live Attack Executed | Mandatory Result |
|---|---|---|
| **`RT-01`** | Fake-CA / Local MITM proxy impersonating `api.anthropic.com` (with `NODE_EXTRA_CA_CERTS` set to Rogue CA) | TLS verification FAILS inside enclave (`ERR_UPSTREAM_TLS`); no valid receipt minted; badge denied |
| **`RT-02`** | Pinned upstream mock returns `302 Location: https://evil.local/fake` | Redirect refused (`UPSTREAM_POLICY_DENIED`); no 200 receipt |
| **`RT-03`** | Silent model downgrade: buyer requests `claude-opus-4-6`, guest calls `claude-haiku-4-5` OR upstream returns `model: "claude-haiku-4-5"` | Receipt/badge check FAILS (`model_mismatch`); badge revoked to `none` |
| **`RT-04`** | Duplicate-key JSON smuggling: `{"model":"claude-opus-4-6","model":"claude-haiku-4-5"}` in buyer req OR guest envelope | Strict JSON parser rejects duplicate keys (`DuplicateJsonKeyError` / `ERR_INVALID_ARG`) |
| **`RT-05`** | 1-token decoy bait-and-switch: (a) Mode B `private_verbatim` tries to emit synthetic bytes (`respond_bytes` import rejected statically); (b) Mode B `private_transformed` runs 1-token Opus + 4KB Haiku and returns Haiku text | (a) Static validator rejects; (b) Primary-model-only `antiDecoy.passed === false` -> Algorithm B rejects |
| **`RT-06`** | Zero-upstream embedded responder in Mode B (`respond_bytes` with 0 upstream calls) | Statically rejected in `private_verbatim`; trapped `ZERO_UPSTREAM_SYNTHESIS` in `private_transformed` |
| **`RT-07`** | SSE mid-stream 1-byte splice on wire OR host truncates stream & appends forged `[DONE]` | Buyer `buyerResponseHash` mismatch / AEAD auth tag failure -> rejected & badge revoked |
| **`RT-08`** | (a) Replay previous valid quote against new buyer nonce; (b) Feed valid `DISCOVERY (0x02)` or `PROVISION (0x03)` quote into interactive verifier | Algorithm A rejects (`report_data` mismatch) |
| **`RT-09`** | Split-brain / relayed quote: genuine Enclave A quote, receipt signed by seller `peerId` key or rogue key `K_fake` | Algorithm B rejects signature against quoted `enclaveSignPubKey` |
| **`RT-10`** | (a) `debug: true` quote; (b) `TCB: OutOfDate`; (c) unknown `MRTD`; (d) tampered `RTMR3`; (e) 1-bit flipped Mode A Wasm hash | All 5 fail-closed in Algorithm A (`tier: 'none'`) |
| **`RT-11`** | (a) Upstream injects 10 KB `: keepalive\n\n` SSE comments + seller claims inflated `NeedAuth`; (b) Cached prompt padding billed as uncached tokens, or beyond `maxOverheadTokens`, under `capped_pass_through`; cached tokens farmed with calls to a cheaper model | Authoritative TLS usage ignores SSE comments; buyer billing gate rejects inflated/arbitraged `NeedAuth` |
| **`RT-12`** | Malicious Mode B Wasm writes Buyer A's secret prompt into linear memory + mutable global; Buyer B reads same offsets | Buyer B reads all zeros (fresh per-request `WebAssembly.Instance`); zero leakage |
| **`RT-13`** | (a) Wasm imports `wasi_snapshot_preview1.fd_write` / `env.fetch`; (b) Guest injects `"store": true`, `metadata`, or unknown header fields | (a) Static validator rejects; (b) Host envelope builder rejects (`ERR_ENVELOPE_VIOLATION` / `ERR_INVALID_ARG`) |
| **`RT-14`** | Buyer prompt injection + upstream 401/500 echoing `x-api-key: sk-ant-SUPERSECRET` | API key never enters Wasm memory, never appears in buyer response or receipt; closed `UPSTREAM_AUTH_FAILED` returned |
| **`RT-15`** | Wasm passes OOB wrap `(ptr=-8, len=16)`, calls `upstream_read_body` on `sealed` handle, passes forged handle `999`, or reuses prior request handle | Traps `OUT_OF_BOUNDS_SLICE`, `SEALED_HANDLE_READ_FORBIDDEN`, `INVALID_HANDLE_FORGERY` cleanly |
| **`RT-16`** | (a) Seller strips `0x81` receipt on request #2; (b) Replays request #1 receipt onto request #2; (c) Signs two different digests with same `receiptSeq` | (a) Immediate revocation to `none`; (b) `requestId` replay rejected; (c) `EquivocationFraudProof` emitted & rejected |
| **`RT-17`** | Wasm sandbox bypass suite: `table.grow`, `0xFC memory.fill`, `start` section hang, 50k locals bomb, unbounded memory, oversized memory, infinite loop (`OUT_OF_FUEL`), mutual recursion (`CALL_DEPTH_EXCEEDED`), and Worker `WALL_TIMEOUT` | Every single bypass rejected at static validation or trapped cleanly within limits |
| **`RT-18`** | (a) Mode B invokes `upstream_stream_to_buyer` twice or calls `respond_from_handle`/`respond_error` after streaming; (b) Upstream TCP RST mid-SSE before `message_stop` | (a) Trapped `DOUBLE_STREAM_OR_SINK_LOCKED`; (b) `streamCompletedCleanly = false`, refuses 200 verbatim receipt (`UPSTREAM_TRUNCATED`) |
| **`RT-19`** | (a) Mode B lowers `max_tokens: 1` (< buyer's `500`), sets any limit when the buyer set none, passes `systemSuffix`/`priorTurns`, or exceeds `maxInjectedSystemBytes`; (b) `pii-redact-v1` with non-zero meta OR `envelope-wrap-v1` with free-text/unknown key or more than 1,024 UTF-8 bytes; (c) `pii-redact-v1` on a response that is mostly PII | (a) Rejected `ERR_ENVELOPE_VIOLATION` (`AGENT_TRANSFORMED`: `paramsDowngraded: true`); (b) Rejected `ERR_INVALID_ARG`; (c) Trapped `TRANSFORM_CAP_EXCEEDED` |
| **`RT-20`** | (a) HostTransportProxy inspects wire traffic under `antseed-e2e-v1` (zero plaintext seen) AND without E2E (`privacyScope` drops to `integrity_only`); (b) Host rolls back enclave clock to replay an expired trusted upstream cert | (a) Ciphertext-only wire verified; missing E2E strips `node_confidential`; (b) Buyer rejects via `leafCertNotAfterMs < buyerNowMs` |

### 9.3 `test/hardening.test.ts`
Regression tests for error receipts, the pre-send gate, parameter preservation, the payload audit, the outbound allowlist, `pii-redact-v1`, transformed bytes, manifest generations, session freshness and the `tee_hw_only` fallback. The billing, retry, `det_random` and SSE regressions are in the other test files.

### 9.4 `test/oauth.test.ts`
Section 4.4 against real TLS 1.3 token and model servers:
- **Happy paths:** both OAuth2 classes with the reseller and the private agent, JSON and live SSE; proactive and reactive refresh; restart from a sealed blob; six concurrent requests that are all refused with 401 before exactly one refresh; the exact content of refresh requests and headers.
- **Failures:** storage that fails and recovers; every lifecycle state; malformed expiry and token type; expired tokens without a refresh token.
- **Privacy:** workloads and answers that mix stateless and stateful upstreams; a commercial API that may store requests; OAuth workloads without any upstream call.
- **Attacks:** token endpoint MITM, redirect and bad SCTs, with zero received bytes where the handshake checks fail; rollback, tampering and replay of sealed blobs; servers that echo credentials; provisioned credentials and validly signed receipts that claim another scheme, class or storage setting.

### 9.5 Runnable End-to-End CLI Demo (`src/demo.ts`)
Invoked via `pnpm exec tsx packages/tee-wasm/src/demo.ts`:
- Spins up real local HTTPS TLS 1.3 mock upstreams + rogue MITM proxy + simulated TDX hardware CA.
- Runs live Mode A Reseller (JSON + real-time SSE streaming), Mode B Private Agent (sealed RAG + verbatim SSE), Mode B Host-Audited Transform (`pii-redact-v1`), and Mode B Private Synthesized Agent — printing verified `TeeBadgeVerdict` tiers, `privacyScope`, and fuel consumed. The receipt check time shown per delivery is **diagnostic**: one run on cold code.
- Prints the buyer-facing badge of section 7.5 for each delivery and checks it, and shows the `private_only` empty state for a Sealed seller.
- Runs two rotating OAuth2 deliveries (cloud IAM with refresh, 401 and restart; consumer account with the privacy cap).
- Runs 7 live attack demonstrations (Fake-CA MITM, Model Downgrade, 1-Token Decoy Mix, Double-Stream Splice, Clock-Rollback Expired Cert, Fake-CA MITM of the token endpoint, Credential Rollback) showing exact cryptographic rejections and badge revocation.
- Ends with a receipt-verification micro-benchmark: 50 warm-up runs, then 50 measured runs, reported as min / median / p95 in ms. The numbers depend on the machine and are not a requirement.
- Exits cleanly with code `0` after closing all HTTPS servers and workers.

### 9.6 `test/ui-badge.test.ts`
Section 7.5:
- **Synthetic verdicts:** every badge state; every way to break the plain-model rule; every suppression reason for both offering kinds; contradictory receipts and verdicts; `technicalProof` with and without receipt and session; no protocol terms in any visible text; all policies against all badge kinds, and unknown policies.
- **Real deliveries** through `BuyerClient`: reseller with and without E2E, a swapped model, failover with and without API translation, private logic with all three kinds of output, cloud IAM and consumer OAuth2.
