### Fixed

- CLI: a gateway that listens only on this machine now answers requests addressed to `localhost`, an IP address or its public URL, and refuses any other hostname with `403 invalid_host`.
  - If your own reverse proxy passes its hostname on, start the gateway with `--public-url` set to the address the proxy serves. `antseed tunnel start` allows its own hostname.
