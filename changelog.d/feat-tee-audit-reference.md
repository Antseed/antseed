### Added

- CLI: `antseed verifier` can take a model's genuine answers from an attested TEE seller instead of OpenRouter: an `antseed` entry in `verifier.upstreams` with `requireTee: true`.
  - An answer counts only when the seller's attestation passes and its attested config sends the model to a trusted upstream (the model makers' APIs or Venice). Local verifier settings that accept more than the published rules refuse the reference.
  - The raw attestations are kept in `verifier/tee-attestations/` in the data directory.
- CLI: a direct request with `x-antseed-require-tee` gets the nonce of the attestation that covered it in `x-antseed-tee-attestation`, and `GET /_antseed/verification?peerId=<peerId>&attestation=<nonce>` returns that raw attestation to a local caller with the control token.
- antseed-verifier and Node: a verdict carries the raw attestation it judged (evidence, nonce, session hash) and names the local settings that widened the check.
