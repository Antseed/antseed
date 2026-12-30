### Changed

- TEE verifier (`@antseed/antseed-verifier`): a TEE seller node passes only when `OPENAI_BODY_INJECT_JSON` is unset or exactly `{"venice_parameters":{"include_venice_system_prompt":false}}`, on dstack and Google Confidential Space. Sellers that set another value need to remove it.
- TEE verifier (`@antseed/antseed-verifier`): the `sellerConfig` returned for a passing seller node now includes the path of each upstream address and the configured `pathRewrite` maps, beside the upstream model names. A query string or fragment is shown only as `?…` or `#…`.
- Docs: the TEE pages now say that attestation covers the seller node, its config and its upstream hosts, and does not prove which model answers.
