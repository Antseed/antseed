### Fixed

- Node: a seller now acts on a buyer's on-chain close request for a channel whose id the buyer sent in uppercase hex. The chain reports the id in lowercase, so the seller missed the request and could keep serving without settling before the buyer withdrew the reserve.
