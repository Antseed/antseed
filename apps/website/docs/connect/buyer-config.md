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
| `payments.crypto.chainId` | `base-mainnet` | Chain: `base-mainnet`, `base-sepolia` or `base-local` |
| `payments.crypto.rpcUrl` | chain default | Base JSON-RPC URL; see [Base RPC URL](#base-rpc-url) |
| `payments.maxPerRequestUsdc` | `300000` ($0.30) | Most the buyer authorizes beyond its own cost estimate in one request, in USDC base units |
| `payments.maxVideoRequestUsdc` | `5000000` ($5.00) | Most one video may cost, in USDC base units |
| `payments.maxReserveAmountUsdc` | `1000000` ($1.00) | Most the buyer reserves when it opens a payment channel, in USDC base units. A channel that runs low is topped up in steps of this size, larger under load |
| `payments.maxTotalBudgetUsdc` | no cap | Most all payment channels of the buyer wallet in one data directory may cost in total, in USDC base units, as a string. See [Set a total budget](#set-a-total-budget) |
| `network.bootstrapNodes` | `[]` | Extra DHT bootstrap nodes. They are added to the built-in public nodes and can't replace them; see [Test your seller before going live](/docs/provide/test-locally) |
| `network.noOfficialBootstrap` | `false` | Use only `network.bootstrapNodes`, for an isolated test network. The node then also skips the DHT nodes it saved on earlier runs and the public BitTorrent DHT routers it otherwise joins through when no bootstrap node answers |
| `network.dhtPort` | OS-assigned | UDP port of the node's DHT socket |
| `network.bindHost` | all interfaces | Local address the node's DHT socket binds to |

Some buyer start flags override these for one run, for example `--port`, `--max-input-usd-per-million`, `--max-output-usd-per-million` and `--metadata-fetch-timeout-ms`. See [CLI commands](/docs/commands).

## Set a total budget

`payments.maxTotalBudgetUsdc` caps what the channels stored in one data directory may cost together, across sellers and restarts. The buyer signs nothing past it (`buyer-budget-too-low`).

- An open channel counts with its whole reserve. A closed one counts with what it settled, once the close is final on the chain, about 20 minutes on Base.
- While the cap is set, the buyer signs no reserve when it can't read its deposits, and it refuses the `x-antseed-spending-auth` header.
- Only one buyer of this release or later can run on the data directory. A second one is refused at start, also without the cap. `antseed buyer status` and closing or withdrawing channels work as before. A second buyer needs both a data directory and a wallet of its own: two buyers with the same wallet in two data directories can each spend up to the cap.
- Before you set it on a wallet or data directory you already use, stop and upgrade every buyer that runs on either. An older version doesn't take part in the check at start, so it isn't refused and can sign past the cap. Or use a new wallet with a `--data-dir` of its own.
- A channel that an older version opened, or that was paid through `x-antseed-spending-auth`, may cost more than what is stored of it. While there is one, the buyer opens no new channel and tops up none. It can still pay on that channel up to its reserve.
- Close each such channel first with `antseed buyer channels close`, while the buyer runs. If it isn't `active` in `antseed buyer channels` or its seller doesn't answer, use `antseed buyer channels request-close` and, 15 minutes later, `antseed buyer channels withdraw`. These commands are for the default buyer wallet, and the last two sign with it. If another wallet is the authorized one, call `requestClose` and then `withdraw` on the Channels contract from that wallet instead. Then wait until the close is final.
- For a channel of a named buyer wallet, such as that of a gateway workspace other than **Default**, use **Close channel** on the workspace's Wallet page in the Console. If that isn't possible or the seller doesn't answer, call `requestClose` and then, 15 minutes later, `withdraw` on the Channels contract from the authorized wallet.
- A channel that the chain no longer shows, such as one of an earlier Channels contract, can block for good. Then use a new wallet with its own `--data-dir`.
- A program that embeds the buyer must not open `payments/buyer.lock` in its data directory, not even to read it: that can give up the lock.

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
