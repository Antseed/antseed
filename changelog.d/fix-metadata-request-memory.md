### Fixed

- Node and CLI: a buyer that runs for days on Node 20 or 22 no longer uses more memory with every seller address it
  asks for metadata. The connection for that request now closes with the answer.
