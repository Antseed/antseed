# Chutes

Use a Chutes chute as the inference provider. Start the seller with `--verifiers antseed-verifier`.
The Chutes adapter runs in-process (no separate shim). Select it with
`ANTSEED_VERIFIER_PROVIDER_ADAPTER=chutes`.

## Provider config

```bash
export ANTSEED_VERIFIER_PROVIDER_ADAPTER=chutes
export CHUTES_API_KEY=<chutes api key>
export ANTSEED_VERIFIER_PROVIDER_CHUTES_CHUTE=<chute id or model name>   # or a comma-separated list, tried in order
# export ANTSEED_VERIFIER_PROVIDER_CHUTES_API_BASE=https://api.chutes.ai   # override if needed
```

The older names `CHUTES_CHUTE` and `CHUTES_API_BASE` still work, but a TEE seller can set only the
`ANTSEED_VERIFIER_PROVIDER_` ones in the open. The API base must use https (plain http only for
localhost), without credentials, query or fragment.

A model name must belong to exactly one public confidential chute. Anyone can publish a chute under any
name, so when two share one, set the chute id.

The adapter adds the Bearer auth and joins the Chutes E2E-pubkey and evidence endpoints by instance.
When Chutes rate limits the chute-wide evidence, it asks up to three instances one by one. The
instance's VM image decides the `report_data` scheme:

- **From 1.6.0:** `chutes-workload-v1`. The quote commits to the nonce, the instance's ML-KEM-768 key,
  the workload (chute, launch config, image digest) and the GPU and NVSwitch evidence. The buyer also
  checks the attestation service's signature over the evidence.
- **Before 1.6.0:** `nonce-pubkey-sha256-v1`, which commits to the nonce and the key only. The built-in
  list approves none of these images; a buyer's own policy can.

The GPU and NVSwitch evidence travels once, inside the signed evidence (`responderAttestedBodyB64`).

Under both, GPU evidence is checked at NVIDIA with SHA-256(nonce_hex ‖ e2e_pubkey_b64) as its nonce.

## What a buyer's built-in list accepts

`seller-provider-measured-image` passes for an approved Chutes VM image only when all of these hold.
Its detail names the first one that doesn't.

- The quote was fetched from `https://api.chutes.ai`.
- It is bound by `chutes-workload-v1`, and `seller-provider-tee-genuine` passed in the same round,
  the attestation service's signature included.
- A verified seller node sends prompts only through the `chutes-e2ee` plugin. Any other plugin sends
  Chutes' API the prompt in plain text, before it reaches the confidential VM.
- `seller-provider-gpu-cc` passed in the same round.

`ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY` replaces the list and these terms. The Private (TEE) level still
needs the last two for any Chutes provider, which a buyer knows by its `chutes.ai` address or by the
`report_data` scheme of its quote.

## Chutes provider, normal (non-TEE) seller

The seller node does not run in a TEE, so it offers no node quote. Set the identity and the
provider config:

```bash
export ANTSEED_TEE_PEER_ID=<peer id, no 0x>
export ANTSEED_VERIFIER_SIGNING_KEY=<hex key; address == peer id>
# + provider config above
```

The seller proves `seller-provider-tee-genuine` and `seller-bound`. Buyers must require the
provider capability, because the default set requires a node TEE that a normal seller cannot give:

```bash
export ANTSEED_VERIFIER_REQUIRED_CAPS='seller-provider-tee-genuine,seller-bound'
```

## Chutes provider, TEE seller

The seller node runs in a TEE, so it also proves `seller-node-tee-genuine`. Add the node quote
source that matches the seller's TEE:

```bash
export ANTSEED_TEE_PEER_ID=<peer id, no 0x>
export ANTSEED_VERIFIER_SIGNING_KEY=<hex key; address == peer id>
export ANTSEED_VERIFIER_NODE_TEE=configfs   # bare-metal or GCP TDX; use dstack for Phala or dstack CVMs (see PHALA.md)
# + provider config above
```

The seller proves the full chain (node TEE, provider TEE, and seller-bound). Buyers attest with
`--require-verifier` and the default required capabilities.
