### Added

- Peer metadata v21 (`@antseed/protocol`, `@antseed/node`, `@antseed/provider-core`, `@antseed/provider-local-llm`, `@antseed/provider-openai`, CLI): a service's `capabilities` may announce `maxPromptTokens`, the largest prompt the seller accepts (often far below `contextWindow` on a free or size-limited tier), and `quantization`, a lowercase label for the served weights such as `bf16`, `fp8` or `q4_k_m`. Both are optional hints, set in the service config or in `antseed seller setup`. When `quantization` is unset, the `local-llm` plugin fills it from Ollama and the `openai` plugin from the upstream's `/v1/models`, where they report one. With text endpoints rewritten to another prefix, set it yourself. Documents for older buyers keep the service and leave both fields out. Nothing routes on them yet. Docs: **Provide → Config**, protocol spec **Discovery**.
- Sellers (CLI): when providers that share a name read different capabilities from their upstreams at start, only the fields that differ go back to their configured values. Before, the whole entry did.

### Fixed

- `@antseed/provider-local-llm`: at seller start, a failed read of Ollama's `/api/show` is now logged also when the server answers `/props` with JSON that is not llama.cpp's. Before, the services stayed unfilled without a word.
