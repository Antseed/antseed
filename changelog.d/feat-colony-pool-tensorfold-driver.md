### Added

- provider-colony-pool: `antseed-pool-worker` can run a SHA-256-verified TensorFold binary as its local engine (`--tensorfold-binary`, `--tensorfold-sha256`, `--tensorfold-model`), reached only over an owner-only Unix socket, so Linux, CUDA and other non-Mac hosts can join a colony pool without an already-running local model server.
  - It defaults to `--ram-only`: refusing paid, channel-bound buyer requests until an operator opts in with `--allow-paid-channels`.
  - `--compute-windows` serves only within configured local-time windows, draining in-flight work for 2 minutes once a window ends and waiting for the engine to report ready before taking new work once one starts.
