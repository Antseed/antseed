### Fixed

- ant-agent: on Claude models that check thinking blocks against the conversation, the buyer's next message no longer fails with HTTP 400 after the agent used one of its own tools. Thinking that Claude produces after such a tool call is no longer sent to the buyer, because it can't be sent back without the hidden call. The thinking before the first call and the whole answer still arrive, and the blocks of a streamed answer are now numbered without gaps or repeats.
