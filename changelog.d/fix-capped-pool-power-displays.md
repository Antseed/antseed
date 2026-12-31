### Fixed

- CLI: staking views show pool power as it counts under the pool power cap (AIP-8). Pool power, power share and your power are limited by the cap.
  - APR and new-stake estimates re-price the source epoch under the cap the stake will earn under, so a pool over the cap no longer shows the yield it had before it.
