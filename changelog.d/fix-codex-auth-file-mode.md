### Fixed

- provider-openai-responses: refreshed Codex tokens are written to `auth.json` readable by the owner only, through a temporary file of each write's own, so two refreshes at once no longer share one.
