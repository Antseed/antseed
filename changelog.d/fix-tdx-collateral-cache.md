### Fixed

- CLI and antseed-verifier: repeated TEE checks that a request doesn't depend on, such as those behind the TEE badge, no longer fetch Intel's collateral from a public service each time. The buyer reuses it for sellers on the same Intel platform for up to an hour, until Intel's next update, or until it sees a newer revocation list, whichever comes first. So these checks are faster and keep working through a short outage of that service. A check that a request requires still fetches it each time.
