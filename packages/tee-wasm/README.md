# @antseed/tee-wasm: TEE + Wasm Verified Provider

A seller runs its provider logic as a Wasm module inside a TEE. The enclave talks to the upstream
model API itself, signs a receipt for every request, and the buyer turns that evidence into a badge.
A failed or missing check gives no badge.

- [Specification](../../docs/protocol/spec/08-tee-wasm-attestation.md): formats, algorithms and the required tests
- [ARCHITECTURE.md](./ARCHITECTURE.md): the reasons behind the design

## Quickstart

You need Node.js 24 (pinned in the repository's `.nvmrc`; the sandbox needs its WebAssembly JSPI, which older versions lack), OpenSSL 3.4 or newer on `PATH`, and an
installed workspace (`pnpm install`). Zig 0.17.1 is only needed to rebuild the guests, because the
compiled modules are part of the source tree. No network access or API key is used.

Run from the repository root:

```bash
pnpm --filter=@antseed/tee-wasm... run build         # this package and what it depends on
pnpm --filter=@antseed/tee-wasm run build:guests     # optional: rebuild guests/dist/*.wasm
pnpm --filter=@antseed/tee-wasm run typecheck
pnpm --filter=@antseed/tee-wasm run test
pnpm exec tsx packages/tee-wasm/src/demo.ts          # demo: 7 deliveries, 7 attacks
```

## Use

| Import | Contents |
|---|---|
| `@antseed/tee-wasm` | Everything below, and the crypto, Wasm and TLS modules |
| `@antseed/tee-wasm/provider` | `TeeWasmProvider`, the enclave behind the seller node's `Provider` interface |
| `@antseed/tee-wasm/runtime` | `EnclaveRuntime`, OAuth2 credentials, audits |
| `@antseed/tee-wasm/verifier` | Trust manifest, session and receipt verifier, badge evaluator |
| `@antseed/tee-wasm/ui-badge` | `formatBadgeForUi`, `evaluateRoutingPolicy` |

```ts
const provider = new TeeWasmProvider({
  runtime,                                   // a provisioned EnclaveRuntime
  name: 'tee-wasm', services: ['example-model'], pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 } },
  onReceipt: (receipt, request) => { /* deliver it to the buyer */ },
});
```

- **Buyer and channel.** The buyer is `x-antseed-buyer-peer-id`, which the seller node sets, and the channel is
  `x-antseed-channel-id`. `resolveIdentity` replaces either. Without both, a plaintext request gets a 400.
- **Encrypted requests.** With `x-antseed-e2e: antseed-e2e-v1` the body is an `E2eRequestEnvelopeV1`, and the answer has
  one `E2eResponseChunkV1` per line. `x-antseed-e2e-content-type` names the type of the decrypted answer. Errors from
  before the enclave opened the request are plain JSON without these headers.
- **Capabilities.** The provider advertises `verification.tee-receipt.v1` and `transport.enclave-e2e.v1`.
- **Real quotes.** `createDcapVerifyQuoteFn()` in `@antseed/antseed-verifier` is a `VerifyQuoteFn` over Intel DCAP, for
  use in place of the simulated one.

### Not connected yet

- The seller node does not send receipts. `MessageType.VerificationTeeReceipt` (`0x81`) is reserved, but nothing sends
  or reads it, so `onReceipt` has to deliver them.
- The seller node adds its own price to plaintext answers of token-priced services. The buyer then holds other bytes than
  the enclave signed, and the receipt fails. Encrypted answers pass unchanged.
- The seller node reads the model and the token usage from bodies it cannot read under `antseed-e2e-v1`, so it cannot
  route or price an encrypted request by itself. It also holds the encrypted lines back until the answer is complete.

## Badge tiers

| Tier | Execution mode | `fullTeVerified` | What the buyer knows |
|---|---|---|---|
| `te_verified_reseller` | `mode_a_open_reseller` | yes | An audited open module sent the prompt and parameters unchanged to the pinned upstream and returned its response byte for byte. |
| `te_verified_open_logic` | `mode_a_open_logic` | yes | An audited open module produced the response. Every upstream call it made is attested. |
| `te_verified_private_logic` | `mode_b_private_verbatim` | yes | Private code could add text before the prompt. It could not read or write the response. |
| `te_private_agent_transformed` | `mode_b_private_transformed` | no | Private code wrote, or could have changed, the response. The upstream calls are attested. |
| `tee_hw_only` | any | no | A genuine TEE quote is bound to this seller. Its software is not verified. |
| `none` | any | no | Nothing is proven. Also the result of any failed check or missing receipt. |

`privacyScope` is separate from the tier:

- `integrity_only`: the seller's host OS can read the traffic, the module may call external tools, or the
  upstream account may keep a history.
- `node_confidential`: buyer and enclave encrypt end to end (`antseed-e2e-v1`). The upstream provider still sees the prompt.
- `e2e_tee_confidential`: as above, and the upstream provider's own TEE was verified too.

What the buyer received is described by separate booleans:

| Response | `upstreamSourceVerified` | `deliveredBytesVerbatim` | `hostTransformVerified` |
|---|---|---|---|
| Untouched upstream bytes | yes | yes | no |
| Changed by an audited host transform (`envelope-wrap-v1`, `pii-redact-v1`) | yes | no | yes |
| Written by the module | no | no | no |
| Error | no | no | no |

`verbatimUpstreamVerified` always equals `deliveredBytesVerbatim`. An error response never gets a badge,
even when its receipt is authentic.

Each verdict also lists `disclosures`, such as `private_prompt_influence` or `host_audited_transform`.

## Buyer UX Badge & Routing Policy Specification (`🛡️ Sealed` + `🔒 Private`)

Buyers do not see tiers. `src/verifier/ui-badge.ts` turns a verdict into one of two badges or none:

| Badge | Meaning |
|---|---|
| `🔒 Private` | The model itself runs in verified confidential hardware. Neither the seller nor the host can read the prompt. |
| `🛡️ Sealed` | The request ran in a verified sealed environment. The model lab still receives the prompt. |
| none | `none`, `tee_hw_only`, no end-to-end encryption, or a plain model with custom logic. |

Both rank above Antseed's model verification (`✓ Verified`), which is a separate check and needs no TEE.

- **Plain model or named service.** Under a model's name (`offeringKind: 'model'`, the default), prompt and
  answer must be untouched. Custom logic or a rewritten answer gives no badge
  (`custom_logic_not_allowed_for_plain_model`). Sold under its own name (`'service'`), the same workload can
  be Sealed or Private.
- **Nutrition Label.** Every badge has exactly three plain-English lines, such as "Lab terms apply" or "Not private".
  Protocol fields are in `technicalProof`, meant to sit behind `[ View technical proof ▸ ]`.
- **Routing policy.** `auto` allows every seller, `sealed_only` needs a badge, `private_only` needs Private, and
  an unknown value blocks. When `private_only` meets a Sealed seller, the result explains why and offers
  `switch_to_sealed` and `browse_private_models`.

```ts
const opts = { offeringKind: 'model', modelLabel: 'Claude Opus 4.6', upstreamLabel: 'Anthropic', receipt: verifiedReceipt } as const;
const badge = formatBadgeForUi(verdict, opts);                         // { kind: 'sealed', headline, bullets, technicalProof, … }
const decision = evaluateRoutingPolicy('private_only', verdict, opts); // { allowed: false, blockedReason, emptyState, … }
```

A verdict describes a delivery, so the two strict policies block a seller that has no receipt yet. Whether a first
request may be sent is up to the pre-send gate (step 4 below).

Desktop (`VprTeeStatus.tsx`, `VprTeeAvailability.tsx`) and the CLI are meant to call these two functions directly;
nothing in `apps/` is changed yet. The rules are in the [specification](../../docs/protocol/spec/08-tee-wasm-attestation.md) section 7.5, the reasons and the mapping to
existing code in [ARCHITECTURE.md](./ARCHITECTURE.md) section 3.4.

## How it works

1. **Boot.** The enclave creates a sealing key and quotes it. The seller checks the quote, then encrypts
   the module, policy, private assets and upstream credentials to that key.
2. **Lock.** The enclave validates the module, measures it into RTMR3 and only then creates its signing
   key. It accepts no second module.
3. **Attest.** The buyer sends a nonce and checks the quote, runtime, keys, policy and seller signature
   against a trust manifest signed by at least two root signers (`session-verifier.ts`). The manifest
   carries a generation number, so an older one is refused. A session lasts 5 minutes at most.
4. **Gate.** Before every request the buyer checks the session again: expiry, revocations in the newest
   manifest, the seller's identity and its own policy (`requireUsableSession` in `harness.ts`). If a check
   fails, nothing is sent.
5. **Serve.** Each request gets a new Wasm instance with metered fuel. The enclave builds the upstream
   request, connects over pinned TLS 1.3 and signs a receipt. The certificate chain, name, issuer pin and
   the CT SCTs embedded in the certificate are all checked before the first HTTP byte is sent.
6. **Verify.** The buyer checks the receipt against what it sent and received, recomputes the billing
   audit (`receipt-verifier.ts`) and evaluates the badge (`badge-evaluator.ts`),
   which `ui-badge.ts` puts into words.

## Rotating OAuth2 credentials

An upstream can use short-lived bearer tokens instead of an API key: cloud IAM (Vertex AI, Azure), delegated
enterprise OAuth2, or a consumer account. The enclave refreshes the token itself.

- **Pinned endpoint.** The token endpoint, its certificates, `requestEncoding` (`json` or `form`) and
  `fixedHeaders` come from the signed manifest, never from the seller. Refreshes use the same pinned TLS 1.3
  client as model calls and contain only the grant, never buyer data.
- **Single use.** Concurrent requests share one refresh, so a single-use refresh token is not spent twice.
  After an HTTP 401 the enclave refreshes and repeats the request once.
- **Confirmed storage.** The host stores each rotated token as an encrypted blob (`antseed-cred-seal-v1`). The
  token is used only after `onSealedCredential` has succeeded. If it fails, the request fails and the next one
  retries the write (`persistence_pending`) without a second refresh.
- **Failed refreshes.** If nothing was sent, the enclave may try again. If the server refused the refresh token
  (`reprovision_required`) or its answer was lost (`outcome_unknown`), the token is never sent again and the
  seller has to provision a new one.
- **Restarts.** An older, changed or foreign blob is refused, and so is a missing one if a rotation has already
  happened. This needs a stable hardware seal key, the stored blob and an external monotonic counter
  (`minCredentialVersions`), all supplied by the caller. By default the runtime uses a random seal key and keeps
  versions in memory, so rotated tokens and rollback protection end with the enclave.
- **Receipts.** Every upstream call names its `authScheme` and `credentialClass`, and the buyer checks both.

| `credentialClass` | Execution tier | Best `privacyScope` | Extra disclosure |
|---|---|---|---|
| `commercial_api`, `cloud_iam_oauth` | unchanged | `node_confidential`, or `e2e_tee_confidential` with an upstream TEE | none |
| `consumer_oauth`, or any API that may store requests | unchanged | `integrity_only`, even with E2E | `oauth_account_history_not_prevented` |

Supporting a credential class does not permit its use. Reselling subscription access breaks the terms of
upstream providers, and Antseed's subscription plugins are for testing and development only. The
`consumer_oauth` entry here points at a local mock.

## Rules a module cannot get around

- **Parameters.** An omitted token limit means "no limit", so any limit a module adds is a downgrade, as is
  lowering one. `PREFIX_AUGMENT` refuses downgrades; `AGENT_TRANSFORMED` records them as `paramsDowngraded`.
- **Outbound fields.** Only fields on the endpoint's allowlist reach the upstream. OpenAI requests always
  carry `store: false`.
- **Retries.** `mode_a_open_reseller` and `mode_b_private_verbatim` get a second upstream call only after a
  429, a 5xx, a failed connection or a broken-off response.
- **Randomness.** `det_random` gives at most 4,096 bytes per call and 65,536 bytes per request.

## Files

```text
guests/              Zig guest modules; compiled to guests/dist/*.wasm
scripts/             build-guests.sh
src/types.ts         wire formats, constants, per-mode capabilities
src/crypto/          strict JSON, keys, sealing, E2E encryption, report_data, simulated TDX quotes
src/tls/             pinned TLS client, certificate and SCT fixtures, local HTTPS upstreams
src/wasm/            static validator, fuel metering, host ABI, worker sandbox, hostile test modules
src/runtime/         enclave runtime, OAuth2 credentials, prompt envelopes, host transforms, anti-decoy and billing audits
src/verifier/        trust manifest, session verifier, receipt verifier, badge evaluator, buyer-facing badge
src/provider.ts      seller node `Provider` over the enclave runtime
src/harness.ts       seller, buyer and trust root wired together for the demo and tests
src/demo.ts          command-line demo
test/                foundation, wasm-sandbox, happy-path, adversarial (RT-01 to RT-20), hardening, oauth, ui-badge, provider-adapter,
                     report-data-vectors
```

## What is simulated

- **TEE hardware.** `src/crypto/hardware-quote.ts` signs TDX-like quotes with a local certificate chain.
  The enclave is an ordinary Node.js process, so nothing here protects secrets from the machine it runs on.
- **Upstreams.** Local HTTPS servers stand in for the Anthropic and OpenAI APIs and the OAuth2 token endpoint. Their CA and certificate
  transparency logs are created at startup. The SCTs are in the X.509 extension that RFC 6962 defines
  (`1.3.6.1.4.1.11129.2.4.2`), but their content is JSON, not the RFC's binary format.
- **Seal key and counter.** The hardware seal key and the lowest accepted credential version are passed in by
  the caller, or are random and zero. Real rollback protection needs a hardware counter that the host cannot reset.
- **Guest isolation.** The sandbox is a worker thread. ARCHITECTURE.md asks for a separate process with
  seccomp in production.

The TLS 1.3 handshakes, certificate checks, signatures, encryption and Wasm execution are real.

## Known limits

- Fields outside the allowlist (`metadata`, `user`, `seed`, `n`) are dropped without an error. A parameter
  that would change the answer but has no allowed field is refused instead, for example Anthropic's
  `output_config` effort or format.
- `/v1/responses` streams that end with `response.incomplete`, for example at the token limit, count as truncated.
- A response that finishes after its session expired is refused, so a request can fail if it is sent
  shortly before the 5 minutes are over.
- The manifest store lives in memory. A real buyer must keep the highest generation across restarts.
- If the enclave stops before the host has stored a rotated token, or the token server's answer is lost, that
  token is gone and the seller must provision again. A changed module or policy also needs new credentials.
- `pii-redact-v1` works on JSON responses only and refuses streams.
