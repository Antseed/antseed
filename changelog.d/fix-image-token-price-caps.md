### Fixed

- CLI: a routing policy's input, output and cached-input price limits now also apply to image requests, whose answers are billed for tokens on top of the price per image. An image seller that announces no token price is still judged by its price per image alone.
- CLI: a routing policy's cached-input price limit now also refuses a seller that lists no cached-input price when its input price, which it charges for cached tokens, is over the limit.
- CLI: when a seller offers a model through several providers and the cheapest is over the price limits of a routing policy or of `buyer.maxPricing`, requests now go through its cheapest provider within them instead of the seller being refused. A provider named with `x-antseed-provider` is still used or refused as named.
- CLI: `buyer.maxPricing` now judges a pinned request by the price of the provider it is sent through, and `/v1/models` no longer lists an image, video or speech model that only sellers over that limit offer.
- CLI: requests, `/v1/models` and the route preview no longer fail when a custom router plugin throws on one seller or on one of its providers. Only what it threw on is refused, and the error is logged.
- CLI: `/v1/models`, the route preview and a paid router's model list no longer hide a chat model when a custom router plugin refuses Chat Completions requests but allows Responses or Messages ones.
- CLI: `/v1/models` and the route preview no longer hide a model that a seller serves through several APIs, such as images and chat, when a custom router plugin refuses only the first of them.
- CLI: `/v1/models` and the route preview no longer hide a model that a seller serves over both images and chat when only its price per image is over the limit of a routing policy. Chat requests to it already worked.
- CLI: when a seller lists two names of a model that differ only by case, price limits now judge the one a request is sent under. They judged whichever the seller listed first, so a model within the limits could be refused.
- CLI: under a free-only policy the route preview no longer calls a seller paid when it serves the model free over chat but announces a paid API of it, such as speech, first.
- CLI: a model a paid router picks is now sent only under the exact name and provider it picked, while the seller still announces them. A pick that can no longer be used moves on to the router's next one instead of ending the request.
- CLI: `/v1/models` no longer fails for every model after a restart when the saved data of a speech seller holds an invalid list of voices.
- Router plugin: the cached-input limit of `buyer.maxPricing` (`cachedInputUsdPerMillion`) is now applied, also to a seller that lists no cached-input price, by the input price it charges for cached tokens. The limit was dropped when the buyer started, so a buyer that sets one below its input limit can see fewer sellers.
- Router plugin: `buyer.maxPricing` now judges an image edit sent as a form, and a request that names its model only in `service`, by the price of that model. It used the provider's default price, so a model over the limit could be used and one within it refused.
- Node: a service of a provider that sets no cached-input price is no longer shown, or refused by a price limit, at the cached-input price of another provider of the same seller.
