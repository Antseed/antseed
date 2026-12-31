### Added

- buyer-core, Node and CLI: `payments.maxTotalBudgetUsdc` caps what all payment channels of a buyer wallet may cost in total, across sellers, replaced channels and restarts. It is off by default.
  - An open channel counts with its whole reserve, and a closed one with what it settled on-chain. A close counts once its block is final, which takes about 20 minutes on Base. The buyer refuses to sign a reserve, a top-up or a spend past the cap (`buyer-budget-too-low`).
  - With the cap set, the buyer signs no reserve while it can't read its deposits, and refuses the `x-antseed-spending-auth` header (`invalid-spending-auth-header`).
