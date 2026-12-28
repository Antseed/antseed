### Fixed

- Gateway: credit alerts no longer count a wallet balance that can't be read as $0, so they no longer warn of low credits that are there, or ask a top-up script for funds already in the wallet.
  - With the wallet unread, the credits alone count: they can end an alert or keep out of credits open, but never start a low-credits alert. A due reminder waits until a reading shows the condition still holds.
  - An unread value, and every number that needs it, is `null` in the webhook data (`wallet_usd`, `funds_usd`, `suggested_topup_usd`, and `available_usd` with the credits unread) and left out of the message, which says what couldn't be read.
  - An out-of-credits alert sent without an amount is followed by one more, with the amount, at the first check that reads both balances and finds something to add. It is sent once, also across a restart.
