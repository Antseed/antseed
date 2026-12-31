### Added

- provider-colony-pool: `antseed-pool-worker --sealed-service <host:port>` relays requests to a sealed
  inference service that holds the decryption key, so the worker passes prompts and answers on without
  being able to read them. Free requests only. Pool buyers do not yet check the service's hardware
  evidence, so this alone does not make a pool private.
