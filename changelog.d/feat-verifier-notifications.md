### Added

- CLI and gateway-console: verifier alerts. A gateway configured for a verifier or running on the same host as `antseed verifier watch` can now alert by webhook, Telegram or email when the watch stops, the buyer's deposit or the auditor wallet's ETH runs short, a run or submit fails, or results or a confirmation are close to a deadline. The console's **Alerts** page shows the verifier's status (including before `watch` starts). Organization admins set reminders for verifier alerts apart from the workspace's. Gateways without a verifier are unchanged. A verifier with its own data directory is found through `ANTSEED_VERIFIER_DATA_DIR`.

### Fixed

- Gateway-console: a console link opened while signed out, such as the one in an alert, opens after you sign in instead of the overview.
