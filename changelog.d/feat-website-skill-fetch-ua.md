### Changed

- Website: each `skill_fetch` event sent to Google Analytics now carries the fetching agent's User-Agent as a `ua` parameter (its first 100 characters), so fetches can be told apart by agent in the reports. Nothing else about the agent is sent, and no fetch is dropped.
