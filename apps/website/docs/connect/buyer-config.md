---
slug: /buyer-config
title: Buyer configuration
description: Where the buyer config file lives, the buyer settings it holds, routing preferences, data directories and the Base RPC URL.
---

# Buyer configuration

The buyer reads its settings from `~/.antseed/config.json`. You do not need the file to start: `antseed buyer start` uses built-in defaults when it is missing. Add settings only when you want to change routing, price caps, timeouts or the chain connection.

The Gateway Console writes to the same file from **Settings → Buyer**. Seller settings live in the same file and are covered in [Seller configuration](/docs/provide/config).

## Edit the config

```bash
antseed config init                    # create the file with defaults
antseed config buyer show              # print buyer settings
antseed config buyer set maxPricing.defaults.inputUsdPerMillion 25
antseed config show                    # whole file, credentials redacted
```

`config set` splits the key on dots and only accepts keys that already exist in the file (plus a few seller keys); anything else is rejected with the list of valid keys. For other settings, such as `payments.crypto.rpcUrl`, edit the JSON directly. Use `--config <path>` or `ANTSEED_CONFIG` to point at another file.

Settings resolve in this order: command-line flags, then environment variables, then `config.json`, then built-in defaults. Flags only affect that run; they do not rewrite the file.

## Buyer settings

| Key | Default | Meaning |
|---|---|---|
| `buyer.proxyPort` | `8377` | Local proxy port. The proxy always listens on `127.0.0.1`; there is no host setting (see [Reach it from other machines](/docs/api#reach-it-from-other-machines)) |
| `buyer.routingPreferences` | see below | Automatic routing preferences |
| `buyer.maxPricing` | `100` / `100` USD per million tokens | Hard price caps, see below |
| `buyer.minPeerReputation` | `0` | Hard minimum reputation (0–100), applied to pinned requests too |
| `buyer.peerRefreshIntervalMs` | `300000` (5 min) | How often the buyer refreshes peers from the DHT |
| `buyer.metadataFetchTimeoutMs` | `1500` | Timeout for each peer metadata fetch during discovery |
| `buyer.requestTimeoutMs` | `300000` (5 min) | Wait for a non-streaming response, or for a stream to start |
| `buyer.maxStreamDurationMs` | `1800000` (30 min) | Longest a streamed response may run |
| `buyer.maxVideoDownloads` | `6` | Finished videos the buyer downloads for its clients at once, shared by all of them (every key of a gateway). A retrieve past it gets `429 video_download_busy` with `Retry-After` |
| `buyer.maxVideoDownloadBytes` | `536870912` (512 MiB) | Largest finished video the buyer accepts and streams to clients, in bytes (range `1` to `4294967295`, ~4 GiB). Sent to sellers on retrieve; a video above either peer's limit gets `413 video_too_large` |
| `buyer.disableMetadataV2Services` | `false` | `true` keeps service ids and per-service totals out of the usage metadata you sign |
| `buyer.autoSweep` | `true` | Move USDC that arrives in the buyer wallet into your deposits automatically |
| `buyer.verifier` | verify, not required | Seller TEE verification; see [Verify a seller's TEE](/docs/verify-tee) |
| `buyer.colonyPoolPins` | unset | Colony pool workers your requests may be encrypted for, per pool seller; see [Pin colony pool workers](#pin-colony-pool-workers) |
| `payments.crypto.chainId` | `base-mainnet` | Chain: `base-mainnet`, `base-sepolia` or `base-local` |
| `payments.crypto.rpcUrl` | chain default | Base JSON-RPC URL; see [Base RPC URL](#base-rpc-url) |
| `payments.maxPerRequestUsdc` | `300000` ($0.30) | Most the buyer authorizes beyond its own cost estimate in one request, in USDC base units |
| `payments.maxVideoRequestUsdc` | `5000000` ($5.00) | Most one video may cost, in USDC base units |
| `payments.maxReserveAmountUsdc` | `1000000` ($1.00) | Most the buyer reserves for one payment channel, in USDC base units |
| `network.bootstrapNodes` | `[]` | Extra DHT bootstrap nodes. They are added to the built-in public nodes and can't replace them; see [Test your seller before going live](/docs/provide/test-locally) |
| `network.noOfficialBootstrap` | `false` | Use only `network.bootstrapNodes`, for an isolated test network. The node then also skips the DHT nodes it saved on earlier runs and the public BitTorrent DHT routers it otherwise joins through when no bootstrap node answers |
| `network.dhtPort` | OS-assigned | UDP port of the node's DHT socket |
| `network.bindHost` | all interfaces | Local address the node's DHT socket binds to |

Some buyer start flags override these for one run, for example `--port`, `--max-input-usd-per-million`, `--max-output-usd-per-million` and `--metadata-fetch-timeout-ms`. See [CLI commands](/docs/commands).

## Pin colony pool workers

A [colony pool](/docs/local-ai) chooses which workers it assigns to your requests. To accept only your own, pin them under the pool seller's peer ID:

```json
{
  "buyer": {
    "colonyPoolPins": {
      "<peerId>": {
        "workers": ["0x<workerAddress>"],
        "keys": ["04<128 hex characters>"]
      }
    }
  }
}
```

- `keys` holds the `key` of each worker's signed certificate: an uncompressed P-256 public key, 130 hex characters starting `04`, without `0x`. Get it from the worker machine itself, not from the pool.
- An entry holds `workers`, `keys` or both. With both, a worker must match both. An empty list refuses every worker, and `workers` holds at most 1024 addresses.
- A request to a pinned seller is encrypted to a matching worker or not sent. That includes a seller that stops announcing its pool, and requests for that seller's other services. The buyer's own control requests (worker assignment, attestation and model listing) carry none of your request and are still sent.
- A request to a pinned seller that carries its own payment authorization (`x-antseed-spending-auth`) is refused.
- Automatic routing passes over a pinned seller it would have to refuse, and asks another. That includes a pool with none of your workers online. A request pinned to that seller gets the refusal.
- Other sellers are unaffected. To keep a request with your pool, pin the seller for that request too, as `<peerId>@<model>`.
- The pool is told the addresses but not the keys, and assigns at most 3 workers, so list addresses too when the pool has more workers than yours.

Restart the buyer after changing pins. Only `antseed buyer start` runs with pins, and it fails when the proxy port is taken instead of reusing the buyer already on it. Point your tools at its proxy yourself. The commands that would use a buyer on a port can't check its pins, so while pins are set they refuse to run: `antseed gateway start` and `antseed tunnel start` (with or without `--no-buyer`), so also the desktop app's local gateway; `antseed system-proxy start`; the `antseed claude`, `codex` and `opencode` wrappers; `antseed apps connect`; and `antseed verifier run`. A config file that is not valid JSON is an error: the defaults are not used in its place.

## Routing preferences

`buyer.routingPreferences` controls automatic routing for model-only requests. Defaults:

```json
{
  "buyer": {
    "routingPreferences": {
      "preferFreePeers": false,
      "maxInputUsdPerMillion": 25,
      "minTrustScore": 60,
      "allowedPeerIds": [],
      "blockedPeerIds": []
    }
  }
}
```

- `minTrustScore` excludes sellers below this [trust score](/docs/reputation), and sellers without one. Set `0` to turn the gate off.
- `maxInputUsdPerMillion` is a soft preference: pricier sellers rank lower but are not excluded.
- `preferFreePeers` gives free sellers a strong ranking advantage.
- `allowedPeerIds` limits automatic routing to these sellers when non-empty. `blockedPeerIds` always excludes its sellers. Ids may include or omit `0x`.

A running buyer reloads valid changes to `routingPreferences` without a restart. How these feed the ranking is described in [Routing and catalog](/docs/api/routing).

### Hard price caps

`buyer.maxPricing` sets the most you will pay. Unlike `routingPreferences`, it also applies to pinned requests:

```bash
antseed config buyer set maxPricing.defaults.inputUsdPerMillion 25
antseed config buyer set maxPricing.defaults.outputUsdPerMillion 75
```

## Data directory

The buyer keeps its state in a data directory, `~/.antseed` by default: `buyer.state.json`, SQLite databases, payment channel files and the identity key. Two buyers must never share one.

Give each buyer, service or test its own directory with `--data-dir` (or `ANTSEED_DATA_DIR`) and its own port:

```bash
antseed --data-dir "$HOME/.antseed-buyer-myapp" buyer start --port 8380
```

Prefer `--data-dir` in systemd units and scripts, since it is explicit. `ANTSEED_HOME` does not isolate buyer state. If a buyer shows stale pins or channels, check the startup log for the data directory and `buyer.state.json` path it resolved.

To pay from several wallets with one buyer, add buyer identities instead of running more buyers; see [Gateway API](/docs/gateway/api).

## Base RPC URL

Buyers, sellers and gateways read Base through a JSON-RPC endpoint. The built-in public endpoints are fine for trying things out, but they are rate-limited. For anything that runs for real, and for every seller, use a dedicated endpoint from an RPC provider or your own node.

Set it in `config.json` (edit the file; `antseed config set` rejects this key until it exists):

```json
{
  "payments": {
    "crypto": { "rpcUrl": "https://base-mainnet.example.com/<key>" }
  }
}
```

Or per process, with `ANTSEED_BASE_RPC_URL`:

```bash
ANTSEED_BASE_RPC_URL="https://base-mainnet.example.com/<key>" antseed buyer start
```

Sellers can also pass `--base-rpc-url` to `antseed seller start`. The order is: flag, then `ANTSEED_BASE_RPC_URL`, then `payments.crypto.rpcUrl`, then the built-in defaults. `payments.crypto.fallbackRpcUrls` adds endpoints to try in order. A gateway can set the buyer's RPC URL in **Settings → Buyer → Payments**.

## Identity

The buyer's identity key comes from `ANTSEED_IDENTITY_HEX` when set, otherwise from `identity.key` in the data directory, which is created on first run. The desktop app keeps its key in the operating system keychain. To encrypt the key file with a passphrase, see [Protecting wallet keys](/docs/gateway/wallet-keys).

## Long-running buyers on Linux

A buyer that runs for days on a Linux server or in a container should start with these variables in its environment. Without them glibc keeps memory the buyer has freed, so its memory climbs over time even when nothing leaks. The [server installer](/docs/gateway/server) sets them itself.

```bash
export MALLOC_ARENA_MAX=2
export MALLOC_MMAP_THRESHOLD_=131072
export MALLOC_TRIM_THRESHOLD_=131072
```

The buyer installs its router plugin into `~/.antseed/plugins` on first start, together with the `@antseed/node` version the CLI ships with. A container whose home directory starts empty installs the plugin again on every start. To keep a container's packages fixed, install the plugins when you build the image and set `ANTSEED_SKIP_PLUGIN_UPDATE_CHECK=1`.

## Environment variables

Environment variables are for secrets and per-process overrides. The full list is in [Global flags and environment variables](/docs/flags).
