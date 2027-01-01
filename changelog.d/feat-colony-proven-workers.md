### Changed

- Node and provider-colony-pool: colony pools admit, and buyers encrypt to, only a worker that passes a
  proof both check for themselves. The pool checks it before a worker joins, and the buyer challenges the
  worker itself before encrypting anything.
  - A sealed DGX Spark proves through its TPM that it is locked, on a chip a reference names. Antseed's
    published boot records are empty so far, so configure your own to use one: `COLONY_POOL_SEALED_SPARKS`
    on a pool, `buyer.colonyPoolSealedSparksFile` in the CLI's config (`colonyPoolSealedSparks` in the SDK).
  - A Mac needs Apple's device attestation (SIP on, full Secure Boot), through the pool operator's MDM, and
    its app's report that it is hardened. Both are mandatory. This proves the Mac, not which app runs on it.
- Node and provider-colony-pool: a sealed service signs a usage receipt for each answer. Its worker is paid
  from it without reading the answer, and the buyer pays only when it verifies, and never more than the
  receipt's counts.
- Node and provider-colony-pool: a pool that relays buyers' challenges announces `colony-pool-proof.v1`. A
  buyer on this release asks nothing of a pool without it and reports that the pool has to be upgraded.
  A buyer on an earlier release keeps working with an upgraded pool's Macs: the pool still honors its
  `teamIds` and `appleVerifiedBoundMacs` policy and sends each Mac's verified attestations with the
  assignment. Upgrade pools before buyers.
- Node: the per-buyer limit on free provider control routes is 120 calls a minute (was 30), since a colony
  pool assignment now takes one call for each worker it challenges.

### Removed

- provider-colony-pool: `antseed-pool-worker` no longer serves from a local model server or a
  TensorFold binary (`--base-url`, `--tensorfold-*`, `--ram-only`, `--allow-paid-channels`,
  `--readiness-url`); it needs `--sealed-service`.
- provider-colony-pool: the `COLONY_POOL_ATTESTED_TEAMS` and `COLONY_POOL_REQUIRE_DEVICE_ATTESTATION`
  settings.
- Node: the `requireAppleVerifiedBoundMacs` and `colonyPoolAllowedTeamIds` options.
