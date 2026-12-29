### Fixed

- Desktop: chat runs a read-only git command without asking only when every pipe stage is read-only. A git command piped into another program, redirected to a file, run with an env prefix, `--output` or `--ext-diff` (however it is quoted), a `git config` that changes config, or a `git branch` or `git remote` that creates, deletes or changes a branch or remote now asks first. A plain `git config <key>` read no longer asks, and quoted format strings and patterns, such as `git log --format='%h %s' | head` or `grep 'a|b'`, read without asking.
- Desktop: a saved "always allow git changes" covers only a git command on its own. A git command piped into, chained with or redirected to something else always asks.
