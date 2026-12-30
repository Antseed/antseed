### Changed

- TEE verifier (`@antseed/antseed-verifier`): a TEE seller node passes only when `OPENAI_BODY_INJECT_JSON` is unset, empty or the JSON object `{"venice_parameters":{"include_venice_system_prompt":false}}` (whitespace between its JSON tokens doesn't matter), on dstack and Google Confidential Space. Sellers that set another value need to remove it.
- TEE verifier (`@antseed/antseed-verifier`): the `sellerConfig` returned for a passing seller node now includes the path of each upstream address and the configured `pathRewrite` maps, beside the upstream model names. A query string or fragment is shown only as `?…` or `#…`, and a provider on its plugin's default address has no `baseUrl`.
- TEE verifier (`@antseed/antseed-verifier`): the length limit of 262,144 now applies to that `sellerConfig` summary, in bytes, not to the seller's whole config, and a seller node whose summary is over it fails.
- Docs: the TEE pages now say that attestation covers the seller node, its config and its upstream hosts, and does not prove which model answers.
