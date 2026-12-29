### Fixed

- Node: adaptive routing no longer takes a seller's own reported speed or first-token time as-is for a seller the buyer has not measured. A reported speed counts as at most twice the network's typical speed, and a reported first-token time as at least half of it, as the reported success rate already was capped. This limits how much optimistic timing reports can improve a seller's ranking before the buyer has its own measurements.
