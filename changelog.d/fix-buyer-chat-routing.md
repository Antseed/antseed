### Fixed

- CLI: Buyer routing no longer credits a seller for a buffered Chat Completions reply that reports an error under HTTP 200, or uses that reply to penalize an earlier seller. Buyer telemetry records the failure and keeps first-token timing for partial output.
