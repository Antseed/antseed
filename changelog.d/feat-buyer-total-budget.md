### Added

- buyer-core, Node and CLI: `payments.maxTotalBudgetUsdc` caps what all payment channels of a buyer wallet may cost in total, across sellers, replaced channels and restarts. It is off by default.
  - An open channel counts with its whole reserve, and a closed one with what it settled on-chain. A close counts once its block is final, which takes about 20 minutes on Base. The buyer refuses to sign a reserve, a top-up or a spend past the cap (`buyer-budget-too-low`).
  - With the cap set, the buyer also signs no reserve while it can't read its deposits.
  - Channels now record their Channels contract and chain, and only those of the current one count. Channels stored by an earlier release have no such record and always count.
- Development: the real-funds testbench profile (`pnpm testbench mainnet`, `mainnet-smoke`) sets this cap from `ANTSEED_TESTBENCH_MAINNET_MAX_RESERVE_USDC`, which until now limited each reserve step only. Each step is now half the cap, but at least 0.50 USDC while the cap has that much, which is what a seller built on the SDK asks for by default. With a cap of 1.00 or more, a second seller can be tried when the first one takes a reserve and fails.

### Fixed

- buyer-core, Node and CLI: after a switch to another Channels contract or chain, a buyer opens a new channel with a seller instead of signing its earlier channel again there. The earlier one is kept and used again after switching back. A channel stored by an earlier release is only paid on when a signature stored with it is for the current contract and chain.
- buyer-core, Node and web-sdk: two buyers on the same data directory or browser database but different Channels contracts or chains no longer overwrite each other's record of a channel. The second one fails before it sends anything.
- CLI: `antseed buyer channels close <channelId>` closes the channel named, or fails. It used to ask the seller to close whichever channel was in use with it.
- CLI and Node: `antseed buyer metering`, the active channel count of `antseed buyer status` and a seller's current usage leave out channels on another Channels contract or chain.
- buyer-core, Node and CLI: a channel id in an `x-antseed-spending-auth` header is the same channel in any hex case. It could be stored twice, and the CLI then called its full id ambiguous.
- buyer-core, Node and CLI: a channel opened with an `x-antseed-spending-auth` header is no longer dropped as never opened when the header claims a deadline in the past that isn't signed. A later header with a lower amount no longer lowers the spend stored for its channel.
- buyer-core, Node and CLI: when an opening `x-antseed-spending-auth` header names its reserve only as its `cumulativeAmount`, that reserve is recorded as the channel's reserve and no longer stored as spent. The buyer could sign the whole reserve when the seller asked for less.
