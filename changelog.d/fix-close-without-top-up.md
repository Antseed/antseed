### Fixed

- buyer-core: closing a channel no longer fails with `Insufficient buyer deposits for reserve top-up` when the buyer has little free deposit left. The buyer signs the final amount without adding to the channel's reserve first.
