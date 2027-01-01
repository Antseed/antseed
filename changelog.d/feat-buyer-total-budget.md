### Added

- buyer-core, Node and CLI: `payments.maxTotalBudgetUsdc` caps what all payment channels of a buyer wallet may cost in total, across sellers, replaced channels and restarts. It is off by default.
  - An open channel counts with its whole reserve, and a closed one with what it settled on-chain. A close counts once its block is final, which takes about 20 minutes on Base. The buyer refuses to sign a reserve, a top-up or a spend past the cap (`buyer-budget-too-low`). A channel that can't go on because of that stays open until it is closed.
  - With the cap set, the buyer signs no reserve while it can't read its deposits, and refuses the `x-antseed-spending-auth` header (`invalid-spending-auth-header`).
  - A channel that an earlier version opened, or that was paid through `x-antseed-spending-auth`, may cost more than what is stored of it. Until every such channel is closed and the close is final, the buyer signs no new reserve or top-up (`buyer-budget-too-low`). Paying on it up to its reserve and closing it still work.
  - While it is set, only one buyer can run on a data directory. A second one is refused at start, also one without the cap (`buyer-reserve-misconfigured`): stop the first, or give the second a wallet and a `--data-dir` of its own. The cap counts one data directory: two buyers with the same wallet in two directories can each spend up to it. Only buyers of this version or later take part: before setting the cap on a wallet or data directory in use, stop and upgrade every buyer that runs on either, or use a new wallet with its own `--data-dir`. `antseed buyer status` and closing or withdrawing channels work as before.

### Fixed

- Node: adding two buyer identities at once with the same wallet, or the same name, now adds only the first.
- Node: a buyer identity added while the node stops is refused, and a start that fails in a `started` listener releases what it opened.
- Node: `AntseedNode.stop()` during `start()` now waits for what is starting and then releases it, and that `start()` rejects. It used to close the channel store while the start went on using it.
- buyer-core and Node: `BuyerPaymentManager.openOneOffChannel` refuses a plan whose opening reserve is above the price of the video.
