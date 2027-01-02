### Changed

- CLI and Node: stopping a seller, or restarting it from the seller dashboard, lets the requests it is serving finish instead of cutting them off.
  - It stops advertising, answers new requests, and ones still waiting on a payment, with 503 `seller_shutting_down`, and opens no new payment channel. Before it closes connections, it sends what is still buffered and gives buyers up to 5 more seconds to sign the final SpendingAuths, also when some requests did not finish.
  - A buyer that lets Antseed pick the seller retries a refused request with another one when there is one, but never a video request; a request pinned to one seller gets the refusal.
  - The wait is at most 60 seconds by default: set it with `antseed seller start --shutdown-drain-timeout-ms`, `ANTSEED_SHUTDOWN_DRAIN_TIMEOUT_MS` or the SDK's `shutdownDrainTimeoutMs`; `0` stops at once. A value that is not a whole number of milliseconds is refused at the start. Requests still running after it are cut off and not charged. Give a service manager a longer stop timeout than the wait, with time left for cleanup.
  - Sellers in the TEE image stop as before, without this wait.

### Fixed

- CLI and Node: a stopping seller closes the channel of a video create that it refuses or cuts off, or that never arrived, so the buyer gets its reserve back.
- CLI and Node: a stopping seller no longer acknowledges a free-usage signature that its last flush would not record.
