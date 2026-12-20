# @antseed/provider-local-llm

Provide local LLM capacity on the Antseed P2P network. Works with Ollama, llama.cpp, and any OpenAI-compatible local server.

## Installation

The CLI installs the plugin when you add a provider that uses it:

```bash
antseed config seller add-provider local-llm --plugin local-llm
```

## Usage

```bash
# Configure once
antseed config seller add-service local-llm llama3.2:3b \
  --input 0 --output 0 \
  --categories chat,fast,free
antseed seller settings set --max-buyers 1

# With Ollama (default)
antseed seller start

# With a custom endpoint
export LOCAL_LLM_BASE_URL=http://localhost:8080
antseed seller start
```

## Configuration

| Key | Type | Required | Default | Description |
|-----|------|----------|---------|-------------|
| `LOCAL_LLM_BASE_URL` | string | No | `http://localhost:11434` | Local LLM server URL |
| `LOCAL_LLM_API_KEY` | secret | No | -- | Optional API key for local server |
| `ANTSEED_INPUT_USD_PER_MILLION` | number | No | 0 | Input token price (USD per 1M) |
| `ANTSEED_OUTPUT_USD_PER_MILLION` | number | No | 0 | Output token price (USD per 1M) |
| `ANTSEED_SERVICE_PRICING_JSON` | string | No | -- | Per-service pricing as JSON |
| `ANTSEED_MAX_CONCURRENCY` | number | No | 1 | Max concurrent requests |
| `ANTSEED_ALLOWED_SERVICES` | string[] | No | -- | Comma-separated service allowlist |

### Reasoning efforts

When `antseed seller start` starts the provider, it asks the local server which reasoning efforts each service's model accepts and announces them as `capabilities.reasoningEfforts`, unless the service config sets a list. It recognises the server by its answer:

- **llama.cpp server:** `GET /props?model=<model>&autoload=false` (it never loads a model to answer). The levels are `chat_template_caps.reasoning_effort_levels` minus `reasoning_effort_rejected`.
- **Ollama:** `POST /api/show` with the model. The levels are the named levels in `thinking.values`. A model with only on/off values (`true`, `false`) gets nothing.

`reasoning: true` is set when the server says the model reasons. No effort list is filled for a service with `reasoning: false` (its window still is, below), and a list with any label that breaks the label rule fills nothing. A filled list is exactly what the server publishes, so it may lack `none`. It asks about four models at a time, each call waits at most 10 seconds, and the whole read ends after 30 seconds, so a server that does not answer holds the start for at most 30 seconds. If the server answers with an error or more than 4 MiB, or not at all, the services without an answer keep their configured capabilities, the provider logs one line naming the host, and the seller starts normally. A server that has neither endpoint (it answers both with 404 or 405, as vLLM and SGLang do) publishes no levels: no effort list is filled and nothing is logged.

### Token limits

The same answers fill each service's `capabilities.contextWindow`, unless the service config sets one, also for a service with `reasoning: false`:

- **llama.cpp server:** `default_generation_settings.n_ctx` from `/props`, the context of the slot a request runs in.
- **Ollama:** only a `num_ctx` the model's parameters set (`PARAMETER num_ctx` in its Modelfile; the last one wins). Without one, Ollama runs the model with its own default context, so nothing is filled, whatever length the model was trained for. Ollama runs a `num_ctx` larger than the trained length at the trained length, so the window is the smaller of `num_ctx` and the trained length in `/api/show`'s `model_info` (`<arch>.context_length`; the smallest when it lists several), or `num_ctx` as written when `model_info` gives none.
- **vLLM, SGLang:** these publish neither endpoint above, so for them, and only when both answer 404 or 405 for a model whose limits are unset, the provider makes one extra request at start: `GET /v1/models`, once for the whole server, within the same 30 seconds. Each such model's `context_length`, `context_window` or `max_model_len` fills the window, and `max_completion_tokens` or `max_output_tokens` the output cap; when the listing gives both and they differ, a service gets the one of its format (`max_completion_tokens` for Chat Completions, `max_output_tokens` for Responses), or the smaller when it offers both. The listing never fills a model whose `/props` or `/api/show` failed instead, and it is never read on an OpenRouter base URL, whose catalogue gives each model's largest window across its hosts. A missing listing (404 or 405) is not logged; one that fails otherwise is logged as `/v1/models (read for token limits, …)`.

Only positive whole numbers up to 1,000,000,000 are announced, and the two limits must fit each other: an output cap larger than the model's window or the service's is left out, and so is a window smaller than a configured `maxOutputTokens`. Set `contextWindow` yourself when the server runs with a context it does not publish.

## How It Works

Relays requests to a local LLM server. Pricing defaults to 0 (free) since you're running your own hardware. The CLI sets the plugin's concurrency from `seller.maxConcurrentBuyers`, which defaults to 50, so lower it with `antseed seller settings set --max-buyers 1` (or another number your hardware can handle) to avoid overloading local inference. The plugin's own default of 1 applies only when you load it outside the CLI.
