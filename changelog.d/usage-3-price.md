### Fixed

- buyer-core: an answer is priced, and the seller's charge for it checked, at the price announced for its request when it was sent.
- web-sdk: `connect()` with a seller ID prices requests at the price the relay lists for that seller. A seller with no known price is paid only within the overdraft window of each channel, and the client says so on its first request.
