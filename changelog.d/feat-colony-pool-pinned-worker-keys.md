### Added

- Node and CLI: a buyer can pin a colony pool's workers by address or encryption key, per pool
  seller (`buyer.colonyPoolPins`, `colonyPoolPins` in the SDK). Requests to a pinned seller are
  encrypted to a pinned worker or not sent, also when the seller stops announcing its pool.
  With pins set, `buyer start` fails on a taken port instead of reusing the buyer on it, and
  the gateway, tunnel, system proxy and tool wrappers use a running buyer only when it confirms
  it loaded the same pins.

### Changed

- CLI: a config file that is not valid JSON is an error. It was replaced by the defaults with a warning.
