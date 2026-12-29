### Fixed

- api-adapter: Usage that reports `input_tokens` with `prompt_tokens_details.cached_tokens` reads the cached tokens as part of the input, as in every other OpenAI shape, so they are no longer added on top of it. The verifier's reader of signed usage reads it the same way.
