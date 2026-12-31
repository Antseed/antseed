### Fixed

- Node and api-adapter: OpenAI-compatible chat probes now count explicit errors in HTTP 2xx replies and streams as failures. A buyer request with an error in any choice no longer clears the model’s failure count or counts as a success in the seller’s performance metrics.
