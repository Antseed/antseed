### Fixed

- Node: a seller counts the estimated cost of paid requests still running on a payment channel against its reserve. A request that would take the channel's work in flight past the reserve gets a short `429 channel_reserve_in_flight` with `retry-after` instead of being served; the channel stays open. A request with nothing else in flight is admitted as before.
