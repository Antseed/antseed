### Fixed

- antseed-verifier: repeated TEE checks of sellers on the same Intel platform no longer fetch Intel's collateral from a public service each time.
  - The buyer reuses it until Intel's next update, at most a day, so checks are faster and keep working through a short outage of that service.
  - A check now fails when Intel's revocation lists are out of date, unreadable or not signed by Intel. Before, it could pass without them.
  - A verdict now includes the collateral and time it was checked with, so that check can be repeated later.
