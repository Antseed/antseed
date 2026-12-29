### Fixed

- CLI: an app, the gateway and the desktop can tell a streamed answer that broke off from a whole one.
  - An answer that stops halfway, or whose connection is lost, is broken off instead of ending like a finished one.
  - A stream that ends in an error is recorded by the gateway as failed, and a retry asks again instead of getting the same broken answer back.
  - A seller that finishes an answer but holds the stream open until the timeout no longer gets credit for it.
