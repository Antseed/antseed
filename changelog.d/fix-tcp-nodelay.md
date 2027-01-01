### Fixed

- Node and CLI: small chunks of an answer, such as its first tokens, are no longer held back by TCP (Nagle's algorithm) between buyer and seller or in `antseed seller forward`.
