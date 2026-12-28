### Fixed

- Node: adaptive routing no longer takes a seller's own reported speed or first-token time as-is for a seller the buyer has not measured. A reported speed counts as at most twice the network's typical speed, and a reported first-token time as at least half of it, as the reported success rate already was capped. A seller announcing inflated figures no longer wins a buyer's first requests on its report alone.
