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
Collecting a provider's evidence is config only (generic `configfs` or `http` collectors, or an
adapter), and which providers are approved by default is data in `src/approved-providers.ts`. The SDK
is self-contained (no peer dependencies).

## Capabilities

| Capability | Proves | Verdict |
|---|---|---|
| `seller-node-tee-genuine` | the seller **node** runs an approved seller build in a genuine Intel TDX enclave (DCAP: PCK chain to Intel's root, acceptable TCB, TD10, debug off; MRTD + RTMR0-2 are an approved dstack OS, or a local lite check of the seller's `vmConfig` and `rawEventLog` returns an approved OS image hash; and the app compose, authenticated by the compose hash replayed from the event log, runs an approved Antseed TEE seller image under the rules in `src/dstack-app-compose.ts`). The quote binds to this nonce + peerId + the buyer's encrypted connection. A passing node also reports `seller-node-upstreams`: the https origins its config sends prompts to. | **required** |
| `seller-bound` | the seller's identity key signs the whole evidence bundle for this fresh nonce (the signer recovers to peerId) | **required** |
| `seller-provider-tee-genuine` | the downstream inference **provider's** TEE is genuine TDX. It is also round-bound when the seller declares a `report_data` scheme. With a passing seller node, it also requires that provider to be where the node sends prompts: the measured config names one upstream origin, and the node's prover (0.1.6 or later) reports fetching the quote from it, without following redirects | informational |
| `seller-provider-gpu-cc` | the provider's GPUs run NVIDIA Confidential Computing (NVIDIA NRAS verifies it, nonce-bound) | informational |
| `seller-provider-measured-image` | the provider quote's MRTD/RTMR match an allow-list: yours, or the built-in one (`src/approved-providers.ts`). The built-in list needs a round-bound quote from the provider's own origin, its base system (MRTD, RTMR1, RTMR2) and its public code: the boot log replays to RTMR3 and names the deployment file that the provider's GitHub workflow signed for a stable release. The seller's prover sends the log, the file and the signed record. See [the limits](#limits-of-the-built-in-provider-list) | informational |
| `seller-provider-code-proven` | one entry of that same list proves all of it in this round: a round-bound quote, the provider's own origin, its base system (MRTD, RTMR1, RTMR2) and its signed public code. The buyer computes it next to `seller-provider-measured-image`, which for your own list proves only what the entry pins. Same [limits](#limits-of-the-built-in-provider-list) | informational |
| `seller-provider-claims` | named provider claims against a frozen SDK menu. Each claim is `asserted` (self-vouched) or `tdx-quote` (TEE-attested) | informational |

The two required capabilities together prove one thing: *a genuine Intel TDX seller node,
minted fresh this round and cryptographically tied to the seller's marketplace identity.*

### Limits of the built-in provider list

Phala is the only provider on it. A `seller-provider-measured-image` or `seller-provider-code-proven` that passes because of the list has three limits:

- The check covers the copy (replica) of the provider's gateway that answered it. Prompts are tied to the provider's address (origin), not to that copy.
- The exact match with public GitHub code covers Phala's gateway, not the software on the model servers behind it.
- Settings the provider's operator passes in at runtime are not measured.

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
| `ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY` | approved-measurement allow-list (inline JSON or `@/path.json`) for `measured-image`, `{ "approvedMeasurements": [{ mrtd, rtmr0?, rtmr1?, rtmr2?, rtmr3?, origins?, provider?, code? }] }`. It replaces the built-in list, which also does not apply when `ANTSEED_VERIFIER_REQUIRED_CAPS` names `seller-provider-measured-image` or `seller-provider-code-proven`. An entry with `origins` counts only for a round-bound quote a verified seller node fetched from one of them. An entry with `code` also needs `origins`, and counts only when the provider runs that signed public code. See [a policy for `seller-provider-code-proven`](#a-policy-for-seller-provider-code-proven) |
| `ANTSEED_VERIFIER_STRICT_TCB` | `true` requires TCB exactly `UpToDate` (default also accepts `SWHardeningNeeded`) |
| `ANTSEED_VERIFIER_NRAS_URL` / `_NRAS_JWKS_URL` | override NVIDIA NRAS endpoints for `gpu-cc` |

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

### A policy for `seller-provider-code-proven`

To require the claim, set `ANTSEED_VERIFIER_REQUIRED_CAPS=seller-node-tee-genuine,seller-bound,seller-provider-code-proven`: the variable replaces the default, so name all three. Such a buyer also has to set its own policy, and one entry in it has to prove everything. Copy a reviewed entry from [`src/approved-providers.ts`](src/approved-providers.ts) whole: `mrtd`, `rtmr1`, `rtmr2`, `origins` and the complete `code` rule. Without any one of them the claim fails.

```json
{
  "approvedMeasurements": [
    {
      "provider": "Phala",
      "origins": ["https://inference.phala.com"],
      "mrtd": "<mrtd>",
      "rtmr1": "<rtmr1>",
      "rtmr2": "<rtmr2>",
      "code": {
        "kind": "signed-release",
        "repository": "<repository>",
        "signer": "<signer>",
        "predicateType": "<predicateType>",
        "file": "<file>",
        "builtAfter": "<builtAfter>"
      }
    }
  ]
}
```

`signer` is a regular expression: in JSON, write each of its backslashes twice (`\\.` for `\.`). Your copy doesn't follow later changes to the built-in list.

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
