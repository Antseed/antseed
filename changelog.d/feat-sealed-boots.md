### Added

- sealed-boots: a new package, `@antseed/sealed-boots`, holds the boot records of sealed machines that
  Antseed publishes, each marked with its kind (today only sealed DGX Sparks).
- CLI and provider-colony-pool: both trust the published boot records with no configuration, and add the
  configured ones to them. A record accepts only the TPM chips it names.

### Removed

- Node: `APPROVED_SPARK_BOOTS` is no longer exported by `@antseed/node/worker-e2e`, and the node has no
  record built in. An SDK buyer passes `SEALED_SPARK_BOOTS` from `@antseed/sealed-boots` as
  `colonyPoolSealedSparks`. An earlier provider-colony-pool does not load on this node, and this one needs
  node 0.2.218 or later: upgrade both.
