### Added

- Development: new testbench stress scenarios inject faults and let the payment oracle judge the money: `stress-crash-seller`, `stress-smallreserve-faults`, `stress-slow-topups`, `stress-buyer-timeout`, and `stress-chaos`, which draws its fault plan from the run seed. The mock upstream can hold responses back (`slowRate`, `slowMs`), `tb.setBlockTime()` slows the chain, and a run fails when a fault it injected never fired.
