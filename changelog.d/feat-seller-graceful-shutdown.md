### Changed

- CLI and Node: stopping a seller, or restarting it from the seller dashboard, lets the requests it is serving finish instead of cutting them off.
  - It stops advertising, answers new requests, and ones still waiting on a payment, with 503 `seller_shutting_down`, and opens no new payment channel. Before it closes connections, it sends what is still buffered and then collects, for up to 5 more seconds and also when some requests did not finish, the final SpendingAuths, including ones waiting for a top-up that is mined within 5 seconds, and the final free-usage signatures.
  - A buyer that lets Antseed pick the seller retries a refused request with another one when there is one, but never a video request; a request pinned to one seller gets the refusal.
  - The wait is at most 60 seconds by default: set it with `antseed seller start --shutdown-drain-timeout-ms`, `ANTSEED_SHUTDOWN_DRAIN_TIMEOUT_MS` or the SDK's `shutdownDrainTimeoutMs`; `0` stops at once. A value that is not a whole number of milliseconds is refused at the start. Requests still running after it are cut off and not charged.
  - In a terminal, pressing Ctrl-C again, at least a second after the first, stops the seller at once. Give a service manager a longer stop timeout than the wait, with time left for cleanup.
  - Sellers in the TEE image stop as before, without this wait.

### Fixed

- CLI and Node: a seller gives back what a video create had reserved when a stop refuses the create or cuts it off, or the create never arrives. If the seller ends before that is done, it does so at its next start, for every video create that was not accepted, instead of up to 24 hours later.
