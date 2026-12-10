# @antseed/antseed-verifier

Verifier SDK for Antseed's pluggable verifier system (AIP-3). One package has two halves. A
**buyer verifier** (default export) challenges a seller. It checks the seller's Intel TDX
attestation before it routes paid requests. An embedded **seller prover** (`prover` export,
loaded with `--verifiers antseed-verifier`) answers those challenges before provider
matching and payment.

```ts
import verifier, { prover } from '@antseed/antseed-verifier'
// verifier → default export (type:'verifier', buyer half)
// prover   → named export   (type:'prover',  seller half)
```

It attests a menu of independent **capabilities**. Each capability is one claim, namespaced
`antseed-verifier:<capability>`. The seller offers only the capabilities that its infrastructure
supports. The buyer's verdict gates on two capabilities and reports the others for policy.
Provider differences are config only (generic `configfs` or `http` collectors). The SDK carries
no provider-specific hosts or schemas, and it is self-contained (no peer dependencies).

## Capabilities

| Capability | Proves | Verdict |
|---|---|---|
| `seller-node-tee-genuine` | the seller **node** runs an approved seller build in a genuine Intel TDX enclave (DCAP: PCK chain to Intel's root, acceptable TCB, TD10, debug off; MRTD + RTMR0-2 are an approved dstack OS, or a local lite check of the seller's `vmConfig` and `rawEventLog` returns an approved OS image hash; and the app compose, authenticated by the compose hash replayed from the event log, runs an approved Antseed TEE seller image under the rules in `src/dstack-app-compose.ts`). The quote binds to this nonce + peerId + the buyer's encrypted connection. A passing node also reports `seller-node-upstreams`: the https origins its config sends prompts to. | **required** |
| `seller-bound` | the seller's identity key signs the whole evidence bundle for this fresh nonce (the signer recovers to peerId) | **required** |
| `seller-provider-tee-genuine` | the downstream inference **provider's** TEE is genuine TDX. It is also round-bound when the seller declares a `report_data` scheme. With a passing seller node, it also requires that provider to be where the node sends prompts: the measured config names one upstream origin, and the node's prover (0.1.6 or later) reports fetching the quote from it, without following redirects | informational |
| `seller-provider-gpu-cc` | the provider's GPUs run NVIDIA Confidential Computing (NVIDIA NRAS verifies it, nonce-bound) | informational |
| `seller-provider-measured-image` | the provider quote's MRTD/RTMR match a buyer allow-list | informational |
| `seller-provider-claims` | named provider claims against a frozen SDK menu. Each claim is `asserted` (self-vouched) or `tdx-quote` (TEE-attested) | informational |
| `seller-node-upstream-policy` | for each service the caller names, every upstream route the seller node's measured config allows (fallbacks, the upstream model name, path rewrites and the injected body included) is one the caller's policy lists. Verify only: the seller produces no evidence for it and it is not offered to the seller. Present when the caller passes `VerifyContext.upstreamPolicy`, or when required via `ANTSEED_VERIFIER_REQUIRED_CAPS` (then a failed `no-policy` claim without a policy) | informational (not a required capability by default) |

The two required capabilities together prove one thing: *a genuine Intel TDX seller node,
minted fresh this round and cryptographically tied to the seller's marketplace identity.*

## Params

The **prover** (seller) reads its config from the environment, never from buyer-supplied values:

| Variable | Purpose |
|---|---|
| `ANTSEED_TEE_PEER_ID` | the seller's peer id (EVM address, no `0x`) |
| `ANTSEED_VERIFIER_SIGNING_KEY` | seller identity key (hex) for `seller-bound`. Disabled if its address ≠ peerId |
| `ANTSEED_VERIFIER_NODE_TEE` | node quote source: `configfs` (default, bare-metal/GCP TDX), `dstack` (Phala and other dstack CVMs), `confidential-space` (a Google Confidential Space attestation token instead of a quote), or `http` |
| `ANTSEED_VERIFIER_DSTACK_SOCKET` | override the dstack guest-agent socket path (default `/var/run/dstack.sock`) |
| `ANTSEED_VERIFIER_PROVIDER_ADAPTER` | in-process provider adapter id (`chutes`, `aci`). It fetches provider evidence directly, no shim. See [CHUTES.md](./CHUTES.md) or [REDPILL.md](./REDPILL.md) |
| `ANTSEED_VERIFIER_PROVIDER_ACI_URL` | ACI adapter attestation URL, allowed as a literal TEE seller setting. Falls back to the legacy `ACI_ATTESTATION_URL` |
| `ANTSEED_VERIFIER_PROVIDER_EVIDENCE_URL` | generic provider evidence route (`{nonce}` → hex nonce). The manual alternative to an adapter |
| `ANTSEED_VERIFIER_PROVIDER_TEE_FIELD` | JSON field with the base64 provider quote (default `quote`) |
| `ANTSEED_VERIFIER_PROVIDER_GPU_FIELD` | JSON field with per-GPU NVIDIA CC evidence → enables `seller-provider-gpu-cc` |
| `ANTSEED_VERIFIER_PROVIDER_CLAIMS_FIELD` | JSON field with the base64 claims doc → enables `seller-provider-claims` |
| `ANTSEED_VERIFIER_PROVIDER_BINDING_SCHEME` | frozen `report_data` scheme the provider quote uses (`antseed-rd-v1` \| `nonce-pubkey-sha256-v1`) |
| `ANTSEED_VERIFIER_PROVIDER_BINDING_PUBKEY_FIELD` | JSON field with the provider's base64 E2E pubkey (the scheme's ingredient) |

The **buyer** needs no special hardware. Optional policy knobs:

| Variable | Purpose |
|---|---|
| `ANTSEED_VERIFIER_REQUIRED_CAPS` | comma-separated capabilities that gate the overall `ok` (default `seller-node-tee-genuine,seller-bound`). For example, a provenance buyer sets `seller-provider-tee-genuine,seller-bound` to require the downstream provider's TEE |
| `ANTSEED_VERIFIER_CS_JWKS_URL` | buyer: override Google's Confidential Space token signing keys URL |
| `ANTSEED_VERIFIER_NODE_BUILDS` | buyer: extra approved dstack OS releases, OS image hashes and seller images, JSON `{ "os": [{ name, mrtd, rtmr0, rtmr1, rtmr2 }], "osImages": [{ name, hash }], "images": [{ version, digest }] }` (inline or `@/path/to/file.json`), added to the built-in lists. `osImages` hashes are 64 lowercase hex |
| `ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY` | approved-measurement allow-list (inline JSON or `@/path.json`) for `measured-image` |
| `ANTSEED_VERIFIER_STRICT_TCB` | `true` requires TCB exactly `UpToDate` (default also accepts `SWHardeningNeeded`) |
| `ANTSEED_VERIFIER_NRAS_URL` / `_NRAS_JWKS_URL` | override NVIDIA NRAS endpoints for `gpu-cc` |

### Upstream policy (`VerifyContext.upstreamPolicy`)

A caller can pass the upstream routes it allows for each of one seller's services. It is a verify
input, not an env variable, because it names that seller's own service ids:

```ts
await verifier.verify({
  ...ctx,
  upstreamPolicy: {
    version: 1,
    id: '<64 lowercase hex, chosen by the caller>',
    services: {
      'kimi-k3': [
        { baseUrl: 'https://upstream.example/v1', upstreamModel: 'vendor/kimi-k3' },
        { baseUrl: 'https://backup.example/api', upstreamModel: 'kimi-k3:vendor_flag=false' },
      ],
    },
  },
})
```

A route has `baseUrl` (required; https, no credentials, query or fragment; compared after normalization:
lowercase host, no default port, no trailing `/`, path included), `upstreamModel` (compared exactly
after trimming), and optionally `allowBodyInject` (the `OPENAI_BODY_INJECT_JSON` objects allowed,
each compared whole) and `pathRewrite` (the exact rewrite map allowed). Absent, they allow none.
A service passes when the measured config serves it and **every** route it can take, fallbacks
included, matches one allowed route. Routes that require the upstream to attest itself are not part
of version 1: a route with any other key (such as `provider`), or without `baseUrl`, makes the
policy invalid.

Limits: `version` 1; `id` 64 lowercase hex; 1 to 512 services; service ids 1 to 64 printable
ASCII characters, not all spaces, no two equal after trimming and lowercasing; 1 to 16 routes per
service, with no holes in a list; `baseUrl` 9 to 2048 characters; `upstreamModel` 1 to 256,
well-formed Unicode; at most 8 body injects of 4096 bytes each as compact JSON, plain JSON data at
most 32 levels deep; at most 16 path rewrites with keys and values of 1 to 512 characters; no
unknown keys; 256 KiB in all (262,144 UTF-8 bytes, counting every string above and each body
inject's compact JSON). The verifier reads the policy once, when `verify` is called.

Claims, each detail one ASCII line of at most 900 characters:

- Summary `antseed-verifier:seller-node-upstream-policy`, present exactly once whenever a policy is
  passed. Evaluated: `ok` when no requested service failed, detail
  `v1 policy=<id> config=<sha256 of the seller config> inject=<sha256 of OPENAI_BODY_INJECT_JSON|none> pass=<n> fail=<m>`.
  Not evaluated: `ok: false`, no sub-claims, detail `v1 policy=<id|invalid> error=<code>: <text>`,
  with `invalid-policy`, `too-many-services` or `node-not-verified` (the seller node claim did not
  pass this round, including a round that ended before any evidence was checked). No detail
  repeats a policy base URL, or a seller base URL the check rejects, either of which may hold a password.
  A buyer that adds `seller-node-upstream-policy` to `ANTSEED_VERIFIER_REQUIRED_CAPS` but passes no policy gets
  this summary alone, `ok: false`, with detail `v1 policy=none error=no-policy: ...`, so the verdict's `ok` fails with a reason.
- When evaluated, the summary is followed by one sub-claim per requested service, `antseed-verifier:seller-node-upstream-policy/<service id, trimmed and lowercased>`:
  `pass routes=<k>`, or `fail <code>: <text>` with one of these codes:

| Code | Meaning |
|---|---|
| `not-served` | the measured config has no enabled service with this id |
| `route-not-allowed` | a route sends a model name to a base URL the policy does not list |
| `path-rewrite` | a route rewrites paths other than the policy lists, or its rewrite cannot be read |
| `body-inject` | `OPENAI_BODY_INJECT_JSON` is set and the route does not allow that exact object |
| `body-inject-model` | the body inject sets `model` or `service`, which replaces the upstream model; never allowed |
| `body-inject-invalid` | `OPENAI_BODY_INJECT_JSON` is not a JSON object, or has a `__proto__` key at any depth |
| `base-url` | a route's base URL is not a plain https base URL (the detail never repeats it, as it may hold a password or a token) |
| `ambiguous-service` | two services of the measured config differ only by case or spaces, in one provider, or across providers that announce the id under two spellings |
| `unsupported-plugin` | the service is served by a plugin the policy does not cover (the video plugins) |
| `unsupported-image` | the seller image is not one the policy counts for (below) |
| `unsupported-config` | the config cannot be modelled (for example a service id with a comma) |

The check models what a seller image does with its config, so it counts only for images built by
the publish workflow at or after `UPSTREAM_POLICY_IMAGES_BUILT_AFTER`, dated by a build record
verified in the same round. That floor is not set yet: no released image counts, and every
requested service fails `unsupported-image`. An image approved only by a listed digest never counts.

`seller-node-tee-genuine` runs only on a real Intel TDX VM. `configfs` mints via
`/sys/kernel/config/tsm/report` (needs root). `dstack` mints via the guest-agent socket
(Phala and other dstack CVMs, where configfs-tsm is absent). Both bind the same `antseed-rd-v1`
report_data, so the buyer verifies them identically. The OS check is local: the measurement table
(`APPROVED_DSTACK_OS` / `os`) still matches MRTD and RTMR0–2 exactly, so existing sellers keep
passing with no extra service. When the table misses, the buyer runs a local lite check of the
seller's GetQuote `vmConfig` and `rawEventLog` against the quote's already-verified measurements
and accepts the returned `osImageHash` if it is in `APPROVED_OS_IMAGES` / `osImages`. `eventLog`
stays the RTMR3 events so older buyers are unaffected. The lite path needs an updated seller image
that sends those fields.

## Appendix: provider adapters

An **in-process adapter** bridges a provider whose evidence API does not match the generic route
(auth, a different response shape). Select the adapter with `ANTSEED_VERIFIER_PROVIDER_ADAPTER`.
There is no separate process. The SDK core stays provider-neutral. Each adapter is an isolated
module that loads lazily. Two adapters are available:

```bash
export ANTSEED_VERIFIER_PROVIDER_ADAPTER=chutes   # + CHUTES_API_KEY, CHUTES_CHUTE
export ANTSEED_VERIFIER_PROVIDER_ADAPTER=aci      # + ANTSEED_VERIFIER_PROVIDER_ACI_URL (RedPill / dstack ACI)
```

The adapter fetches the provider's fresh, nonce-bound quote. It declares its frozen `report_data`
scheme (`nonce-pubkey-sha256-v1` for Chutes, `aci-keyset-v1` for ACI). The buyer verifies the
scheme unchanged. Full setup: [CHUTES.md](./CHUTES.md) · [REDPILL.md](./REDPILL.md) · [PHALA.md](./PHALA.md)
(run the seller node in a dstack TDX CVM).

---

License: GPL-3.0-only
