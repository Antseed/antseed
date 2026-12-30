### Fixed

- relay: a request whose target is not a parsable URL (such as `//`) gets a 400 answer instead of ending the relay process. This covers plain HTTP requests and WebSocket upgrades.
