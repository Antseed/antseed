### Fixed

- CLI: an app, the gateway and the system proxy can tell a streamed answer that broke off from a whole one.
  - A streamed answer that stops halfway, or whose connection is lost, is broken off instead of ending like a finished one. When the client was already told of the error in the stream, it ends normally, with the trailers below.
  - An empty `finish_reason` no longer counts as the end of an answer.
  - The gateway and the system proxy pass on the `x-antseed-stream-error` and `x-antseed-stream-error-message` trailers of a streamed answer that failed, announced in the `Trailer` header. Before, only a direct client of the buyer proxy got them. A reply that can't carry trailers, such as an HTTP/1.0 one, is broken off.
  - The gateway records a stream that failed as failed, and a retry asks again instead of getting the same broken answer back.
  - The system proxy no longer reports an empty answer as finished successfully. On its Responses and conversation routes it says that an answer ended once the answer is known to be whole, or passes on an error instead.
  - An error with nothing in it, such as `{"error":{}}`, or `{"error":null}` on its own, counts as an error everywhere. A normal event that says `"error":null` stays a normal event.
  - A Chat answer whose choice has the finish reason `error`, or an `error` of its own, counts as failed for the buyer too, as it already did for the seller. A Messages or Responses app that got such an answer translated is told of the error.
  - A seller that finishes an answer but holds the stream open until the timeout no longer gets credit for it.
