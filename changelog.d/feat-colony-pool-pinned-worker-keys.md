### Added

- Node and CLI: a buyer can pin a colony pool's workers by address or encryption key, per pool
  seller (`buyer.colonyPoolPins`, `colonyPoolPins` in the SDK). Requests to a pinned seller are
  encrypted to a pinned worker or not sent, also when the seller stops announcing its pool.
- CLI: a config file that sets pins and is not valid JSON is an error, not replaced by the defaults.
