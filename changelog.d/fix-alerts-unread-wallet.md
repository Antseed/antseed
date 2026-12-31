### Fixed

- Gateway: credits alerts no longer count an unread wallet as empty or ask for money that is already in it.
  - They read a fresh balance. A low-credits alert waits while the wallet can't be read. An out-of-credits alert still goes out at once, without an amount if the balance can't be read (`suggested_topup_usd` is `null`).
  - An alert that opened without an amount or a deposit address is followed by one more, with its own `id`, at the first check that has both.
  - `suggested_topup_usd` now covers the deposit fee and minimum. `available_usd`, `wallet_usd` and `funds_usd` can be `null`; the alerts guide says how a top-up script should handle that.
  - Undelivered credits alerts are retried after a gateway restart, with the same `id`. A retry that asks for money carries the current amount.
