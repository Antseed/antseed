### Added

- Node: a buyer-side library to verify a sealed DGX Spark colony worker from its TPM evidence
  (`makeCredential` and `verifyPlatformEvidence` in `@antseed/node/worker-e2e`), against a reference
  the buyer chooses. It does not prove when the key was recorded. Nothing routes on it yet.
