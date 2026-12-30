### Fixed

- Node and CLI: a seller's checks before a request (buyer limits, the locked reserve and a new buyer's free requests) count the whole prompt, whatever its size and characters, not samples of it.
- Node and CLI: a new buyer's free request with an image counts the image as a flat allowance, as the other checks do, not its encoded size. In all these checks, other fields in the image's part count as text.
- Node and CLI: `movedConversations` checks every free request of 128,000 bytes or more, by the same 4 characters per token it matches messages by, whatever the other checks estimate for the prompt. It also remembers the long messages of smaller free requests, which a later request may combine.
