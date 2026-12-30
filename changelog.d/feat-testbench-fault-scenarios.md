### Added

- buyer-core and Node: fail points for testing. The payment path names the places between two steps that must both happen (around a channel store write, a reserve, top-up, settle or close transaction, a NeedAuth, a SpendingAuth) and exports them as `@antseed/buyer-core/failpoints`. Nothing Antseed ships installs a handler for them, and without one a point does nothing and adds no wait: no setting or environment variable turns one on. The worktree testbench installs a handler from outside to crash a node at a chosen point (`e2e/testbench/README.md`, Fail points).
