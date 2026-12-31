### Fixed

- CLI: `antseed verifier run` confirms a waiting `DIFF` also when the seller offers the model under another spelling, such as `gpt-6-2-astra` for `gpt-6.2-astra`. Before, the second auditor skipped that seller, and the first auditor's results for the whole model waited with it.
