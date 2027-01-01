### Fixed

- CLI: when a seller answers 429, automatic routing asks the next healthy seller at once instead of waiting up to 4 seconds on the busy one. A conversation's later turns still wait for the seller that holds its prompt cache.
- Node and CLI: small chunks of an answer, such as its first tokens, are no longer held back by TCP (Nagle's algorithm) between buyer and seller or in `antseed seller forward`.
- protocol, node, provider-core and provider-openai-responses: an upstream 429 goes back at once, instead of after 7 seconds of retries, to a buyer that then asks another healthy seller. Pinned requests, a conversation's own seller, a model's only seller and older buyers keep those retries. The seller tells the buyer that it left them out, also when its backup upstreams fail or its own health check marks the model failing, so the buyer can ask it again. If a backup upstream refuses the request itself, the seller makes those retries first.
