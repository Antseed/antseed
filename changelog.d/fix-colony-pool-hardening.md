### Changed

- CLI and Node: Colony pools are recognized only when the network's `AntseedColonyPoolFactory` created them. Deploy a pool with `forge script script/DeployColonyPool.s.sol`.
- CLI: each Colony pool settlement's share of an epoch's ANTS follows the points the network recorded for it.
- CLI: a Colony pool channel holds unattributed USDC as one amount. When it holds again in a later reward epoch, the ANTS weight of the earlier one goes to the remainder recipient.
- Node: a worker payout link is signed only for a recognized Colony pool, over a digest built by the signer.

### Removed

- Node: breaking SDK changes for Colony pools. `COLONY_POOL_RUNTIME_CODE_HASHES` is replaced by `COLONY_POOL_FACTORIES`; `ColonyPoolClient.signPayoutAuthorization` requires a fourth argument, `{ evmChainId, factory }`; and `payoutDigest` is no longer part of `COLONY_POOL_ABI`.
- provider-colony-pool: requires `@antseed/node` 0.2.218 or later.
