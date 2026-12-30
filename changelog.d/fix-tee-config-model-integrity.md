### Changed

- TEE verifier (`@antseed/antseed-verifier`): a TEE seller node passes only when `OPENAI_BODY_INJECT_JSON` is unset, empty or the JSON object `{"venice_parameters":{"include_venice_system_prompt":false}}` (whitespace between its JSON tokens doesn't matter), on dstack and Google Confidential Space. Sellers that set another value need to remove it.
- TEE verifier (`@antseed/antseed-verifier`): the `sellerConfig` returned for a passing seller node now includes the path of each upstream address and the path rewrites the provider's plugin applies, beside the upstream model names. Only version numbers and common API words are shown in a path; any other part appears as `…`, because it may hold a key, and `baseUrl` is absent when the seller leaves it unset.
- TEE verifier (`@antseed/antseed-verifier`): the length limit of 262,144 now applies to that `sellerConfig` summary, in bytes, not to the seller's whole config, and a seller node whose summary is over it fails.
- Docs: the TEE pages now say that attestation covers the seller node, its config and its upstream hosts, and does not prove which model answers.
