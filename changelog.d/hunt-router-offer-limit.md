### Fixed

- router-core: a routing service can be used again when more than 512 offers fit a request. The buyer refused to send such a list, so every request routed that way failed. It now sends 512 offers: the cheapest of each model, then the cheapest of the rest.
