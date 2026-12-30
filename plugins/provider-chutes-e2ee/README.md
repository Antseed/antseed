# @antseed/provider-chutes-e2ee

Sells confidential Chutes models with every prompt encrypted, inside the seller process, to a GPU instance whose hardware the seller has checked. Chutes' own API passes the encrypted bytes on and can't read them.

## Usage

```json
"chutes": {
  "plugin": "chutes-e2ee",
  "apiKeyEnv": "CHUTES_API_KEY",
  "defaults": { "inputUsdPerMillion": 1, "outputUsdPerMillion": 2 },
  "services": {
    "deepseek-v3.2": { "upstreamModel": "deepseek-ai/DeepSeek-V3.2-TEE" }
  }
}
```

Needs Node.js 24.7 or later, for its built-in ML-KEM.

## Configuration

- `CHUTES_API_KEY`: Chutes API key, required
- `CHUTES_BASE_URL`: optional, defaults to `https://api.chutes.ai`. It must use https (plain http only for localhost), without credentials, query or fragment.
- `ANTSEED_ALLOWED_SERVICES`: the services to sell, required
- `ANTSEED_SERVICE_ALIAS_MAP_JSON`: service → Chutes model name or chute UUID (`upstreamModel` in the seller config). Use the model name: an instance answers only to its chute's name, so a service mapped to a UUID must itself be named exactly as the chute.
- `CHUTES_E2EE_CHUTE_IDS_JSON`: optional, service or Chutes model name → chute UUID, for models not to look up by name. Anyone can publish a chute under any name, so when two public confidential chutes share one, the model is refused (`503`) until its chute is set here.
- `ANTSEED_INPUT_USD_PER_MILLION` (default `1`), `ANTSEED_OUTPUT_USD_PER_MILLION` (default `2`), `ANTSEED_CACHED_INPUT_USD_PER_MILLION`, `ANTSEED_SERVICE_PRICING_JSON`: prices
- `ANTSEED_SERVICE_CAPABILITIES_JSON`: optional capabilities to advertise
- `ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON`: optional, `openai-responses` or `anthropic-messages` for services whose chute serves them, besides `openai-chat-completions`
- `ANTSEED_MAX_CONCURRENCY`: optional, defaults to `10`

## What is checked

Before a prompt is encrypted to an instance, `@antseed/antseed-verifier` checks evidence made for a fresh nonce. All of these must hold:

- a genuine, current Intel TDX quote that is not in debug mode;
- an approved Chutes VM image, by its exact measurements (1.6.0, 1.6.1 or 1.6.2: the quotes of older images don't commit to what runs in the VM);
- a quote that commits to the instance's listed ML-KEM-768 key, the chute, its launch config, its image and its GPU evidence;
- the signature of the VM's attestation service;
- NVIDIA's confirmation that the GPUs run in confidential mode.

A result counts for 10 minutes, for that chute, instance, key and launch config only. The first request to a chute waits for these checks. An instance that fails is left alone for 30 seconds, or for 5 when Chutes or NVIDIA didn't answer. When Chutes rate limits the evidence of every instance, the `503` says in `Retry-After` when to try again.

There is no plain-text path: without a verified instance a request is answered `503`, and the plugin takes no fallback upstreams. Redirects are refused. Of the buyer's request, only the body (encrypted) and the path are sent; its headers are not. Only `POST` is served.

Of a streamed answer, only what the instance encrypted reaches the buyer, plus token counts, errors and the end marker, which Chutes sends unencrypted. A stream without any encrypted event fails as a whole, and one that breaks or stops early ends with an error event.

What Chutes still sees: the model, the instance, the path, whether the answer is streamed, message sizes and timing, and the token usage and errors that instances send unencrypted.

## Encryption

Each request uses ML-KEM-768, HKDF-SHA256 and ChaCha20-Poly1305 over gzipped JSON, as in [chutes-e2ee-transport](https://github.com/chutesai/chutes-e2ee-transport), with a one-time key for its answer and a single-use nonce from Chutes. When Chutes refuses the nonce, the request is encrypted again to a new session, once, before anything reaches the buyer.
