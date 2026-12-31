### Added

- Contracts: `AntseedIntegrityAudits`, the contract for every check that is not statistical, has three more checks, one per model maker (Anthropic, OpenAI and Google): the maker does not recognise the reasoning signature a seller returned. They are off at deployment, and the owner turns each on, without or with a penalty, with `setCheck`. No verifier test reports them yet.
