### Fixed

- CLI: a request sent through a routing service starts sooner when many sellers offer the same models. The buyer rewrites the prompt once per model to check its price and reputation limits, not once per offer.
