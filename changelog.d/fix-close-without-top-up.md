### Fixed

- buyer-core: closing a channel no longer fails with `Insufficient buyer deposits for reserve top-up` when the buyer has little free deposit left. The close goes on with the reserve the channel already holds.
