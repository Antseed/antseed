### Fixed

- CLI: a routing policy's input, output and cached-input price limits now also apply to image requests, whose answers are billed for tokens on top of the price per image. An image seller that announces no token price is still judged by its price per image alone.
- Node: a service of a provider that sets no cached-input price is no longer shown, or refused by a price limit, at the cached-input price of another provider of the same seller.
