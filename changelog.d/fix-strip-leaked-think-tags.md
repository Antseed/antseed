### Fixed

- Buyer proxy (`@antseed/api-adapter`, CLI, gateway, desktop): a closing think tag (`</think>` or `</mm:think>`) that a Chat Completions seller leaks at the very start of its answer, after sending the reasoning apart, is no longer shown to a Responses or Messages client. It goes when the answer, a line break, a tool call or a refusal comes right after it. It stays without reasoning, when nothing follows it, and when a space, punctuation or another tag does (`</think> closes a block.`).
