### Fixed

- router-core and CLI: a routing service that accepts any model can be used again when more than 512 offers fit a request. The buyer refused to send such a list, so every request routed that way failed. It now sends the 512 cheapest offers spread over all models: the dearest sellers of a model are left out before any model is.
