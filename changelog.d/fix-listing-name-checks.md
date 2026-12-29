### Fixed

- Node: a seller listing is valid only when buyers can match its names in one way. Provider and service names may not be empty, start or end with whitespace, or contain control characters, and two provider names may not differ only in letter case. Capitalized names and several upstreams under one exact provider name stay valid. A seller with an invalid name now fails to start with an error that shows it, instead of running without a listing.
- CLI: a provider announced with capital letters is matched in any letter case when the buyer explains a failing model, offers sellers to a routing service, or reports prices in the `x-antseed-*` response headers. Of two services whose names differ only in letter case, the buyer now ranks each by its own price.
