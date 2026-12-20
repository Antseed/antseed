# @antseed/provider-openai

Provide OpenAI-compatible API capacity on the Antseed P2P network (OpenAI, Together, OpenRouter, Venice, and similar).

> **Important:** Simply reselling raw API access without adding value may violate your API provider's terms of service. Antseed is designed for providers who build differentiated services on top of API access — for example, running inference inside a Trusted Execution Environment (TEE), packaging domain-specific skills or agents, fine-tuned models, or offering a managed product experience. Always review your API provider's usage policies before offering capacity on the network.

## Installation

The CLI installs the plugin when you add a provider that uses it (see Usage below).

## Usage

```bash
# Secrets go in env vars
export OPENAI_API_KEY=sk-...

# Everything else lives in config.json, set via the CLI
antseed config seller add-provider together --plugin openai --base-url https://api.together.ai
antseed config seller add-service together kimi-k2.5 \
  --upstream "moonshotai/Kimi-K2.5" \
  --input 0.5 --output 2.8 \
  --categories math,coding

antseed seller start
```

## Configuration

Only upstream authentication and runtime toggles go in env vars. Pricing, categories, upstream model mapping, and the list of announced services all live under `seller.providers.<name>.services[id]` in `~/.antseed/config.json` (see [Configuration](/docs/config)).

If you set `baseUrl` in `config.json`, you do not need to export `OPENAI_BASE_URL` separately. `antseed seller start` reads the provider block and passes `baseUrl` into the plugin runtime automatically.

### Secrets (env vars)

| Key | Required | Description |
|-----|----------|-------------|
| `OPENAI_API_KEY` | Yes | OpenAI-compatible upstream API key |

### Runtime toggles (env vars, optional)

| Key | Default | Description |
|-----|---------|-------------|
| `OPENAI_PROVIDER_FLAVOR` | `generic` | Special handling profile (`generic`, `openrouter`, `venice`). Venice is also detected from `baseUrl`. |
| `OPENAI_UPSTREAM_PROVIDER` | -- | Optional OpenRouter upstream provider selector |
| `OPENAI_EXTRA_HEADERS_JSON` | -- | Extra headers as JSON object |
| `OPENAI_BODY_INJECT_JSON` | -- | JSON object merged into request body |
| `OPENAI_STRIP_HEADER_PREFIXES` | -- | Comma-separated header prefixes to strip |

### Per-service config (config.json)

```bash
antseed config seller add-service together deepseek-v3.1 \
  --upstream "deepseek-ai/DeepSeek-V3.1" \
  --input 0.6 --output 1.7 --cached 0.06 \
  --categories chat,math,coding

antseed config seller add-service together kimi-k2.5 \
  --upstream "moonshotai/Kimi-K2.5" \
  --input 0.5 --output 2.8 \
  --categories math,coding
```

The CLI reads `seller.providers.<name>.services[id]` and turns it into the flat env keys (`ANTSEED_SERVICE_ALIAS_MAP_JSON`, `ANTSEED_SERVICE_IMAGE_EDIT_MODEL_MAP_JSON`, `ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON`, `ANTSEED_SERVICE_PRICING_JSON`, `ANTSEED_ALLOWED_SERVICES`) that this plugin's `configSchema` consumes internally. Categories are written directly onto `provider.serviceCategories` by the seller start path, not via env var. You should not set those env keys directly.

### Extra text protocols

Set `seller.providers.<name>.services[id].extraProtocols` to add `openai-responses` or `anthropic-messages` to a text service's default Chat Completions announcement.
For example: `{"extraProtocols": ["openai-responses", "anthropic-messages"]}`.
The upstream and all fallbacks must already support those APIs, including streaming; the relay does not translate protocols.

### Venice image editing

Venice's generation endpoint is OpenAI-compatible, but its image-edit endpoint is native. Pair each advertised generation service with a compatible Venice edit model explicitly:

```bash
export OPENAI_API_KEY=...

antseed config seller add-provider venice \
  --plugin openai \
  --base-url https://api.venice.ai/api

antseed config seller add-service venice grok-imagine-image-quality \
  --upstream grok-imagine-image-quality \
  --venice-edit-model grok-imagine-quality-edit \
  --input 0 --output 0 \
  --unit-billing-models '{"openai-images":{"version":1,"components":[{"unit":"output_images","priceUsd":0.06}]}}'
```

The shared image-unit price applies to both generation and edits without changing discovery metadata. The example price reflects Venice's catalog when written; check the current `type=image` and `type=inpaint` results from Venice's Models API before advertising prices.

The public service remains `grok-imagine-image-quality` for both generation and follow-up edits. For `POST /v1/images/edits`, the provider sends the multipart request to Venice's `/api/v1/image/edit` (or `/api/v1/image/multi-edit` when the request has several images, as repeated `image` or `image[]` parts, or a `quality` field), substitutes `grok-imagine-quality-edit`, and converts Venice's raw image response to the OpenAI Images `b64_json` shape. Explicit `response_format=url` and unsupported multipart fields are rejected locally instead of being silently dropped.

Only Venice services with `--venice-edit-model` advertise `inputs: ["text", "image"]`, and they add `image` and `moderation` to `supportedParameters` (buyers route edits automatically only to services that list `image`). Venice image services without that option advertise `inputs: ["text"]`, remain available for generation, and reject edits locally without calling an invalid upstream endpoint. The CLI stores the selected model as `imageEditModel` in the service's durable seller config; seller startup loads that field and passes it to the provider. Edit pairings must be configured per service; the provider never guesses compatibility from generation model names. Seller startup warns when an edit pairing has no explicit `openai-images` billing model.

### Text to speech

Services whose upstream model is a text-to-speech model (`tts-1`, `tts-1-hd`, `gpt-4o-mini-tts`, Venice `tts-…`) are advertised as `openai-audio-speech` and served on `POST /v1/audio/speech`, billed per character with `input_characters`:

```bash
antseed config seller add-service venice tts-kokoro \
  --unit-billing-models '{"openai-audio-speech":{"version":1,"components":[{"unit":"input_characters","priceUsd":0.0000035}]}}'
```

On Venice the provider reads each speech model's voices from `GET /api/v1/models?type=tts` at startup and announces them as `capabilities.speech`, unless the service config sets `capabilities.speech.voices`. The seller refuses a voice that is not listed. Body injection (`OPENAI_BODY_INJECT_JSON`) is not applied to speech requests.

### Reasoning efforts

When `antseed seller start` starts the provider, it reads the upstream's model list once, `GET {baseUrl}/v1/models` with the same key and extra headers the relay sends, minus the headers the relay strips (next to a rewritten chat path: `{"/v1/chat/completions":"/v3/chat/completions"}` reads `/v3/models`; an explicit `/v1/models` rewrite wins; a chat rewrite that does not end in `/chat/completions` reads nothing unless `/v1/models` is rewritten too). The listing's path must be a path on the base URL (`/...`, no query); otherwise nothing is requested. For each service that offers only Chat Completions or Responses (one list covers every format a service offers, so a service that also offers `anthropic-messages` is not filled) and whose upstream model entry lists its reasoning levels, it announces them as `capabilities.reasoningEfforts`, unless the service config sets a list. It recognises the entry by its shape: `capabilities.reasoning_effort`, `effort.supported_levels`, or Venice's `model_spec.capabilities.reasoningEffortOptions` (none when the entry's `supportsReasoningEffort` is false). On Venice only Chat Completions is filled, since its levels are for `reasoning_effort`: a service that also offers Responses is not.

`reasoning: true` is set when the listed levels include one other than `none` (on Venice, when the entry's `supportsReasoning` is true). No effort list is filled for a service with `reasoning: false` (its token limits still are, below), and a list with any label that breaks the label rule fills nothing. A filled list is exactly what the upstream publishes, so it may lack `none`. If the list can't be read within 10 seconds, answers with an error or is larger than 4 MiB, the capabilities stay as configured, the provider logs one line naming the host, and the seller starts normally. OpenRouter's catalogue is not read: it lists levels per model (`reasoning.supported_efforts`) but not per host, and the host that serves a request may accept others. The list describes the main upstream's model only, so nothing is filled for a service a fallback upstream may serve, or for any service when `OPENAI_BODY_INJECT_JSON` sets `model`. Nor is a service that offers a format whose effort field the injection sets (`reasoning_effort` on Chat Completions, `reasoning.effort` on Responses), Chat Completions when the injection turns Venice's thinking off (`venice_parameters.disable_thinking: true`), or Responses on a path other than the one next to the listing (`/v3/models` with `/v3/responses`).

### Token limits

The same read fills each text service's `capabilities.contextWindow` and `capabilities.maxOutputTokens`, unless the service config sets them. The window and output cap belong to the model, so they are filled whatever the service's `reasoning` setting or what the body injection sets for reasoning or thinking. The listing describes the deployment next to it, so a service is filled only when every format it offers is sent next to the listing: `/v1/chat/completions`, `/v1/responses` and `/v1/messages` with `/v1/models`, or the same rewritten prefix (`/v3/models` with `/v3/chat/completions` and `/v3/responses`). A service that also offers a format rewritten to another prefix (Chat Completions at `/v3/chat/completions`, Responses at `/beta/responses`) may reach another deployment with smaller limits, so it gets none filled. With an explicit `/v1/models` rewrite, the same holds for the formats next to that path. Only fields that name a limit without doubt are read:

- **generic:** the window from `context_length`, else `context_window`, else `max_model_len` (vLLM, SGLang). The output cap from `max_completion_tokens` (the Chat Completions field) and `max_output_tokens` (the Responses field): a listing that gives only one states the model's cap for every format. When it gives both, Chat Completions gets `max_completion_tokens`, Responses `max_output_tokens`, `anthropic-messages` the smaller, and a service offering several formats the smallest of theirs, so no format is announced a larger cap than its own field allows. A bare `max_tokens` is never read, since some servers use it for the whole window.
- **Venice:** the window from `model_spec.availableContextTokens`, else `context_length`; the output cap from `model_spec.maxCompletionTokens`, the one cap Venice lists for the model.
- **OpenRouter:** nothing, whatever `OPENAI_PROVIDER_FLAVOR` says when the base URL is on `openrouter.ai`. Its catalogue gives each model's largest window across its hosts, and the host that serves a request can enforce a smaller one.

Nothing is filled for a service a fallback upstream may serve (it may have a smaller window), when `OPENAI_BODY_INJECT_JSON` sets `model`, or when there is no listing to read. When the injection sets an output cap of a format the service offers (`max_completion_tokens` or `max_tokens` on Chat Completions, `max_output_tokens` on Responses, `max_tokens` on Messages), the relay replaces the buyer's cap with it, so only the window is filled; a `maxOutputTokens` you configure is still announced. Only positive whole numbers up to 1,000,000,000 are announced, and the two limits must fit each other: an output cap larger than the model's window or the service's (configured or read) is left out, and so is a window smaller than a configured `maxOutputTokens`. A configured `contextWindow` can cap a model below its full window.

## How It Works

Uses `BaseProvider` and `StaticTokenProvider` from `@antseed/provider-core` to relay requests to OpenAI-compatible APIs with `Authorization: Bearer` authentication. Venice image edits use a provider-local native endpoint adapter while preserving the same Antseed request, routing, metering, and payment flow.
