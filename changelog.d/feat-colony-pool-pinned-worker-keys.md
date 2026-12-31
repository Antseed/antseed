### Added

- Node and CLI: a buyer can pin a colony pool's workers by address or encryption key, per pool
  seller (`buyer.colonyPoolPins`, `colonyPoolPins` in the SDK). Requests to a pinned seller are
  encrypted to a pinned worker or not sent, also when the seller stops announcing its pool.
  With pins set, only `buyer start` runs, and it fails on a taken port instead of reusing the
  buyer on it. The gateway, tunnel, system proxy, tool wrappers, `apps connect` and
  `verifier run` refuse to run, since they can't check the pins of a buyer on a port.

### Changed

- CLI: a config file that is not valid JSON is an error. It was replaced by the defaults with a warning.
