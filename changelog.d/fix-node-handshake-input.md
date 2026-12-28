### Fixed

- Node: a malformed first line on the signaling port (a JSON value that is not an object) or an encrypted-transport key that cannot produce a shared secret now closes that connection instead of ending the process. This applies to sellers accepting connections and to buyers dialing a seller.
