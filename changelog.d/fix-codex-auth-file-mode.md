### Fixed

- provider-openai-responses: refreshed Codex tokens are written to `auth.json` with mode 0600 (readable by the owner only) on systems with POSIX permissions, through a temporary file of each write's own, so two refreshes at once no longer share one. On Windows the file gets the access list of the auth directory.
