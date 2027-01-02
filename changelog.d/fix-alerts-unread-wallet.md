### Fixed

- Gateway: credits alerts no longer count an unread wallet as empty or ask for money that is already in it.
  - They read the balance anew for each check. A low-credits alert waits while the wallet can't be read. An out-of-credits alert still goes out at once, without an amount if the balance can't be read (`suggested_topup_usd` is `null`).
  - An alert that opened without an amount or a deposit address is followed by one more, with its own `id`, at the first check that has both.
  - `suggested_topup_usd` now covers the shortfall and deposit fee and brings the wallet, with any USDC already in it, up to the buyer's smallest deposit (rounded up to a cent unless the extra cent could stop the sweep at the credit limit). If you run the buyer yourself (`--no-buyer`), update it along with the gateway so alerts can name an amount. `available_usd`, `wallet_usd` and `funds_usd` can be `null`; the alerts guide says how a top-up script should handle that.
  - Undelivered credits alerts are retried after a gateway restart (at the next check), with the same `id`. A retry that asks for money carries the current amount.
