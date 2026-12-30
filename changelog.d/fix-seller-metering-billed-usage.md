### Fixed

- Node: an answer the channel billed nothing for (it arrived without a usage figure and no estimate applies) is now recorded in the seller's request log with no tokens and a zero-cost receipt. The log no longer counts its bytes, stream framing included, as hundreds of thousands of output tokens that were never charged.
