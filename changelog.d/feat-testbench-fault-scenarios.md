### Added

- Development: the testbench stress scenario `stress-crash-seller` kills the seller (SIGKILL) in the middle of a load, starts it again and checks that all delivered work is still settled. `tb.load()` takes `restart: { who: 'seller', atFraction, crash: true }`.
