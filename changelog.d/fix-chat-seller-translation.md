### Fixed

- Buyer proxy (`@antseed/api-adapter`, CLI, gateway, desktop): three fixes for a Responses or Messages client (such as Codex or Claude Code) answered by a seller that speaks another API.
  - A closing think tag (`</think>` or `</mm:think>`) that a Chat Completions seller leaks at the very start of its answer, after sending the reasoning apart, is no longer shown. A tag the model wrote itself stays: one without reasoning before it, one that is the whole answer, or one a sentence goes on after (`</think> closes a block.`).
  - A translated stream that sent the client nothing for 15 seconds gets a keep-alive: an event of its own protocol (`response.in_progress` or `ping`), or an SSE comment before the first event and for Chat Completions clients. So a client no longer gives up while the seller prepares a long tool call. The buyer's own limit on a silent seller (`requestTimeoutMs`) is unchanged.
  - The functions Codex groups in a `namespace` tool, such as `spawn_agent`, now reach the seller, and a call to one comes back with its `namespace`.
