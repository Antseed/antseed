### Fixed

- provider-colony-pool: a pool keeps waiting to run a service's join check while the worker's slots are busy, so a service offered again during a long answer is no longer left unrouted.
