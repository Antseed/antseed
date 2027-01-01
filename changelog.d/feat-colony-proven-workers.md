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
  assignment, and assigns it Macs only: a sealed Spark goes only to a buyer that says it can challenge one. Upgrade pools before buyers, and a pool's Mac apps with it: an earlier app that has no
  model loaded yet is refused with a message telling its owner to update it, and this app does not join
  an earlier pool. A pool with neither an MDM nor a Spark boot record no longer starts.
- Node: a buyer renews a worker's proof a few minutes before it runs out, and keeps using the one it holds
  when a renewal fails, so requests no longer wait on a new round of challenges every ten minutes.
- provider-colony-pool: a pool whose MDM did not answer uses the attestation it holds and asks again after
  ten minutes, not at every proof round.
- Node: the per-buyer limit on free provider control routes is 120 calls a minute (was 30), since a colony
  pool assignment now takes one call for each worker it challenges.

### Removed

- provider-colony-pool: `antseed-pool-worker` no longer serves from a local model server or a
  TensorFold binary (`--base-url`, `--tensorfold-*`, `--ram-only`, `--allow-paid-channels`,
  `--readiness-url`); it needs `--sealed-service`.
- provider-colony-pool: the `COLONY_POOL_ATTESTED_TEAMS` and `COLONY_POOL_REQUIRE_DEVICE_ATTESTATION`
  settings.
- Node: the `requireAppleVerifiedBoundMacs` and `colonyPoolAllowedTeamIds` options. A buyer that still passes
  one refuses to start, as does `NodeWorkerE2EClient` given `allowedTeamIds` or `requireAppleVerifiedBoundMacs`.
- Desktop: Antseed Colony picks its first model from the pool's list without downloading the built-in one first, and keeps showing why a model failed to load.
- provider-colony-pool: buyers' challenges beyond the eight a worker takes at once wait their turn instead of being refused.
