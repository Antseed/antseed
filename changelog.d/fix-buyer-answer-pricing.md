### Fixed

- buyer-core: The buyer counts at most 2,000,000 input tokens on top of the request it sent, cached input included.
- buyer-core: When the caller gives up a request, its output is capped by the same request limit as a full answer (a few times the limit the request set, or the default limit when it sets none).
- buyer-core: Each answer is priced at the price announced for its request when the request was sent, and the seller's charge for it is checked at that price.

### Changed

- buyer-core: When a seller asks the buyer to catch up, the buyer signs at most one overdraft window past what it received, however many requests to that seller are in flight.
- web-sdk: `connect()` with a seller ID prices requests at the price the relay lists for that seller. Without a known price (such as a static seller without `providerPricing`), per-request charges are refused and catch-ups are signed only within the overdraft window before retiring the channel; the client warns once on the first request.
