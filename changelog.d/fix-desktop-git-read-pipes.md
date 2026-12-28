### Fixed

- Desktop: chat runs a read-only git command without asking only when every pipe stage is read-only. A git command piped into another program, redirected to a file, run with an env prefix, `--output` or `--ext-diff`, or a `git config` that changes config now asks first.
