### Fixed

- Payments and ants: the local payments portal and the ANTS dashboard check the session token against the route a request reaches, so every `/api/*` route except the payments `GET /api/config` needs the token however its path is written. Both servers now also refuse requests whose Host is not a loopback name or IP address, and requests from pages that are not on this machine, as the buyer proxy already does.
