### Fixed

- Desktop: chat runs a read-only git command without asking only when every pipe stage is read-only. A git command piped into another program, redirected to a file, run with an env prefix, `--output` or `--ext-diff`, a `git config` that changes config, or a `git branch` or `git remote` that creates, deletes or changes a branch or remote now asks first. A plain `git config <key>` read no longer asks.
