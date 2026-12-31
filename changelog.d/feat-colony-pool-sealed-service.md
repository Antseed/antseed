### Added

- provider-colony-pool: `antseed-pool-worker --sealed-service <host:port>` relays requests to a sealed
  inference service that holds the decryption key, so the worker passes prompts and answers on without
  being able to read them. The service must be on the worker's
  machine (reach another through an SSH tunnel). Free requests only. Pool buyers do not yet check the service's hardware
  evidence, so this alone does not make a pool private.

### Fixed

- provider-colony-pool: the pool checks a worker again after a failed join check, with backoff, instead of
  leaving the service unrouted until the worker reconnects.
