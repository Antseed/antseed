### Fixed

- Verifier: a question set pinned to OpenRouter's `google-vertex` provider builds again. OpenRouter reports that provider as `Google`, which the CLI took for a different provider, so every build failed and the model was not audited. `claude-on-aws`, `mancer` and `sakana`, whose reported names also differ from their tags, are recognised too.
