### Added

- provider-colony-pool: `antseed-pool-worker` can run a SHA-256-verified TensorFold binary as its local engine (`--tensorfold-binary`, `--tensorfold-sha256`, `--tensorfold-model`), reached only over an owner-only Unix socket in a private directory under the system temp directory, so Linux, CUDA and other non-Mac hosts can join a colony pool without an already-running local model server.
  - It defaults to `--ram-only`: refusing paid, channel-bound buyer requests until an operator opts in with `--allow-paid-channels`. A default (ram-only) TensorFold worker needs a matching zero-priced service on a pool explicitly started with `COLONY_POOL_ALLOW_FREE=true` to receive any work at all; opting into paid work with `--allow-paid-channels` does not need that.
  - `--compute-windows` serves only within configured local-time windows (a window ends by `24:00`; split an overnight one in two): new work is refused the moment a window ends, and work still in flight is aborted 2 minutes later unless another window opens first; a window starting waits for the engine to report ready before taking new work (`--tensorfold-binary`'s own readiness, or `--readiness-url` with `--base-url`). A TensorFold engine is readiness-gated the same way even without `--compute-windows`, and withdraws its services and shuts the worker down with a failure status if it exits on its own.
  - `--readiness-url <url>` gives a `--base-url` engine the same readiness gate `--tensorfold-binary` always has: a URL that must answer 2xx before taking new work, checked at startup and at every window's opening.

### Fixed

- provider-colony-pool: a pool keeps waiting to run a service's join check while the worker's slots are busy, so a service offered again during a long answer is no longer left unrouted.
- cli, provider-core: finding a tool on `PATH` now searches the current directory for an empty entry and passes over directories, as starting a program does.
