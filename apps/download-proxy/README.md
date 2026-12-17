# @antseed/download-proxy

Cloudflare Worker on **download.antseed.com** that serves the desktop
installers from GitHub Releases through our own domain, closing the visibility
gap between "user clicked the download button" (the website's `download_vpr`
GA4 event) and "user actually received the installer".

## Why a proxy

- A link straight to a GitHub release asset is fire-and-forget: the browser
  reports nothing about the download, and GitHub's `download_count` only
  counts request *starts*, mixed together with electron-updater traffic on
  Windows/Linux.
- Streaming the bytes through a Worker gives a deterministic signal for
  **started**, **completed**, and **aborted** per download, with platform,
  release tag, bytes, duration, and country.
- The auto-updater keeps fetching from GitHub directly, so traffic through
  this proxy is purely website-driven fresh downloads on every platform.
- Stable URLs (`/vpr/mac-arm64`, …) mean the website no longer needs a
  client-side GitHub API call to build the CTA href.

## Routes

| Route | Behavior |
| --- | --- |
| `GET /vpr/<platform>-<arch>` | Streams the latest matching installer. Platforms: `mac` (.dmg), `win` (.exe), `linux` (.AppImage); arch `arm64` \| `x64`. |
| `POST /claim` | A new gateway's wallet credits a campaign code (see Campaign claims). |
| `GET /` and unresolvable targets | 302 to the GitHub releases page. |

"Latest" is resolved from the GitHub API and cached at the edge for 5
minutes, so a fresh release is picked up within minutes with one API call per
burst. Range requests are forwarded (resumed and segmented downloads work);
events from a 206 response are flagged `partial=1` in telemetry.

## Telemetry

Events: `download_started`, `download_completed`, `download_aborted`,
`download_unresolved`. Each is logged as a JSON console line (see them with
`pnpm --filter @antseed/download-proxy tail`, or in Workers Logs) and, when
GA4 credentials are configured, sent to GA4 via the Measurement Protocol —
the same property that records the website's `download_vpr` clicks, so the
full funnel reads in one place.

One download, one set of events. Download managers fetch an installer as
several concurrent byte ranges and browsers resume a paused download with a
new `Range` request; the worker reports per *download*, not per request:
the request covering byte 0 emits `download_started`, and only the request
delivering the file's last byte emits `download_completed` / `download_aborted`
(a plain 200 is both). Middle segments appear in the console log only, as
`download_segment_completed` / `download_segment_aborted`. `partial=1` on a
reported event therefore means "this client used ranges" — useful for
spotting download managers — without inflating the count.

The transfer runs through workerd's native pipe (a JS
per-chunk pump would exceed the Workers CPU limit on installer-sized files),
so per-chunk byte counting isn't possible: `download_completed` implies the
full `total_bytes` were delivered (enforced by `FixedLengthStream`), while
`download_aborted` delivered an unknown prefix and carries only `duration_ms`.

Session attribution: the website's click handler appends the visitor's GA
ids to proxy links (`?cid=<_ga client id>&sid=<session id>`), and the worker
sends events under that `client_id`/`session_id` — so downloads land inside
the visitor's GA4 session and inherit source/campaign/landing-page. Ids are
strictly validated (digits-and-dot shapes only) and dropped otherwise.
Direct or shared links — and visitors whose browser blocked GA, so no
`_ga` cookie existed to copy — still count, under a random client_id. Every
event carries `attributed` (1/0) in both the console line and the GA4 params;
`attributed=0` downloads can never have a matching `download_vpr` click, which
is why the proxy's `download_started` is the reliable top of the download
funnel and the click event is best read for page/section breakdowns only.

## Campaign claims

A creator or an ad shares `antseed.com/skill.md?ref=<code>`. The user's agent
passes the code to the installer, which saves it. If the user agrees,
`antseed gateway campaign --confirm` sends `POST /claim` with the code, the
gateway's default wallet address, the CLI version and the wallet's signature.
The Worker checks the signature and sends one `campaign_claim` event to the GA4
property above, with the params `campaign_code`, `wallet` and `cli_version`.

- Codes need no setup: any code of up to 32 lowercase letters, digits, `-` and
  `_` is counted. Keep your own list of which code belongs to whom, and ignore
  codes that are not on it.
- A claim proves the wallet's owner sent it, not that they are a new or a real
  customer: anyone can claim with wallets of their own. Use the numbers to
  compare campaigns. Paying per claim or per deposit needs more checks.
- Without `GA4_API_SECRET`, or when GA4 does not answer, the route answers 503
  and the CLI keeps the code to send later. Downloads are not affected.
- Workers Logs (`[observability]` in `wrangler.toml`) can hold request metadata
  for a few days. The Worker's own log line has the code, never the wallet.
- GA4 answers 2xx even to an event it drops (a wrong secret, for example), so
  after a deploy send one claim and check that it shows up in GA4.
- The route is open to anyone, so add a Cloudflare rate limiting rule for
  `POST /claim` before sharing links.

In GA4, register `campaign_code` and `wallet` once as event-scoped custom
dimensions (Admin → Custom definitions); GA4 reports them only from then on.
Setups per code are then the total users of `campaign_claim` by `campaign_code`:
the wallet is the client id, so a claim sent twice still counts once.

For deposits and spend, make an Exploration of `campaign_claim` with the
dimensions `wallet`, `campaign_code` and date, export it as a CSV and look the
wallets up on Base:

```bash
node scripts/campaign-report.mjs claims.csv
```

The spend figures are only as complete as that export: GA4 can group rare values
under `(other)`, withhold small groups and delete event data after the
property's retention period. Export regularly. The file links wallets to
campaigns: don't commit or share it.

## Deploy

```bash
pnpm --filter @antseed/download-proxy deploy       # wrangler deploy
wrangler secret put GA4_API_SECRET                 # GA4 MP API secret (Admin → Data Streams → Measurement Protocol)
wrangler secret put GITHUB_TOKEN                   # optional: raises the release-lookup rate limit
```

Also set `GA4_MEASUREMENT_ID` in `wrangler.toml` (`G-…`, not a secret).
Leaving it empty disables GA4 delivery; console logging still works.

The custom domain in `wrangler.toml` requires `antseed.com` to be a zone on
the same Cloudflare account (Workers → antseed-download-proxy → Domains &
Routes shows the binding after deploy). Remove the `[[routes]]` block to test
on workers.dev first.

## Limitations / future work

- **No edge caching of installer bytes (v1):** every download streams from
  GitHub's CDN through the Worker, so throughput matches a direct GitHub
  download. GitHub's signed redirect URLs rotate per request, which defeats
  naive cache keying; if origin speed or reliability becomes a problem, put
  the installers in R2 behind these same URLs (CI upload step) — the website
  and telemetry don't change.
- "Completed" means the last byte was handed to the client connection — a
  finished download that never gets opened is still invisible. Closing that
  requires a first-launch ping in the desktop app.
