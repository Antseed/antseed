### Added

- CLI: `antseed verifier` audits run a signature check for Claude and GPT sellers: the seller's signed reasoning value
  is replayed to Anthropic or OpenAI with the auditor's own key, taken from a `verifier.upstreams` entry on the lab's
  official API. Recorded only; `verifier.signature: false` turns it off. Verifier compat 8.
