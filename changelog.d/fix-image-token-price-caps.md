### Fixed

- CLI: a routing policy's input, output and cached-input price limits now also apply to image requests, whose answers are billed for tokens on top of the price per image. An image seller that announces no token price is still judged by its price per image alone.
- CLI: a routing policy's cached-input price limit now also refuses a seller that lists no cached-input price when its input price, which it charges for cached tokens, is over the limit.
- Node: a service of a provider that sets no cached-input price is no longer shown, or refused by a price limit, at the cached-input price of another provider of the same seller.
- CLI: when a seller offers a model through more than one provider or under more than one name, a request under a routing policy's price limits now uses an offer within them, where it used to be refused if the seller's cheapest offer was over one.
- CLI: a pinned request is now held to the buyer's own max price at the provider it is sent through. When a seller had more than one, another provider's price could be checked instead.
- CLI: the buyer's own max price now judges a request by the price of the model it asks for when the request names it as `service` or in a form, such as an image edit. The provider's default price was checked before.
