### Fixed

- api-adapter and buyer-core: a usage report whose cached input count is larger than its prompt count (OpenAI `prompt_tokens` with `cached_tokens`, `input_tokens_details.cached_tokens` or `prompt_cache_hit_tokens`) now counts at most the prompt as cached, so fresh plus cached input always equals the input. The buyer also never prices more cached or fresh input than the input it counts, whatever usage an answer reports.
