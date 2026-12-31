### Fixed

- Node: verifying a sealed worker's platform evidence now tells executed files from read ones, so
  a file the reference lists only as read is refused when executed, and the reverse.
  - Migration: each entry of a reference's `files` is now `[path, digest, executed]`, and a
    reference with a two-element entry is refused. Old entries can't be converted, since they don't
    say what was executed. Record them again from the `imaLog` of a boot you trust: `executed` is
    `true` for a line of PCR 12 and `false` for PCR 10, listing a pair logged under both twice. Keep
    only the path and digest pairs the old reference listed, unless you mean to approve more.
    The new reference also works with the earlier version, so it can be in place before upgrading.
    See "Recording a reference again" in `docs/protocol/colony-pool.md`.
