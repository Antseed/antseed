### Added

- CLI: `antseed verifier` audits run a signature check for Claude and GPT sellers: the seller's signed reasoning value
  is replayed to Anthropic or OpenAI with the auditor's own key, taken from a `verifier.upstreams` entry on the lab's
  official API. GPT sellers are checked only when they offer the Responses API. Recorded only; verifier compat 8.
  `verifier.signature: false` with `--skip-version-check` leaves it out of a test run.
