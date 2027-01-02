### Changed

- CLI and Node: Colony pools are recognized only when the network's `AntseedColonyPoolFactory` created them. Deploy a pool with `forge script script/DeployColonyPool.s.sol`.
- CLI: each Colony pool settlement's share of an epoch's ANTS follows the points the network recorded for it.
- CLI: a Colony pool's operator fee is fixed per reward epoch, and a higher fee applies after 7 days.
- Node: a worker payout link is signed only for a recognized Colony pool, over a digest built by the signer.

### Removed

- Node: breaking SDK changes for Colony pools. `COLONY_POOL_RUNTIME_CODE_HASHES` is replaced by `COLONY_POOL_FACTORIES`; `ColonyPoolClient.signPayoutAuthorization` requires a fourth argument, `{ evmChainId, factory }`; and `payoutDigest` is no longer part of `COLONY_POOL_ABI`.
- provider-colony-pool: requires `@antseed/node` 0.2.218 or later.
