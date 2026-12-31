### Fixed

- CLI: an app, the gateway and the desktop can tell a streamed answer that broke off from a whole one.
  - An answer that stops halfway, or whose connection is lost, is broken off instead of ending like a finished one. So is a streamed completion that ends with nothing in it but blank lines, comments or `ping` events, one whose seller only reports a failure in plain text, which no app reads as an error, one with more of the answer, or an error, after the event at which apps stop reading, and a Messages answer with a part in a `ping` event, which apps skip.
  - The gateway and the system proxy pass on the `x-antseed-stream-error` and `x-antseed-stream-error-message` trailers of a streamed answer that failed, announced in the `Trailer` header. Before, only a direct client of the buyer proxy got them.
  - A stream that ends in an error is recorded by the gateway as failed, and a retry asks again instead of getting the same broken answer back.
  - A translated answer that times out before its seller's last event ends with an error, not as a finished one. One with more text after its end keeps the text before it, however the seller splits the stream.
  - The gateway's request log says why an answer that a client asked for again could not be passed on, beside the status of the first request.
  - An error with nothing in it, such as `{"error":null}` on its own, counts as an error everywhere. A normal event that says `"error":null` stays a normal event.
  - A seller that finishes an answer but holds the stream open until the timeout no longer gets credit for it.
  - An HTTP/1.0 client, whose answer ends when the connection closes, gets a connection reset for one that broke off, or that a seller finished but held open until the timeout. It cannot get trailers, so the gateway and the system proxy tell it of a failure with an error event in place of the stream's end, unless the stream already has one.
  - The system proxy tells an app that an answer failed also when it fails after its last event. Before, the app got that event and a normal end.
  - A client that cannot read trailers can send `x-antseed-hold-stream-end: 1`: a streamed answer that fails or breaks off then ends with one error event, never with its last event or a dropped connection, also when the buyer translates it, or the seller sends it with another content type or reports the failure in plain text. An event whose JSON is cut or an error with nothing in it ends it the same way. The buyer sends such a client a comment every 30 seconds, so it does not give up on a silent stream. It needs this version of the buyer proxy.
  - A stream whose lines end in a bare CR is read like any other.
- Desktop: a chat reply that breaks off, or whose seller finishes the answer but holds the stream open until the timeout, ends with an error, not as a finished reply. The chat no longer sends the request again by itself, which could be charged twice.
