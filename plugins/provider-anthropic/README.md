# @antseed/provider-anthropic

Provide Anthropic API capacity on the Antseed P2P network using a commercial API key.

> **Important:** Simply reselling raw API access without adding value may violate your API provider's terms of service. Antseed is designed for providers who build differentiated services on top of API access — for example, running inference inside a Trusted Execution Environment (TEE), packaging domain-specific skills or agents, fine-tuned models, or offering a managed product experience. Always review your API provider's usage policies before offering capacity on the network.

## Installation

The CLI installs the plugin when you add a provider that uses it (see Usage below).

## Usage

```bash
# Secret lives in env
export ANTHROPIC_API_KEY=sk-ant-...

# Services, pricing, and categories live in config.json
antseed config seller add-provider anthropic --plugin anthropic
antseed config seller add-service anthropic claude-sonnet-4-5-20250929 \
  --input 3 --output 15 --cached 0.3 \
  --categories chat,coding

antseed seller start
```

## Configuration

Only the upstream API key goes in env. Services, pricing, categories, and upstream model mapping all live under `seller.providers.<name>.services[id]` in `~/.antseed/config.json`. See [Configuration](/docs/config) for the full shape.

| Key | Required | Description |
|-----|----------|-------------|
| `ANTHROPIC_API_KEY` | Yes | Anthropic API key |

Set pricing / services via the CLI:

```bash
antseed config seller add-service anthropic claude-sonnet-4-5-20250929 \
  --input 12 --output 18 --cached 6 \
  --categories coding,chat

antseed config seller add-service anthropic claude-opus-4-5 \
  --input 15 --output 75 \
  --categories reasoning,coding
```

### Reasoning efforts

When `antseed seller start` starts the provider, it reads Anthropic's Models API, `GET https://api.anthropic.com/v1/models` (up to 5 pages of 1000 models, until each service's model is found), with the same `x-api-key` and `anthropic-version` the relay sends. The listing names models by id, so a model those pages do not name, such as an alias (`claude-opus-4-5`), is looked up on its own with `GET /v1/models/{model}`, which resolves aliases, four at a time. For each service whose model entry has `capabilities.effort.supported: true`, it announces the levels whose `supported` is true (`low`, `medium`, `high`, `xhigh`, `max`) as `capabilities.reasoningEfforts`: the `output_config.effort` values the model takes. It does nothing for a service whose config sets a list.

`reasoning: true` is set when `capabilities.thinking.supported` is true. No effort list is filled for a service with `reasoning: false` (its token limits still are, below). If the listing or a lookup can't be read within 10 seconds, answers with an error or is larger than 4 MiB, the services without an answer keep their configured capabilities, the provider logs one line naming the host and endpoint, and the seller starts normally. Pages read before a failed page still fill their services, and nothing is looked up after a failed listing. The whole read ends after 30 seconds.

### Token limits

The same read fills each service's `capabilities.contextWindow` from its model entry's `max_input_tokens` and `capabilities.maxOutputTokens` from `max_tokens`, unless the service config sets them. An output cap larger than the model's window or the service's is left out, and so is a window smaller than a configured `maxOutputTokens`. No window is filled beside your own `maxPromptTokens`, since buyers size their prompts by the window: set `contextWindow` too if you want to announce both. No limit is filled beside a CLI from before metadata v21: it resets every filled value, or refuses to start, when two providers with one name fill different ones.

## How It Works

Uses `BaseProvider` and `StaticTokenProvider` from `@antseed/provider-core` to relay requests to `https://api.anthropic.com` with `x-api-key` authentication.
