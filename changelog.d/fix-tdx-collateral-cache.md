### Fixed

- antseed-verifier: repeated TEE checks of sellers on the same Intel platform no longer fetch Intel's collateral from a public service each time. The buyer reuses it for up to an hour, or until Intel's next update if that is sooner, so checks are faster and keep working through a short outage of that service.
