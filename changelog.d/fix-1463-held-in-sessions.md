### Fixed

- CLI: money held by a payment channel the buyer gave up on is shown and can be taken back. Such a channel can stay open on-chain with its reserve locked, and no screen listed it.
  - The Gateway Console and `antseed buyer activity` list it until it is closed. In the console you can close it on chain and withdraw the reserve.
  - `antseed buyer channels request-close` and `withdraw` take the full id of a channel the local store does not have.
  - The balance of a key (`GET /v1/key`), which Antseed Desktop shows, and the console's authorized spend count what these channels signed.
