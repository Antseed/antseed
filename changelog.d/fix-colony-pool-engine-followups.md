### Fixed

- provider-colony-pool: fixes to `antseed-pool-worker`'s TensorFold engine and compute windows.
  - A worker that is killed, not only one that exits, no longer leaves its engine running and holding GPU memory.
  - A `/health` answer with a failing HTTP status no longer counts the engine as ready.
  - The 2 minutes of drain run from when a window ends, even when the worker notices that late.
  - Paid answers cut off by the drain no longer count against the buyer's channel as interrupted answers.
  - A worker that offers its services only after joining (`--ram-only`, or paused) no longer logs that it is serving nothing.
