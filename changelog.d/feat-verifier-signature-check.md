### Added

- CLI: `antseed verifier` audits run a signature check for Claude, GPT and Gemini sellers: the seller's signed reasoning
  value is replayed to the model's maker with the auditor's own access. Claude and GPT use a `verifier.upstreams` entry on
  the official API; Gemini uses `verifier.geminiSignature` (an AI Studio key and a Vertex AI project). Recorded only,
  and GPT is never flagged, because OpenAI also rejects genuine values made on Azure or Amazon Bedrock; verifier compat 8. `verifier.signature: false` with `--skip-version-check` leaves it out of a test run.
