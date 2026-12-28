### Fixed

- Node: a seller behind a seller contract keeps its stored channels when the RPC fails while it starts. It no longer takes its own wallet for the channels' seller and marks them settled, which left payments its buyers had signed unclaimed.
