### Added

- Verifier (`@antseed/cli`): each first audit of a seller now also runs an input overhead check (one long text, whose signed input total is compared with the model's count) and a billing check (an agent conversation of 23 short calls in the seller's own API, whose signed input, output and cache use are compared with what was sent and delivered). They cost extra seller and reference requests per audit.
- Verifier (`@antseed/cli`): `verifier submit` sends billing results of the current epoch to `AntseedBillingAudits` for auditors with the billing role, in their own transaction with their own evidence. `verifier run` confirms other auditors' billing `FAULT`s, and `verifier rewards` includes the credits billing audits earn. A tokenizer mismatch needs one auditor: whoever finds it, the first or the second auditor, submits it right away, and nobody is asked to confirm it. A model with any other billing `FAULT` goes to the other auditors first, like one with a `DIFF`: `verifier exchange` shares it, and either finding holds the model's results on both contracts until another auditor has answered, or for a day. A billing audit whose evidence shows a new `DIFF` is shared together with the model audits, or not at all. While one contract's audits can't be prepared, only the other's audits whose evidence shows such a finding wait for them, until the epoch's last day.
- Node (`@antseed/node`): `BillingAuditsClient.submitBillingAudits` sends any number of billing audits in one transaction, the sender's own and ones other auditors signed with `signBillingAudit`.
- Verifier (`@antseed/cli`): `verifier epoch record` records an epoch's first block when it is your turn, and `verifier epoch show` prints it. `verifier watch` does it on every tick that submits. Set `billingAuditsAddress` and `epochBoundariesAddress` under `payments.crypto` for your own deployment.

### Changed

- Verifier (`@antseed/cli`): the verifier compat is now 6, so auditors on an earlier release must update before they run or submit.

### Fixed

- Buyers (`@antseed/buyer-core`, `@antseed/cli`): a request whose model name has spaces around it is charged at the model's own session price, as the seller charges it, instead of the seller's default price.
