### Fixed

- Node: a seller passes a request to its provider only on an endpoint of the protocol the service is offered through (for example `POST /v1/chat/completions` or `POST /v1/messages`), or one the buyer translates to it. Any other method or path, such as another part of the upstream's API, is refused with 404 `endpoint_not_served` before payment, without calling the upstream and without a charge.
