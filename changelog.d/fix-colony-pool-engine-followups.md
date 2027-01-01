### Added

- provider-colony-pool: `antseed-pool-worker --compute-windows` serves only within configured local-time
  windows. New work, the pool's checks included, is refused the moment a window ends, and work still in
  flight is aborted 2 minutes after it.

### Fixed

- provider-colony-pool: the drain runs from when a compute window ends, even when the worker notices that late,
  and paid answers it cuts off don't count against the buyer's channel.
