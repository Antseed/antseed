### Added

- Verifier (`@antseed/cli`): `verifier tee attest` checks the TEE of one seller (`--peer`) or of every discovered seller that advertises one (`--all`) through your running buyer and reports the level it proves. `verifier tee submit` reports from a result file, and `verifier tee status` shows the settings and an agent's attestation. `verifier watch` runs `tee attest --all` after each submit, and `v2-status` shows the TEE contract's settings. They need an auditor with the TEE role and, for your own deployment, `teeAttestationAuditsAddress` under `payments.crypto`, which is optional and goes with the other four addresses.
- `@antseed/node`: an optional TEE attestation client on the verification suite (`suite.tee`, `null` when the contract is not configured).
- `@antseed/antseed-verifier`: `@antseed/antseed-verifier/tee-level` works out the TEE level and image a verification result proves.
