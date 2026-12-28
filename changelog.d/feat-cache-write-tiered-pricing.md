### Added

- CLI and Node: sellers can price cache writes and long requests. A service's own `pricing` takes `cacheWriteUsdPerMillion`, the price of input written to the upstream's prompt cache, and up to 4 `contextTiers`, whose prices apply to every token of a request with more input than `aboveInputTokens`. Provider defaults, colony pools and the image, video and routing plugins can't have them, and a service that an ant agent serves can't have `contextTiers`: the seller refuses to start with them. The prices of such a service are announced and billed at the precision the signed metadata carries (float32); flat prices don't change. The buyer's `/v1/models` lists both fields for each seller that has them. See [Cache-write and long-context prices](https://antseed.com/docs/provide/config/#cache-write-and-long-context-prices).
- CLI and Node: discovery metadata version 22 carries these prices. Buyers on older releases and browser buyers (the web SDK, which can't price them yet) don't see such a service, and a seller answers one that asks for it by name with `pricing_upgrade_required`, before any work or payment. A seller with too many such prices to announce warns in its log and answers every buyer that way.

### Changed

- Buyer proxy: `buyer.maxPricing` is also enforced by the proxy itself, for every price a service can charge: its long-context tiers count, and its cache-write price may be up to twice the input cap. If such a service names no cached-input price, the cached-input cap judges its input price, which is what cache hits cost. An installed router plugin that knows only the base prices can't let a dearer seller through.
- Buyer: a request pinned to a seller that names a provider without the model, while another provider of that seller has it, is refused before it is sent, with an error that names both. Leave out the `x-antseed-provider` header to let the buyer pick the provider.
- Buyer proxy: the first start after this update doesn't use the seller list an older version saved, which lacks services with the new prices. It discovers sellers first, so the first requests can take a few seconds longer. `antseed verifier run` asks you to restart a buyer that still runs an older version.

### Fixed

- Buyer proxy: responses show the price and cost of a seller whose provider name isn't all lowercase.
- Node: the cost a seller writes into its answers (`usage.estimated_cost`) is exactly what it bills, in whole millionths of a USDC.
- Routing: a seller without a cached-input price is marked down only when another seller this request may go to has one, not because of one that a price cap, the block list, a gateway policy, a strict model route or the routing service refuses.
- Local router plugin (`@antseed/router-local`): sellers are scored at the context tier a request reaches, and by a cache-write price above the input price. An image counts as an image, not by the size of its base64 or of its link. A request that names a provider goes by that provider's prices, not by those of the seller's other ones; of two names that differ only in case, by the first that has the model.
- Buyer proxy: a routing service's price limit and a gateway's price caps judge the prices of the provider that bills the request.
- Buyer proxy: when one seller offers a model at several prices, an offer over the price caps, or over a routing service's price limit, doesn't hide one within them, and a routing service's pick is sent under exactly the provider and name it picked.
- Buyer proxy: an answer translated to another API, and an Anthropic stream rebuilt from a whole answer, keep their cache-read and cache-write token counts, also when a stream reports them in parts.
- Buyer (`@antseed/buyer-core`, CLI): a seller's bill is checked at the price the request was sent for, also when its payment channel was replaced before a retry or its answer took over five minutes. When the buyer signs before the bill arrives, its token counts go by that price too.
- Buyer (`@antseed/buyer-core`, CLI): what a cancelled request may still be billed counts an image sent as a link as an image, not by the length of its link. With long-context prices an inline image counts as an image too, not by the size of its base64. Beside cache-write or long-context prices, input the answer had already reported counts when it costs more, up to what a whole answer may report.
