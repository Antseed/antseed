### Changed

- TEE verifier (`@antseed/antseed-verifier`): a TEE seller node passes only when `OPENAI_BODY_INJECT_JSON` is unset, empty or the JSON object `{"venice_parameters":{"include_venice_system_prompt":false}}` (whitespace between its JSON tokens doesn't matter), on dstack and Google Confidential Space. Sellers that set another value need to remove it.
