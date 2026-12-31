### Added

- Contracts: the pool power cap policy (AIP-8) is deployed on Base mainnet. M006 deployed `AntseedPoolPowerCapPolicy` with a share of 10,000, which caps nothing, and the protocol Safe as its owner.
  - No reward weight changes until the Safe sets the policy on usage accounting and then sets the announced share, which applies from the next epoch.
