### Fixed

- Node: a seller behind a seller contract keeps its stored channels when the RPC fails while it starts. It no longer takes its own wallet for the channels' seller and marks them settled, which left payments its buyers had signed unclaimed. Once the RPC answers again it checks payments against its seller contract, instead of rejecting them until a restart, and while it cannot tell it defers them rather than check them against a guess.
