### Fixed

- CLI: an app, the gateway and the desktop can tell a streamed answer that broke off from a whole one.
  - An answer that stops halfway, or whose connection is lost, is broken off instead of ending like a finished one.
  - The gateway and the system proxy pass on the `x-antseed-stream-error` and `x-antseed-stream-error-message` trailers of a streamed answer that failed, announced in the `Trailer` header. Before, only a direct client of the buyer proxy got them.
  - A stream that ends in an error is recorded by the gateway as failed, and a retry asks again instead of getting the same broken answer back.
  - An error with nothing in it, such as `{"error":null}` on its own, counts as an error everywhere. A normal event that says `"error":null` stays a normal event.
  - A seller that finishes an answer but holds the stream open until the timeout no longer gets credit for it.
