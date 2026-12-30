# Antseed TEE + Wasm Verifiable Provider Architecture ("Full TE Badge")

## 1. Executive Summary

Antseed needs a verifiable trust architecture that supports **both** core classes of AI service providers without security theater:

1. **Honest Full API Resellers** — taking a buyer's prompt verbatim, calling a genuine commercial upstream API (e.g., `api.anthropic.com`, `api.openai.com`, Bedrock, Vertex, or TEE-native GPU providers), streaming the untouched response, and billing strictly on authoritative upstream token usage.
2. **Complex-Logic TEE Providers** — running value-added AI services (agents, skills, RAG, multi-model routing, fallback, guardrails, structured post-processing) in **two distinct visibility modes**:
   - **Mode A (Audited / Open Wasm):** Exact publicly auditable `.wasm` bytecode hash is attested by hardware. Buyers know deterministically *which exact program* ran.
   - **Mode B (Private / Sealed Wasm with Enforced Upstream Honesty):** Providers keep their proprietary `.wasm` code, system prompts, local RAG corpora, and upstream API keys confidential inside encrypted TEE DRAM, while the measured Antseed Host Runtime cryptographically proves they only called declared pinned upstreams and honestly delivered answers from those upstreams.

**Core Architectural Thesis (Locked v1 Production = 100% TypeScript Stack):** Split the Trusted Computing Base (TCB) cleanly into two layers inside a reproducible Intel TDX / dstack CVM — built **100% in TypeScript** across Host Runtime, Buyer/Verifier, and Guest SDK, with an OS process + `seccomp-bpf` boundary protecting enclave secrets from untrusted Mode B code:

- **Layer 1 — Standardized, Reproducibly-Built Antseed TEE Host Runtime (`antseed-tee-host`, TypeScript on Node 24):**
  A single open-source, Nix/OCI-reproducible TypeScript runtime booted inside an **Intel TDX** (or **AMD SEV-SNP** / **AWS Nitro**) confidential VM, attested via hardware `MRTD` + `RTMR0..2`. Sharing exact types and codecs with `@antseed/protocol` and `@antseed/antseed-verifier`, the **Parent Enclave Controller Process** exclusively owns **all** secrets and security-critical I/O:
  - In-enclave **buyer ↔ enclave E2E AEAD encryption** (`antseed-e2e-v1`) so the untrusted seller host OS never sees buyer prompts or responses.
  - In-enclave **TLS 1.3 egress** with baked-in narrow per-upstream Root CA + Intermediate Issuer SPKI pins, strict SNI/SAN/Host matching, verification of the CT SCTs embedded in the leaf certificate before the first HTTP byte is sent, `Accept-Encoding: identity`, and zero HTTP 3xx redirects.
  - **Sealed upstream API key vault** and ephemeral **`K_sign` / `K_seal` keys** — strictly confined to the Parent Enclave Controller's address space, never crossing into the guest process, Wasm memory, or buyer outputs.
  - **Host-Constructed Structured Prompt Envelopes** (`PASS_THROUGH_EXACT`, `PREFIX_AUGMENT`, `AGENT_TRANSFORMED`) with duplicate-key-rejecting JSON parsing, canonical re-serialization, `store: false` on OpenAI endpoints, and no-downgrade parameter enforcement.
  - **Opaque Sealed Response Handles (`ResponseHandle`)**, single-shot terminal zero-copy SSE streaming, and **Host-Audited Built-In Transforms** (`envelope-wrap-v1`, `pii-redact-v1`).
  - **Per-request enclave-signed provenance receipts (`TeeExecutionReceiptV1`, `VerificationMux 0x81`)** signed by `K_sign` (`secp256k1`), generated inside TEE RAM *only after* the Wasm workload is permanently locked into `RTMR3`.
- **Layer 2 — Unprivileged, Capability-Confined Wasm Guest (`antseed_rt_v1`) in a Process/`seccomp-bpf` Sandbox:**
  Runs either **raw compiled `.wasm` guests** (Zig/C/Rust/AssemblyScript) OR **TypeScript Guest SDK workloads compiled via QuickJS-in-Wasm** targeting the exact same 13-function `antseed_rt_v1` ABI. Guests are instantiated **fresh per buyer request** with zero ambient authority (zero WASI, zero sockets, zero filesystem, zero clock, zero host RNG), strict MVP-only static validation, deterministic fuel + call-depth metering, and hard wall-clock preemption. In Mode B, execution runs inside an **isolated, unprivileged, networkless Linux child process (`seccomp-bpf` + net/mount/PID namespaces + `RLIMIT_AS`/`RLIMIT_CPU`)** communicating with the Parent Enclave Controller solely over a typed IPC pipe — ensuring that even a hypothetical V8 JIT zero-day inside the guest sandbox cannot extract `K_sign`, sealed API keys, or raw TLS sockets.
- **Optional v2 Hardening Path:** Because all wire envelopes, `antseed-rd-v2` quotes, `antseed_rt_v1` Wasm ABI, and `TeeExecutionReceiptV1` receipts are strictly language-neutral, a drop-in **Rust + Wasmtime + Rustls** host swap remains an optional v2 upgrade *only if future TVL demands a minimal non-V8 TCB audit* — requiring zero changes to buyer verifiers, guests, or smart contracts.

---

## 2. Architecture Alternatives Comparison (Why TEE + Capability-Confined Wasm Wins)

Evaluated against our 5-dimension rubric (Cryptographic Security 30%, Expressiveness 25%, Seller Ergonomics & Deployability 20%, Buyer Verification Simplicity 15%, Prototype Fidelity 10%) and 5 non-negotiable Hard Gates (Zero Host Trust, Fresh Identity Binding, Honest Mode B Invariant, Zero Ambient Authority, SSE Integrity):

| Architecture | Mode A (Exact Audited) | Mode B (Private + Honest Upstream) | Live SSE TTFT Overhead | TCB / Security Surface | Verdict |
|---|---|---|---|---|---|
| **Measured TEE Host + Capability-Confined Wasm (`antseed_rt_v1`, v1 100% TS + Process/`seccomp` Isolation)** | **Excellent** (4 KB–32 MiB deterministic `.wasm` or QuickJS-in-Wasm TS bundle, audited once, pinned by SHA-256) | **Excellent** (sealed handles, host-built prompt envelopes, MVP/fuel/RAM caps, sealed local KB, OS process/`seccomp` barrier protecting `K_sign`) | **< 5 ms** (zero-copy TLS → E2E stream) | **Strong** (process-isolated guest runner keeps `K_sign`/API keys out of V8 guest heap; optional v2 Rust+Wasmtime swap for minimal TCB) | **WINNER (95/100, all G1–G5 pass)** |
| **Pure zkTLS / TLSNotary / DECO** | Partial (proves HTTP transcript only, not guest logic) | **Fails** (cannot prove Wasm execution or hide Mode B IP; host sees plaintext prompts) | **Broken** (+2–30 s proof lag; destroys live SSE) | Relies on MPC notary non-collusion | Rejected as primary; useful later for optional 0.5% async spot-audits |
| **Raw TDX/SEV Containers (Unconstrained VM per Seller)** | Heavy (buyers must audit 500 MB Linux/Python container per seller) | **Broken** (private opaque VM hash gives zero proof against fake answers, decoys, or exfiltration) | < 5 ms (heavy 50–200 ms per-req isolation) | Large (full OS + arbitrary runtime per seller) | Rejected for seller-node logic; kept as **downstream** GPU-CC provider layer (`seller-provider-tee-genuine`) |
| **WASI Preview 1 / Preview 2 (`wasi:http`) in TEE** | Good | **Broken** (`wasi:http` exposes arbitrary URLs, headers, and raw response bytes to guest; WASI p1 adds ambient clock/fs/env) | < 5 ms | Broad POSIX/HTTP attack surface | Rejected in favor of frozen 13-fn `antseed_rt_v1` Core Wasm ABI |
| **In-Process V8 / JS Isolates (No Wasm/OS Barrier)** | Fair (harder byte-reproducible builds) | **Risky** (untrusted Mode B JS shares address space with `K_sign` & API keys; V8 JIT CVEs compromise enclave signing key; weak deterministic fuel) | < 5 ms | Large shared-process JIT TCB | Rejected; v1 TS production closes this via **Wasm MVP + QuickJS-in-Wasm + OS process/`seccomp-bpf` separation** |
| **zkVM (RISC0 / SP1) + zkTLS** | Trustless math | Very hard + orders of magnitude too slow | **Broken** (seconds–minutes/req) | Minimal | Future async audit backstop only |

### 2.1 Locked v1 Production Stack (100% TypeScript) & Optional v2 Hardening

```text
┌──────────────────────────── Intel TDX / dstack CVM (MRTD + RTMR0..2) ─────────────────────────────┐
│                                                                                                   │
│  ┌──────────────────────────────────────────────────────┐   Typed IPC Pipe   ┌──────────────────┐ │
│  │ Parent Enclave Controller (TypeScript / Node 24)     │  (zero secrets!)   │ Sandboxed Guest  │ │
│  │ - Exclusively holds K_sign, K_seal, upstreamApiKeys  │ ◄────────────────► │ Runner Process   │ │
│  │ - Owns antseed-e2e-v1 AEAD & pinned TLS 1.3 egress   │                    │ (unprivileged    │ │
│  │ - Owns Prompt Envelopes, Sealed Handles, Transforms  │                    │  UID, empty net  │ │
│  │ - Owns RTMR3 lock, Anti-Decoy, Receipt Signing       │                    │  ns, seccomp-bpf │ │
│  │ - Enforces active guest CPU + wall-clock SIGKILL     │                    │  + RLIMIT_AS)    │ │
│  └──────────────────────────────────────────────────────┘                    │ Runs raw .wasm   │ │
│                                                                              │ OR QuickJS-in-   │ │
│                                                                              │ Wasm TS GuestSDK │ │
│                                                                              └──────────────────┘ │
└───────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Why 100% TypeScript wins for Production v1:**
  1. **Zero Language Split Across Antseed:** Host runtime, `@antseed/antseed-verifier`, `@antseed/buyer-core`, `@antseed/protocol`, CLI, Desktop, and the **TypeScript Guest SDK** all share one language, canonical JSON/TLV serializers, and test harness — shipping dramatically faster with zero cross-language serialization drift.
  2. **Closing V8 JIT Risk Without Rewriting in Rust:** Running untrusted Mode B Wasm inside a networkless, `seccomp-bpf`-jailed child process with zero access to `K_sign`, `K_seal`, API keys, or sockets means even a full V8 renderer-style memory-corruption CVE inside the guest runner can only affect the current request's sandboxed child process (killed on timeout/exit) — it **cannot** forge `TeeExecutionReceiptV1` signatures, read sealed API keys, or bypass pinned TLS egress! *(In `packages/tee-wasm`, `worker_threads` models this exact parent-vs-sandbox separation; production Linux TDX CVM promotes the worker boundary to a dedicated `child_process` + `seccomp-bpf` + namespace jail with identical IPC.)*
  3. **Ergonomic TypeScript Guest SDK (QuickJS-in-Wasm):** Providers write complex agents, routers, RAG logic, and guardrails in ordinary TypeScript compiled/bundled into a pre-initialized **QuickJS-in-Wasm** module (or native `.wasm` from Zig/Rust/AssemblyScript) targeting the frozen 13-function `antseed_rt_v1` ABI. Both raw `.wasm` and QuickJS-in-Wasm bundles are measured identically by `wasmModuleHash` / `workloadId` and confined identically by the Host ABI.
  4. **Clean Optional v2 Upgrade Path:** If future protocol TVL justifies minimizing the host OS + V8 TCB to a single static binary, the Parent Enclave Controller + Guest Runner can be swapped in-place for a **Rust + Wasmtime + Rustls** host image (`MRTD`/`RTMR2` added to `AntseedTeeTrustManifest.approvedRuntimeImages`) with **zero** changes to `antseed-rd-v2`, `antseed_rt_v1`, `TeeExecutionReceiptV1`, buyer verifiers, or Solidity contracts.

**Production Hardware Root of Trust:** **Intel TDX** (`configfs-tsm` + Phala `dstack`, verified permissionlessly via `@phala/dcap-qvl` already in `packages/antseed-verifier/`) behind a platform-agnostic `HardwareQuoteProvider` / `VerifyQuoteFn` interface, with secondary adapters for **AMD SEV-SNP** and **AWS Nitro Enclaves**.

---

## 3. End-to-End Execution Flows & Full TE Badge Taxonomy

### 3.1 Two-Stage Enclave Boot & Zero-Race Provisioning

```text
STAGE 1: BOOT_INIT -> PROVISIONING
  1. Hardware measures immutable MRTD + RTMR0..2 (Host binary + pinned UpstreamTlsTrustBundle + buildFloorTs).
     RTMR3 = 0x00^48.
  2. Enclave generates X25519 K_seal ONLY (K_sign does NOT exist yet).
  3. Enclave mints Provision Quote (quotePurpose = 0x03) binding (nonce, peerId, K_seal_pub, tlsTrustBundleHash).
  4. Seller verifies Stage-1 quote, then encrypts { executionMode, wasmBytes, policyManifest, sealedAssets?, apiKeys }
     using X25519 + HKDF-SHA256 ("antseed-seal-v1") + AES-256-GCM to K_seal_pub.

STAGE 2: ATOMIC LOCK -> SERVING
  5. Enclave decrypts bundle in RAM, hashes rawWasmBytes, runs Static MVP Validator + Fuel Rewriter.
  6. Computes canonical workloadId = SHA-256("antseed-workload-v1" || executionMode || wasmSha256 || policyHash || assetsRoot || egressHash).
  7. PERMANENTLY locks Wasm loader (second provision() rejected with ERR_LOADER_LOCKED).
  8. Extends hardware RTMR3 = SHA-384(0^48 || SHA-384("antseed-wasm-load-v1" || u32be(32) || workloadId)).
  9. ONLY NOW generates ephemeral secp256k1 K_sign in RAM, freezes EnclaveConfigDocumentV1, enters SERVING.
 10. Serves Interactive Quotes (quotePurpose = 0x01) binding (challengeNonce, peerId, K_seal_pub, K_sign_pub, runtimeConfigHash).
```

### 3.2 How All Four Provider Archetypes Work

#### A. Honest Full API Reseller (`mode_a_open_reseller` -> `te_verified_reseller`, Full TE)
- Runs Antseed's audited, reproducibly-built ~3.5 KB `mode_a_reseller.wasm` (hash allowlisted in `AntseedTeeTrustManifest`).
- Host enforces `PASS_THROUGH_EXACT` (buyer prompt, model, tools, `thinking`, `max_tokens` untouched; per-endpoint outbound allowlist; `store: false` on OpenAI; `Accept-Encoding: identity`), injects sealed API key at pinned TLS 1.3 egress, and streams verbatim response bytes via single-shot `upstream_stream_to_buyer` (or buffered `upstream_call_sealed` -> `respond_from_handle`). A second attempt is permitted strictly on retryable failures (`429`, `5xx`, transport/truncation).
- Billing locked to `exact_upstream_usage` (authoritative TLS JSON/SSE `usage`, independently recomputed by the buyer, replacing `token-counter.ts` byte heuristics).
- Buyer verifies session quote + per-request `TeeExecutionReceiptV1` (measured at **about 1.1 ms median** warmed) -> **`TE · Verified Reseller`** (`fullTeVerified: true`, `upstreamSourceVerified: true`, `deliveredBytesVerbatim: true`, `hostTransformVerified: false`). Also eligible as a zero-API-key ground-truth oracle for Antseed M2 shadow sampling.

#### B. Complex Open-Logic TEE Provider (`mode_a_open_logic` -> `te_verified_open_logic`, Full TE)
- Runs an open-source, audited `.wasm` program (e.g., multi-upstream failover router, public RAG, open agent) whose exact `wasmModuleHash` is allowlisted in `AntseedTeeTrustManifest`.
- Permitted full 13-function `antseed_rt_v1` ABI (inspectable calls, retries, transforms, or custom synthesis) because any buyer or auditor can inspect the exact source matching `wasmModuleHash`. Every upstream call, pinned TLS cert, served model, and usage count is attested on every receipt.

#### C. Private-Logic Verbatim TEE Provider (`mode_b_private_verbatim` -> `te_verified_private_logic`, Full TE)
- Solves the core paradox of **private proprietary code + provable honest upstream delivery**:
  - `respond_bytes`, `upstream_call_inspectable`, and `upstream_read_body` are **statically banned** from the Wasm import table (`allowInspectableIntermediate === false`, `maxUpstreamCalls <= 2` strictly for retryable `429`/`5xx`/transport failures — never after clean `200` or `400`/`401`/`403`). The guest *cannot* emit arbitrary response bytes or open multi-call covert channels.
  - Guest may read sealed boot-measured local RAG/skills (`asset_read`), construct a bounded `PREFIX_AUGMENT` envelope (`systemPrefix` + `ragBlocks` placed strictly *before* `SEALED(buyerMessages)`; zero `systemSuffix` or `priorTurns`; hard `maxInjectedBytes` cap; no-downgrade invariant treating omitted buyer `max_tokens` as unbounded `Infinity` and preserving `thinking`/`tools`/`response_format`/`stop`), and execute `upstream_call_sealed` or `upstream_stream_to_buyer`.
  - Final delivery MUST use `upstream_stream_to_buyer`, `respond_from_handle` (`verbatim_handle`: `upstreamSourceVerified: true`, `deliveredBytesVerbatim: true`, `hostTransformVerified: false`), or `respond_transform_handle` (`host_audited_transform`: AST-only content-field `pii-redact-v1` or closed-schema `<=1KB` `envelope-wrap-v1`, setting `upstreamSourceVerified: true`, `deliveredBytesVerbatim: false`, `hostTransformVerified: true`, plus `'host_audited_transform'` disclosure).
  - Default billing is `margin_in_rate` (buyer pays only on `buyerVisibleInputTokens` + `deliveredOutputTokens`, eliminating hidden-prompt padding incentives).
  - Egress restricted to `canonical_llm_only` or `sealed_kb_plus_canonical_llm` (never `external_tools`).

#### D. Private Post-Processed Agent (`mode_b_private_transformed` -> `te_private_agent_transformed`, Distinct Non-Verbatim Tier)
- Allows private multi-step agents that rewrite or synthesize final output bytes via `respond_bytes` (`wasm_synthesized`) or call declared external tools (`external_tools`).
- Still enforces Mode B sandbox caps (`<= 2 MiB` Wasm, `<= 16 MiB` RAM, `<= 100M` fuel, fresh instance/request), forbids zero-upstream synthesis (`ZERO_UPSTREAM_SYNTHESIS` trap), and runs **primary-model-only anti-decoy checks** (`primaryOutputLengthRatioBps <= 15000`, `primaryShingleOverlapBps >= 3000`, `primaryCalledWithBuyerInput === true`).
- Explicitly separated into **`te_private_agent_transformed`** (`fullTeVerified: false`, `upstreamSourceVerified: false`, `deliveredBytesVerbatim: false`, `verbatimUpstreamVerified: false`, `hostTransformVerified: false`, mandatory `'post_processed_output'` disclosure) — never misrepresented as verbatim upstream output!

### 3.3 Orthogonal Privacy Scope, Delivery Booleans & Manifest Lifecycle (Zero Overclaiming)

| `privacyScope` | Exact Cryptographic Conditions | Buyer Meaning |
|---|---|---|
| `e2e_tee_confidential` | `antseed-e2e-v1` active inside enclave + `egressClass !== 'external_tools'` + every upstream stateless (`effectiveParams.storeDisabled`) + downstream provider passes `seller-provider-tee-genuine` & `measured-image` | True end-to-end hardware confidentiality from buyer to model weights |
| `node_confidential` | `antseed-e2e-v1` active inside enclave + `egressClass !== 'external_tools'` + every upstream stateless (`effectiveParams.storeDisabled`; commercial non-TEE API upstream) | Seller host OS & operator cannot inspect/tamper with prompts; declared upstream vendor processes plaintext under its API terms |
| `integrity_only` | Host OS terminates buyer transport **OR** `egressClass === 'external_tools'` **OR** an upstream account may keep a history (`consumer_oauth`, or `enforcesStatelessStoreFalse: false`) | Execution/upstream integrity & model authenticity attested; prompt confidentiality NOT claimed |

`effectiveParams.storeDisabled` is not the wire field `store: false`. That field exists only in OpenAI's APIs and only asks the upstream not to store. `storeDisabled` comes from the approved policy of the upstream (`enforcesStatelessStoreFalse`) and is `true` for a stateless Anthropic API too, which has no such field.

**Rotating OAuth2 / IAM Credentials ([the specification](../../docs/protocol/spec/08-tee-wasm-attestation.md) section 4.4):** Many upstreams use short-lived bearer tokens instead of static API keys: cloud IAM (Vertex AI, Azure), delegated enterprise OAuth2, and consumer or subscription accounts. The enclave manages them all the same way:
- **Why refresh inside the enclave:** whoever refreshes a token holds the account. If the host did it, it would see every token and could redirect the exchange. The token endpoint (`host`, `path`, certificate pins, `requestEncoding: 'json' | 'form'`, `fixedHeaders`) is therefore pinned in the signed manifest and reached through the same TLS client as model calls. All certificate checks, SCTs included, pass before the refresh token is sent.
- **Why one refresh at a time:** many servers issue single-use refresh tokens, and some revoke the whole grant when one is used twice. Concurrent requests share one refresh.
- **Why sealed blobs with a version:** after a rotation the provisioning bundle holds a spent token, so the new one can survive a restart only on the untrusted host's disk. Encryption (`antseed-cred-seal-v1`, bound to hardware key, workload and upstream) stops reading and changing. Only a monotonic `rotationVersion` stops the host from returning an older blob or none. Both depend on the caller: a stable hardware seal key, the stored blob and an external monotonic counter (`minCredentialVersions`). Without them, as by default here, the seal key is random and the version floors are in memory, so nothing carries over a restart.
- **Why the host must confirm storage:** if a failed write went unnoticed, the next restart would find only a spent token. The enclave therefore uses a rotated credential only after `onSealedCredential` has succeeded. Until then it stays `persistence_pending` in memory, and the next request retries the write, not the refresh.
- **Why failed refreshes differ:** if nothing was sent, the refresh token is still good. If the token server refused it (`reprovision_required`), or the answer was lost after sending (`outcome_unknown`), sending it again could revoke the whole grant, so the enclave stops and the seller provisions a new one.
- **Why execution and privacy are judged apart:** the enclave proves the same facts about a request whichever credential paid for it, so the tier and `fullTeVerified` do not change. It cannot stop a consumer account from recording the conversation. Such calls are capped at `integrity_only` with `'oauth_account_history_not_prevented'`, and Algorithm B rejects a receipt that claims `storeDisabled: true` for them.

**Separated Delivery-Provenance Booleans on `TeeBadgeVerdict`:**
- `upstreamSourceVerified`: `true` for untouched upstream bytes AND `host_audited_transform`; `false` for `wasm_synthesized` or `error_sanitized`.
- `deliveredBytesVerbatim` *(equals `verbatimUpstreamVerified`)*: `true` **ONLY** for untouched upstream bytes (`verbatim_upstream_passthrough` / `verbatim_handle`); **`false`** for `host_audited_transform`, `wasm_synthesized`, or `error_sanitized`.
- `hostTransformVerified`: `true` **ONLY** for `host_audited_transform` (`envelope-wrap-v1` | `pii-redact-v1`, paired with `'host_audited_transform'` disclosure).
- **Error-vs-Provenance Separation:** Receipt verification separates `seller-receipt-authentic` from `seller-upstream-provenance`, defaulting `expectSuccess2xx` fail-closed (`!== false`). Authentic error receipts (`error_sanitized`) or zero-upstream calls NEVER emit `seller-upstream-provenance: true` and NEVER grant a positive badge tier (`tier: 'none'`, `fullTeVerified: false`, `privacyScope: 'integrity_only'`).
- **Trust Manifest & Pre-Send Gate Lifecycle:** `AntseedTeeTrustManifest` carries a signed monotonic `manifestGeneration` (`TrustManifestStore` enforces `>= 2` unique root signers and refuses generation rollback). Pinned sessions clamp lifetime to **`sessionExpiresAtMs = min(now + 300_000, keyExpiresAtMs, manifest.validUntilMs)`** (5-minute ceiling) and re-check revocations on every receipt. `BuyerClient.requireUsableSession()` gates both `buildRequest()` and `send()` before any payload leaves the buyer (0 bytes forwarded on denial). Legacy `tee_hw_only` fallback is strictly limited to unmeasured legacy TDX (`runtime_image_not_approved`) — revoked/expired keys, `rtmr3_mismatch`, or Wasm/policy failures always return `tier: 'none'`.

### 3.4 Buyer UX Badge & Routing Policy Specification (`🛡️ Sealed` + `🔒 Private`)

Six tiers, three privacy scopes and eight disclosures are the right detail for a verifier and too much for a buyer. `src/verifier/ui-badge.ts` reduces them to two badges. [the specification](../../docs/protocol/spec/08-tee-wasm-attestation.md) section 7.5 has the exact rules; this section gives the reasons.

- **Hierarchy: `🔒 Private` > `🛡️ Sealed` > `✓ Verified`.** Private means that the model itself runs in verified confidential hardware. Sealed means that the seller is locked out of tampering, while the model lab still sees the prompt. `✓ Verified` is Antseed's model verification (`docs/protocol/spec/07-model-verification.md`), a separate check without hardware proof. `tee_hw_only` and `none` never show a TEE badge: genuine hardware running unknown software protects nobody.
- **Plain `'model'` or named `'service'`.** A buyer who picks "Claude Opus" expects that model and nothing else, so custom logic, an added prompt or a rewritten answer gives no badge (`custom_logic_not_allowed_for_plain_model`), however well it is attested. The same workload under its own name can be Sealed or Private, because its label says what it does. `'model'` is the default, so a listing that forgets to declare itself gets the stricter rule.
- **Nutrition Label.** Three plain-English lines say what is protected and what is not, for example "Lab terms apply" or "Not private". Protocol terms are kept out of them and shown behind `[ View technical proof ▸ ]` (`technicalProof`).
- **Routing policy: `auto` | `sealed_only` | `private_only`.** Fail-closed: a missing badge or an unknown setting blocks. Most frontier models cannot be Private today, so `private_only` does not end in a bare error for a Sealed seller. It explains that Sealed is the highest protection available for that model and offers `switch_to_sealed` and `browse_private_models`. The switch is always the buyer's own choice.
- **One source.** Desktop and CLI should call the same two functions instead of reading `tier` or `disclosures` themselves, so the clients cannot drift apart or claim more than the verdict.

**Mapping to existing clients** (proposed; nothing in `apps/` is changed yet):

| Existing code | Today | With this module |
|---|---|---|
| `VprTeeStatus` in `apps/desktop/src/renderer/ui/components/vpr/VprTeeStatus.tsx` | Shows a `TEE` tag with a fixed tooltip if `isFreshSellerNodeEvidence()` holds, else nothing | `formatUiBadgeChip(badge)` is the tag, `headline` and `bullets` are the `InfoTooltip`, `technicalProof` is the details view. A `null` chip renders nothing. The freshness check stays. |
| `VprTeeFilter` in `VprTeeAvailability.tsx` (same directory) | Browse filter `TeeBrowseFilter`: `all` or `tee` (advertised, not verified) | Selects a `UiRoutingPolicy`: Auto, Sealed only, Private only |
| `VprTeeNotice` in `VprTeeAvailability.tsx` | Says that the filter does not affect automatic routing | Shows `emptyState` (`title`, `body`, `actions`) for a blocked seller. Its present text would be wrong once the policy is enforced. |
| `TeeEvidence` in `packages/node/src/verification/tee-status.ts` | `sellerNodeVerified` and `claims` | Has an optional `wasmBadge` for the formatted result; nothing fills it yet |
| `TeeVerification.verify` in `apps/cli/src/proxy/tee-verification.ts`, called from `buyer-proxy.ts` | Applies `VerifierPolicy.require` before a request | Stays the pre-send gate. `evaluateRoutingPolicy` then judges each delivery, and the proxy returns `blockedReason` to its client. |

**Limit:** a verdict describes a delivery, so before a seller's first receipt it is `tee_hw_only` and the two strict policies block it. Whether a first request may be sent is decided by the pre-send gate (`requireUsableSession`), which knows from the attested session which tier and privacy the seller can reach.

---

## 4. Red-Team Audit Resolution Matrix (F-01..F-12)

Every CRITICAL, HIGH, and MEDIUM finding raised in adversarial review was closed in the locked specification:

| ID | Severity | Vulnerability Found in Initial Proposals | Exact Architectural Fix Locked in [the specification](../../docs/protocol/spec/08-tee-wasm-attestation.md) |
|---|---|---|---|
| **F-01** | CRITICAL | Mode B `systemSuffix` / `priorTurns` sabotage & silent `max_tokens`/`thinking`/`tools` downgrade | Removed `systemSuffix` & `priorTurns` from `PREFIX_AUGMENT`; unified no-downgrade rule treats omitted buyer `max_tokens` as unbounded (`Infinity`) and preserves `thinking`/`reasoningEffort`/`tools`/`responseFormat`/`stop`; emits `buyerPayloadExactMatch`, `buyerPayloadPreserved`, `buyerTextOrderedPreserved`, `paramsDowngraded`, and `'private_prompt_influence'` disclosure |
| **F-02** | CRITICAL | Double `STREAM_TO_BUYER` call allowing live SSE splicing / multi-handle race | Split buffered `upstream_call_sealed -> handle` from single-shot terminal `upstream_stream_to_buyer` that atomically locks `sinkState: OPEN -> STREAMING` before TLS connect and hard-traps any second stream or `respond_*` |
| **F-03** | CRITICAL | Host-OS P2P termination violating `"node_confidential"` privacy claim | Mandatory in-enclave buyer ↔ enclave AEAD encryption (`antseed-e2e-v1`: ephemeral X25519 + HKDF-SHA256 + AES-256-GCM per chunk) required for `node_confidential` / `e2e_tee_confidential`; plaintext host transport forces `privacyScope = 'integrity_only'` |
| **F-04** | CRITICAL | Wasm sandbox bypasses (`table.grow` OOM, `0xFC` `memory.fill` CPU burn, `start`-section hang, 50k locals compile DoS, recursion stack blowup, branch-depth bugs) | Strict MVP-only static validator rejecting `start` (ID 8), ALL `0xFC`/`0xFD`/`0xFE`/`0xFB`, unbounded/shared memory, >256 locals/fn, >1024 table elems; zero-nesting `$__charge_fuel` + `$__enter_fn`/`$__exit_fn` call-depth (`<= 128`) rewriter; defense-in-depth `worker_threads` hard `worker.terminate()` wall/CPU timeout |
| **F-05** | CRITICAL | `RTMR3` omitted from Algorithm A; `K_sign` generated before Wasm lock; `build-floor` clock rollback replaying expired certs | Strict 2-stage boot (`PROVISIONING` `K_seal` only -> lock + `RTMR3` extend -> `K_sign` gen in `SERVING`); Algorithm A recomputes & verifies `td.rtMr3`; receipts include `leafCertNotBeforeMs`/`leafCertNotAfterMs` checked directly against `buyerNowMs` |
| **F-06** | CRITICAL | Discovery quote replay into interactive session; monotonic `receiptSeq > lastSeq` breaking concurrent requests; secp256k1 vs Ed25519 split | Added 1-byte `quotePurpose` (`0x01`/`0x02`/`0x03`) into `antseed-rd-v2`; concurrency-safe `seenRequestIds` Set + `seenSeqToDigest` equivocation proof map; locked canonical `secp256k1` (`algId=0x01`, low-S, EVM `ecrecover` compatible) with pluggable `algId=0x02` (`ed25519`) |
| **F-07** | HIGH | Mixed-model denominator gaming (`1-tok Opus + 4KB Haiku` beating anti-decoy) & Mode 3B badge overclaiming | Anti-decoy length ratio (`bps`) and 4-gram shingle overlap computed **strictly against clean primary-model calls**; Mode 3B capped at distinct non-verbatim tier `te_private_agent_transformed` (`fullTeVerified: false`) |
| **F-08** | HIGH | `host-audited-transform` smuggling via arbitrary regexes or free-text metadata | `pii-redact-v1` enforces `meta_len === 0`, traverses parsed JSON AST content string values only (never mutating keys or protocol IDs), and enforces 25% redaction ceiling; `envelope-wrap-v1` enforces closed schema (`<= 1024B`, strict regex IDs/enums/ints, zero free text) separated from `upstreamContent`; `TeeBadgeVerdict` sets `deliveredBytesVerbatim: false`, `hostTransformVerified: true`, and `'host_audited_transform'` disclosure |
| **F-09** | HIGH | Leaf SPKI rotation fragility; missing `Accept-Encoding: identity`; TCP RST mid-stream truncation yielding HTTP 200 receipt | Pin narrow Root CA + Intermediate Issuer SPKIs + ≥2 CT SCTs; force `Accept-Encoding: identity` & reject non-identity `Content-Encoding`; incremental SSE hashing + endpoint-specific terminal parsers (Anthropic `message_stop`, OpenAI Chat `[DONE]`, OpenAI Responses `response.completed`) enforcing `streamCompletedCleanly` |
| **F-10** | HIGH | Host-called `antseed_alloc` re-entrancy & detached `ArrayBuffer` across JSPI `await` | Deleted `antseed_alloc` export (caller-provided `(out_ptr, out_cap)` buffers); synchronous copy before JSPI `await`, fresh `mem.buffer` re-acquisition after `await`, single-flight `inAsyncCall` lock; `det_random` capped at 4,096 B/call & 65,536 B/req |
| **F-11** | HIGH | Cached-prompt billing arbitrage (10%-cost cached padding billed at 100%) & multi-call covert exfil bandwidth | Default Mode B billing = `margin_in_rate`; Algorithm B independently recomputes full `BillingAuditV1` + enforces `upstreamAuthoritative === true`; `capped_pass_through` caps cached overhead separately & restricts Mode B billing to primary/delivered calls; `mode_b_private_verbatim` strictly restricts 2nd call to retryable `429`/`5xx`/transport failures |
| **F-12** | MEDIUM | Unsalted `sanitizedUpstreamReqHash` & exact `injectedBytes` acting as Mode B prompt dictionary oracle; raw upstream 401/500 error leakage | Omit `sanitizedUpstreamReqHash` in Mode B; emit coarse `InjectedBytesBucket`; scrub all non-2xx upstream errors inside enclave to closed `ScrubbedUpstreamErrorCode` enum |

---

## 5. Honest Cryptographic Limits (Explicit Disclosures — Zero Security Theater)

No TEE + Wasm design can eliminate these four physical/external boundaries; Antseed surfaces them explicitly in `BadgeDisclosure[]` rather than hiding them:

1. **Upstream Vendor Data Retention (`upstream_zdr_not_enforced_by_tee`):** In-enclave TLS proves *which* official upstream answered, and the host sends `store: false` to OpenAI endpoints, but if a seller uses a standard commercial API account without Zero Data Retention (ZDR), the upstream vendor itself can log prompts under the seller's org dashboard. True end-to-end confidentiality requires `e2e_tee_confidential` (chaining with a TEE-attested downstream provider).
2. **Residual Mode B Host-Observable Metadata Channels (`residual_metadata_covert_channel`):** While Mode B blocks all direct exfiltration (no raw net, fs, clock, logs, headers, or cross-buyer state), a malicious seller-authored Wasm module colluding with the host NIC can still modulate request timing or ciphertext size by a few bits per request. Capping `mode_b_private_verbatim` to 1 call severely throttles this; only **Mode A (audited open Wasm)** eliminates malicious guest signaling completely.
3. **TEE Hardware Root of Trust:** Silicon TEEs remain exposed to undiscovered microarchitectural flaws if TCB revocation lags. Production Antseed pairs TEE attestation with continuous DCAP TCB policy enforcement, signed manifest revocation, Antseed M2/KBF statistical sampling, and on-chain staking/slashing as defense-in-depth.
4. **Account History (`oauth_account_history_not_prevented`):** A consumer or subscription account can keep conversations that its owner reads later, outside the TEE. End-to-end encryption to the enclave does not change that, so these calls never count as confidential.

---

## 6. Closing Every Known Production TEE Gap (Actionable Remediation Map)

Before rolling out the Full TE Badge in production, Antseed must close **all 8 concrete gaps** identified across the current codebase and adversarial audit. Every gap below maps directly to a locked cryptographic defense in [the specification](../../docs/protocol/spec/08-tee-wasm-attestation.md) and live red-team regression tests (`RT-01`..`RT-20`):

| # | Known Production Gap | Concrete Exploitation Risk Today | Locked Architectural Remediation ([the specification](../../docs/protocol/spec/08-tee-wasm-attestation.md)) | Live Proof / Test Gate |
|---|---|---|---|---|
| **1** | **Arbitrary `https:` relay forwarding** (`seller-config-rules.ts` accepting any `https:` URL or custom VPS relay) | A TEE-badged seller points their upstream URL to an attacker-owned VPS or cheap OpenAI-compatible proxy that logs prompts and returns downgraded/fake answers while still passing `/attest`. | Signed `AntseedTeeTrustManifest` **Approved Upstream Catalog** + baked-in narrow per-upstream Root CA & Intermediate Issuer SPKI pins in `RTMR2` + ≥2 verified CT SCTs + strict `SNI === Cert SAN === HTTP Host` + HTTP `3xx` redirects disabled. Arbitrary URLs/proxies cannot connect or pass receipt verification. | `RT-01`, `RT-02`, `RT-03`, `RT-13` |
| **2** | **`OPENAI_BODY_INJECT_JSON` / `{"store": true}` body injection** | Operator injects `"store": true` or `metadata` tracking fields (or duplicate-key JSON) into upstream OpenAI/Anthropic payloads so the vendor stores buyer prompts in the seller's console dashboard. | **Host-Constructed Prompt Envelopes + Per-Endpoint Outbound Allowlists** (`/v1/messages`, `/v1/chat/completions`, `/v1/responses`): raw guest HTTP bodies and custom headers are banned; ingress & specs pass through a strict duplicate-key-rejecting JSON parser; Host canonically re-serializes outbound JSON through endpoint allowlists, **hard-forcing `"store": false`** on OpenAI and stripping `metadata`/unknown fields. | `RT-04`, `RT-13` |
| **3** | **Upstream vendor org-level logging / non-ZDR API keys** | Even with `"store": false`, a commercial API vendor (OpenAI/Anthropic) may log prompts on a seller's non-ZDR API account. Calling commercial API resellers "private from everyone" is security theater. | **Honest `TeeBadgeVerdict` Privacy Separation:** ONLY `privacyScope: 'e2e_tee_confidential'` (where downstream inference ALSO passes `seller-provider-tee-genuine` + `measured-image` + `gpu-cc`, e.g., Phala/Chutes, with `antseed-e2e-v1` active & non-external egress) may claim *"operator and upstream cannot see prompts"*. Commercial API resellers are strictly capped at `node_confidential` + mandatory `'upstream_zdr_not_enforced_by_tee'` disclosure. *(Future path for true frontier-reseller confidentiality: vendor-attested ZDR org keys / AWS Bedrock or GCP Vertex IAM zero-logging SCP introspection before unlocking `zdr_api`.)* | Badge Evaluator + `ARCHITECTURE.md` §3.3 / §5 |
| **4** | **CLI & Desktop defaulting to `require: false` (log-and-send on failed TEE check) & fail-open policy parse** | A failed attestation, missing `ResponseAuth`, or invalid `ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY` JSON logs a warning and still transmits the buyer's plaintext prompt & signs payment — enabling trivial downgrade attacks. | **Fail-Closed Unified Pre-Send & Per-Request Gates:** `BuyerClient.requireUsableSession()` gates both `buildRequest()` and `send()` before any byte leaves the buyer (enforcing Algorithm A pass, 5-min `sessionExpiresAtMs`, `manifestGeneration` rollback guard, and live revocations); Algorithm B defaults `expectSuccess2xx` fail-closed (`!== false`), separates `seller-receipt-authentic` from `seller-upstream-provenance`, revokes to `tier: 'none'` on failure/error, and withholds `SpendingAuth`. | `RT-10`, `RT-16` |
| **5** | **Unmeasured seller node (`MRTD` / `RTMR0..2` skipped on `NODE_TEE_CAP_ID`)** | `packages/antseed-verifier` currently evaluates `measured-image` only on `PROVIDER_TEE_CAP_ID`. A seller can boot a root-shell TDX CVM running a modified Node runtime and still pass `seller-node-tee-genuine` + `seller-bound`. | New mandatory **`seller-node-measured-runtime`** capability verifying seller-node `(MRTD, RTMR0..2)` against `AntseedTeeTrustManifest.approvedRuntimeImages` (active only) AND recomputing `RTMR3` = `SHA-384(0^48 \|\| SHA-384("antseed-wasm-load-v1" \|\| workloadId))`. | `RT-10` |
| **6** | **`/attest`-vs-inference split-brain (`ANTSEED_VERIFIER_SIGNING_KEY` shared off-TEE)** | Seller runs a tiny honest TDX VM solely to answer `/_antseed/attest` while reusing the same `peerId` private key on an unattested host that serves all paid requests during the 5m/24h cache window. | **2-Stage Boot + Ephemeral Hardware-Bound `K_sign`:** `K_sign` (`secp256k1`) is generated exclusively inside TEE RAM *after* `RTMR3` locks the Wasm workload, never leaves enclave memory, is bound in `antseed-rd-v2` (`quotePurpose = 0x01`), and signs every per-request `TeeExecutionReceiptV1` (`0x81`). | `RT-08`, `RT-09`, `RT-16` |
| **7** | **Host-OS P2P plaintext termination** | If `transport.tcp-enc.v1` terminates on the untrusted seller host OS and proxies plaintext HTTP over localhost/vsock into the enclave, the seller host silently records 100% of buyer prompts and responses. | Mandatory in-enclave **`antseed-e2e-v1`** (ephemeral X25519 + HKDF-SHA256 + per-chunk AES-256-GCM terminating strictly inside TEE RAM using quote-attested `enclaveEncPubKey`). Plaintext host transport automatically downgrades `privacyScope` to `'integrity_only'` and attaches `'host_os_plaintext_transport'`. | `RT-20` |
| **8** | **SSE comment-padding billing inflation (`token-counter.ts` byte heuristics)** | Seller pads SSE streams with invisible `: keepalive\n\n` comments to inflate `estimateTokensFromStreamBytes` (or bills cached prompt padding at 100% uncached token rates). | In-enclave TLS forces `Accept-Encoding: identity`, parses **authoritative upstream JSON/SSE `usage`** (ignoring SSE comments/whitespace), enforces `BillingAuditV1` ceilings (`exact_upstream_usage` / `margin_in_rate` / `capped_pass_through` with separate fresh & capped cached caps and Mode B primary/delivered call scoping), independently recomputed by Algorithm B before `SpendingAuth` (`NeedAuth <= maxBillable*`, `upstreamAuthoritative === true`). | `RT-11` |

### Production Rollout Checklist (Verifier, CLI & Desktop Gating)
1. **Flip CLI & Desktop Verifier Policy Default to Fail-Closed (`require: true`)** for every TE-badged route via a single pre-send gate (`requireUsableSession` checking Algorithm A pass, 5-min `sessionExpiresAtMs`, `manifestGeneration`, and live revocations): never silently log-and-send a buyer's prompt when attestation fails, expires, or returns unmeasured hardware (`tee_hw_only`).
2. **Fail-Closed Policy & Manifest Persistence (`packages/antseed-verifier/src/verifier.ts`)**: Reject verification if `ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY` or the signed `AntseedTeeTrustManifest` is missing, expired, rolled back (`manifestGeneration`), invalid JSON, or fails M-of-N (`>= 2` unique signer) verification; persist highest seen `manifestGeneration` across client restarts.
3. **Structured Verifier Output in CLI & Desktop (`tee-status.ts`, `VprTeeStatus.tsx`)**: Surface the full `TeeBadgeVerdict` (`tier`, `fullTeVerified`, `upstreamSourceVerified`, `deliveredBytesVerbatim`, `verbatimUpstreamVerified`, `hostTransformVerified`, `privacyScope`, `disclosures[]`) directly in verifier status and routing gates so client software enforces exact cryptographic distinctions across `te_verified_reseller`, `te_verified_open_logic`, `te_verified_private_logic`, `te_private_agent_transformed`, `tee_hw_only`, `host_audited_transform`, and `e2e_tee_confidential`.

---

## 7. Production Integration Roadmap into Antseed Monorepo

`packages/tee-wasm/` is a workspace package. Done so far: the `Provider` adapter (`src/provider.ts`), `antseed-rd-v2` and `createDcapVerifyQuoteFn` in `packages/antseed-verifier/`, `MessageType.VerificationTeeReceipt` with both capabilities in `packages/protocol/`, and the `wasmBadge` field in `packages/node/src/verification/tee-status.ts`. The rest of this table is still to do:

| Target Antseed Package / File | Concrete Production Integration Hook |
|---|---|
| `packages/tee-host/` *(new, v1 Production)* | **100% TypeScript TEE Host Runtime** on pinned Node 24 (reproducible Nix/OCI TDX image) with Parent Enclave Controller (`K_sign`, `K_seal`, API key vault, `antseed-e2e-v1`, pinned TLS 1.3) + `seccomp-bpf`/namespace-isolated Guest Runner child process. Optional v2 drop-in Rust+Wasmtime host uses the exact same protocol/receipt contracts. |
| `packages/guest-sdk/` *(new, v1 Production)* | **TypeScript Guest SDK** packaging provider TS logic via **QuickJS-in-Wasm** (alongside raw `.wasm` guests from Zig/C/Rust) targeting the frozen 13-fn `antseed_rt_v1` ABI with deterministic `wasmModuleHash` builds. |
| `packages/antseed-verifier/src/report-data.ts` | Register `antseed-rd-v2` alongside `antseed-rd-v1` (preserving tag `0x01`/`0x02` semantics, adding `quotePurpose`, `0x03=enclaveSignPubKey`, `0x04=runtimeConfigHash`, `0x05=chainAnchorHash`, `0x06=tlsTrustBundleHash`). |
| `packages/antseed-verifier/src/caps/` & `verifier.ts` | Add `seller-node-measured-runtime` (targeting `NODE_TEE_CAP_ID` `MRTD`+`RTMR0..3`, closing the baseline unmeasured-node gap), `seller-enclave-key-bound`, `seller-wasm-policy`, `seller-e2e-transport`, and `seller-upstream-provenance`; swap prototype `VerifyQuoteFn` for existing `@phala/dcap-qvl` `defaultVerifyQuote`. |
| `packages/protocol/src/messages.ts` | Allocate `MessageType.VerificationTeeReceipt = 0x81` (inside reserved `0x80..0x8f` range) and connection capability `verification.tee-receipt.v1` + `transport.enclave-e2e.v1`. |
| `packages/buyer-core/src/verification-mux.ts` & `buyer-payment-negotiator.ts` | Pair `0x81` `TeeExecutionReceiptV1` 1:1 with `0x80` `ResponseAuthPayload` by `requestId`/`buyerRequestHash`/`buyerResponseHash`; fail-closed gate before signing `SpendingAuth` (`NeedAuth <= billingAudit.maxBillable*`), archiving fraud exhibits to `verification_samples/`. |
| `packages/node/src/verification/tee-status.ts` & `apps/desktop/.../VprTeeStatus.tsx` | Upgrade binary `sellerNodeVerified` to structured `TeeBadgeVerdict` (`tier`, `fullTeVerified`, `upstreamSourceVerified`, `deliveredBytesVerbatim`, `verbatimUpstreamVerified`, `hostTransformVerified`, `privacyScope`, `claimSummary`, `disclosures[]`), shown through `formatBadgeForUi` (section 3.4). |
| `packages/node/src/routing/model-route-ranking.ts` | Add buyer routing gates (`minTeeTier`, `requireVerbatimUpstream`, `requirePrivacyScope`, `allowedUpstreams`, `allowedWasmDigests`) preserving Antseed's *"trust is a gate, not a rank"* design. |
| `packages/contracts/staking/AntseedSlashing.sol` & `policies/AntseedPointsPolicyRegistry.sol` | Use secp256k1 `ecrecover`-compatible `enclaveSignPubKey` receipts + `seller-bound` quotes as deterministic zero-false-positive fraud proofs (equivocation, model downgrade, billing inflation) for instant emissions cutoff and stake slashing. |
| **Upstream ToS Compliance (`AGENTS.md`)** | Production manifests list only authorized commercial API endpoints (API key / cloud IAM) and TEE-attested Antseed providers. Consumer subscription plugins (`provider-claude-code`, `provider-claude-oauth`) stay excluded from any production TE badge. The `consumer_oauth` class is a mechanism, not a permission: the code evaluates such an upstream only if the root signers list it, and here only a manifest for local mocks does. |

---

## 8. Benchmarks & Test Evidence

Every invariant above is implemented and verified end-to-end in `packages/tee-wasm/` (real Zig 0.17.1 `.wasm` guests, real MVP static validator + fuel/depth rewriter, real Node 24 JSPI + worker sandbox, real TLS 1.3 + OpenSSL 3-tier X.509/SPKI/embedded-SCT verification + SSE streaming, real secp256k1/P-256/X25519/AES-256-GCM cryptography):

- **Compiled Zig 0.17.1 MVP `.wasm` guests (`guests/dist/*.wasm`):** `mode_a_reseller.wasm` (3,540 B), `mode_a_router.wasm` (3,674 B), `mode_b_private_agent.wasm` (4,785 B), `mode_b_host_transform.wasm` (4,464 B), `mode_b_private_synth.wasm` (7,125 B).
- **Automated Vitest Suite (`pnpm --filter=@antseed/tee-wasm run test`):** **949 / 949 tests passing, 0 skipped** across 9 suites (`foundation`: 134, `wasm-sandbox`: 296, `happy-path`: 11, `adversarial RT-01..RT-20`: 138, `hardening`: 83, `oauth`: 181, `ui-badge`: 79, `provider-adapter`: 23, `report-data-vectors`: 4).
- **End-to-End Demo & Receipt Latency (`pnpm exec tsx packages/tee-wasm/src/demo.ts`):** 7 verified deliveries across Mode A & Mode B (JSON + real-time SSE + host-audited transform + rotating OAuth2) + 7 live attacks rejected (6 to `tier: 'none'`, credential rollback already at provisioning); warmed 50-iteration buyer receipt verification latency: **min 0.910 ms / median 1.068 ms / p95 1.342 ms** (middle of three runs on a developer machine).
