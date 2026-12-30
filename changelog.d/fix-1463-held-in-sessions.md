### Fixed

- CLI and gateway-console: money held by a payment channel the buyer gave up on is shown and can be taken back. Such a channel can stay open on-chain with its reserve locked, and no screen listed it.
  - The Gateway Console and `antseed buyer activity` list it until it is closed. In the console you can close it and withdraw. What only a seller's own contract holds is shown apart from the locked total.
  - `antseed buyer channels request-close` and `withdraw` take the full id of a channel the local store does not have. Both use the channels contract the deposits contract accepts, also when another address is configured.
  - With `--identity <name>`, `request-close` and `withdraw` sign with a gateway workspace's wallet. The command the console copies includes it.
  - The console's authorized spend and Add funds balance count what these channels signed, and say "About" while the figure is not certain. The balance of a key (`GET /v1/key`), which Antseed Desktop shows, counts the same.
- Node: a batched chain read that an RPC refuses as too large (HTTP 413) is split and asked again instead of failing. It fails when even one call is refused.
