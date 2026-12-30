### Fixed

- CLI: a request sent through a routing service starts sooner. With 500 offers and a 500 KB prompt, preparing the offers for the router took about 0.6 seconds and now takes about 15 milliseconds.
- router-core and CLI: a coding agent's tool steps reuse the ranking bought for the prompt. Before, a changed `<system-reminder>` or `<environment_context>` block beside the prompt counted as a new prompt, so each step waited for, and paid for, a new ranking.
- CLI: the buyer connects to its default routing service in the background, and to up to three likely sellers while a ranking is bought, so the request does not wait for those connections. No request is sent and nothing is paid on them until they are used.
- router-local: checking many offers against the buyer's price and reputation limits reads the prompt once instead of once per offer.
- provider-free-model-router: a ranking no longer waits while model scores refresh. It uses the current scores until the new ones arrive, and stopping the seller ends a running refresh.
