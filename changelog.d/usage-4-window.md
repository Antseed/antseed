### Fixed

- buyer-core: an answer the caller gives up counts within the bound of a full answer: its output at most a few times the limit the request set, or the default limit when it sets none.
- buyer-core: a seller's catch-up is signed at most one overdraft window past what the buyer received, however many requests to it are in flight.
