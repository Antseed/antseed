### Added

- CLI: `antseed verifier` can take a model's genuine answers from an attested TEE seller instead of OpenRouter: an `antseed` entry in `verifier.upstreams` with `requireTee: true`.
  - The buyer proxy sends a reference question only on a connection whose attestation qualifies the seller, and a question bank stays with the one attested upstream and model id that answered its enrollment.
  - An answer counts only when the seller's attestation passes and its attested config sends the model to a trusted upstream (the model makers' APIs or Venice). Local verifier settings that accept more than the published rules refuse the reference.
  - The raw attestations are kept in `verifier/tee-attestations/` in the data directory (up to 512 MB, the oldest go first), and question sets, token counts and the other checks' records name the attestation of each reference answer.
- CLI: a direct request with `x-antseed-require-tee` and a pinned seller gets the nonce of the attestation that covered it in `x-antseed-tee-attestation`, and `GET /_antseed/verification?peerId=<peerId>&attestation=<nonce>` returns that raw attestation to a local caller with the control token. The buyer holds raw attestations only for a seller read this way.
- antseed-verifier and Node: a verdict carries the raw attestation it judged (evidence, nonce, session hash) and names the local settings that widened the check.
