### Fixed

- Verifiers (CLI): a seller that lists an audited model under two spellings, such as `gpt-6.2-sol` and `gpt-6-2-sol`, is no longer `UNDETERMINED` with `response_auth_invalid`. The buyer may send the audit's request under the seller's other spelling, and the seller signs the name it was sent. The signature check now accepts any spelling of the audited model, by the same rule that finds its sellers.
