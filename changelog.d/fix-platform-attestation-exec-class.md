### Fixed

- Node: verifying a sealed worker's platform evidence now tells executed files from read ones, so
  a file the reference lists only as read is refused when executed, and the reverse.
  - Each entry of a reference's `files` is now `[path, digest, executed]`. References with two-element
    entries have to be recorded again.
