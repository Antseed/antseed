# Antseed CLI + Dashboard

Command-line interface and web dashboard for Antseed, the open intelligence network.

> **Important:** Antseed is designed for providers who build differentiated services on top of AI APIs — such as TEE-secured inference, domain-specific skills and agents, fine-tuned models, or managed product experiences. Simply reselling raw API access or subscription credentials is not the intended use and may violate your upstream provider's terms of service. Subscription-based plugins (`provider-claude-code`, `provider-claude-oauth`) are for testing and development only.

## Commands

| Command | Description |
|---------|-------------|
| **Setup** | |
| `antseed seller setup` | Interactive seller onboarding |
| **Providing** | |
| `antseed seller start` | Start providing AI services on the P2P network |
| `antseed seller register` | Register peer identity on-chain (ERC-8004) |
| `antseed seller stake <ants> --epochs <n>` | Optional: stake ANTS into your seller pool; never stakes USDC |
| `antseed seller legacy stake <amount>` | Stake USDC as a provider before cutover (min $10) |
| `antseed seller legacy unstake` | Withdraw legacy USDC stake |
| `antseed seller legacy claim-starter` | Claim the legacy-seller starter ANTS position after the recognized-usage upgrade |
| `antseed seller pool positions` | List seller-pool positions and lifecycle state |
| `antseed seller pool withdraw <id...> [--accept-slashing]` | Withdraw positions, with a slashing estimate and confirmation for early exits |
| `antseed seller rewards [claim]` | View or claim all seller rewards |
| **ANTS staking** | |
| `antseed ants` | Open the local ANTS staking dashboard; the connected browser wallet is the acting account (`--port`, `--no-open`) |
| `antseed ants --address 0x...` | Pin the dashboard to one account. Transactions require that account's browser wallet, or its authorized operator for buyer actions. Does not use the local wallet. |
| `antseed ants status` | Protocol phase, epoch countdown, balances, stake, claimable rewards |
| `antseed ants stake <ants> --agent <id> --epochs <n>` | Stake ANTS into any registered seller pool |
| `antseed ants positions` | List open lANTS positions with state, pending rewards, and exit slash |
| `antseed ants move <id...> --to <agent>` | Move positions to another pool (terms preserved, effective next epoch) |
| `antseed ants split <id> <ants>` / `merge <id...>` | Split a position or merge same-pool positions |
| `antseed ants extend <id> --epochs <n>` / `max-lock <id> [--off]` | Extend a lock or toggle max lock |
| `antseed ants withdraw <id...> [--preview] [--accept-slashing]` | Withdraw with a slashing estimate and explicit consent for early exits |
| `antseed ants rewards [claim\|compound\|restake\|stake-usage]` | View, claim, or restake rewards; `compound` restakes every restakable bucket in one go |
| `antseed ants pools` / `pool <agent>` | Compare pools: power and share of network, settled volume per epoch, staker ANTS per 1k power (last and projected), your power and share; explorer names via Antscan |
| `antseed ants usage` / `emissions` / `addresses` | Usage points per epoch, emission schedule and buckets, contract addresses |
| `antseed ants seller [register\|claim-starter]` | Seller binding, eligibility, and starter grant |
| `antseed ants verify [seller]` / `verify submit <artifact.json>` / `verify proof <id>` | Wash-trading status, resumable proof submission, proof progress |
| **Buying** | |
| `antseed buyer start` | Start the buyer proxy and connect to sellers |
| `antseed buyer start --router <name>` | Start the buyer proxy with a non-default router |
| `antseed buyer deposit` | Show your funding address + QR; incoming USDC deposits automatically (gasless) |
| `antseed buyer sweep` | Manually sweep hot-wallet USDC into deposits (gasless) |
| `antseed buyer activity` | Activity summary: tokens, spend history, savings, channels, claimable ANTS |
| `antseed buyer deposit --onchain <usdc>` | Direct on-chain deposit from the hot wallet (requires ETH for gas) |
| `antseed buyer withdraw <amount>` | Withdraw USDC from deposits |
| `antseed buyer set-authorized-wallet [--self]` | Authorize an external wallet in the browser, or authorize the buyer wallet itself |
| `antseed buyer balance` | Check wallet and deposit balance |
| `antseed network browse` | Browse peers, models, and pricing (same catalog as `/v1/models`) |
| `antseed apps [--json]` / `antseed apps status [--json]` | List every supported connected app (OpenCode, Codex, Claude Code, Claude Desktop, Hermes, Droid, T3 Code, pi, GooeyPi, Prime Agent, Crush, Goose, Zed) with installed / connected / config path. `--json` output carries `"schemaVersion": 1` |
| `antseed apps connect <app> [--port <buyerPort>]` | Point the app's own config at the buyer proxy (default port: running buyer, then `buyer.proxyPort`, then 8377). Backs up the original to `<file>.antseed.bak`; also patches WSL installs on Windows. The app requests the `antseed` model, which needs a default route on the buyer (`POST /_antseed/route`); connect warns when none is set |
| `antseed apps disconnect <app>` | Remove only what Antseed added, restoring replaced values. The desktop app's Connected apps screen reflects CLI connects and disconnects |
| **Session** | |
| `antseed buyer connection get` | Show current session state (pinned service, peer) |
| `antseed buyer connection set` | Update service/peer overrides on a running proxy |
| `antseed buyer connection clear` | Clear service/peer overrides |
| **Management** | |
| `antseed seller status` | Show seller status |
| `antseed buyer status` | Show buyer status |
| `antseed config` | Manage configuration |
| `antseed profile` | Manage your peer profile |
| `antseed peer <peerId>` | Not implemented yet; use `antseed network peer <peerId>` |
| `antseed network peer <peerId>` | Show full peer details (providers, services, on-chain stats) |
| `antseed dashboard` | Start the web dashboard |
| `antseed metrics serve` | Serve Prometheus metrics for buyers and sellers |
| `antseed buyer channels` | List payment channels |
| `antseed network bootstrap` | Run a dedicated DHT bootstrap node |

## Configuration Workflow

The normal workflow is:

1. Create or update `~/.antseed/config.json` with `antseed seller setup` or `antseed config ...`
2. Keep non-secret settings there: providers, services, pricing, categories, `baseUrl`, ports
3. Keep secrets in environment variables: API keys and `ANTSEED_IDENTITY_HEX`
4. Start later with `antseed seller start` or `antseed buyer start`

Once your config file exists, the usual seller flow is just:

```bash
export OPENAI_API_KEY=sk-...
export ANTSEED_IDENTITY_HEX=<your-identity-key>
# Recommended for production sellers: use a dedicated Base RPC endpoint
export ANTSEED_BASE_RPC_URL=https://base-mainnet.g.alchemy.com/v2/<key>
antseed seller start
```

`config.json` is the durable source of truth. Env vars are for secrets and one-off overrides.

### Buyer state isolation

Buyer runtime state lives in the data directory, not just in the config file. By default that directory is `~/.antseed`, which contains `buyer.state.json`, SQLite databases, payment-channel state, and the fallback `identity.key`.

To keep `identity.key` (and every `buyer-identities/<name>/identity.key`) encrypted at rest, set `ANTSEED_PASSPHRASE`, or `ANTSEED_PASSPHRASE_FILE` to a file whose first line is the passphrase (at least 12 characters to encrypt keys with). New keys are then written encrypted; `antseed buyer identity protect --all` encrypts existing ones and `antseed buyer identity unprotect --all --yes` reverses it. An encrypted key cannot be read without the passphrase. When neither variable is set, `buyer start`, `gateway start`, `buyer identity protect` and `unprotect` ask for it on the terminal when they need it, hidden and never stored; without a terminal they fail instead. `ANTSEED_IDENTITY_HEX` still overrides the default key.

Use a separate data directory for each independent buyer node, service integration, test run, or concurrent process:

```bash
export BUYDIR="$HOME/.antseed-buyer-myapp"
mkdir -p "$BUYDIR"

ANTSEED_DATA_DIR="$BUYDIR" \
antseed --data-dir "$BUYDIR" buyer start \
  --peer <peer-id> \
  --port 8380
```

Notes:

- `--data-dir <path>` is the most explicit option and is recommended in service managers such as systemd.
- `ANTSEED_DATA_DIR=<path>` is the environment-variable equivalent for scripts and wrappers.
- Do not reuse the same buyer data directory across concurrent buyer processes.
- If behavior looks stale or unexpected, confirm which `buyer.state.json` and SQLite files the process logged at startup.
- `ANTSEED_HOME` is not the buyer state-isolation knob for the CLI; use `--data-dir` or `ANTSEED_DATA_DIR`.

## Plugins

Antseed uses an open plugin ecosystem. Provider and router plugins are installed into `~/.antseed/plugins/` via npm.

**Providers** connect your node to an upstream AI API (seeder mode):

```bash
antseed config seller add-provider anthropic --plugin anthropic
antseed config seller add-service anthropic claude-sonnet-4-5-20250929 \
  --input 12 --output 18 --cached 6 \
  --categories coding,chat
antseed seller start
```

Per-service capability hints and non-token billing are durable config fields:

```bash
antseed config seller add-service openai gpt-image-1 \
  --input 0 --output 0 \
  --capabilities '{"inputs":["text","image"]}' \
  --unit-billing-models '{"openai-images":{"version":1,"components":[{"unit":"output_images","priceUsd":0.04}]}}'
```

`--unit-billing-models` is currently consumed by the `openai` provider for `openai-images`. Seller startup warns when the selected plugin ignores it. Image services are skipped by periodic model health checks to avoid generating billable probe images.

Services whose token and unit prices are all zero are unlimited unless the seller configures a persistent free tier, keyed by buyer address, remote IP, or both:

```bash
antseed config seller set freeTier.maxRequestsPerAddress 100
antseed config seller set freeTier.maxRequestsPerIp 300
antseed config seller set freeTier.windowMs 86400000
```

This allows each authenticated buyer address 100 requests, and each remote IP 300 requests, across all fully zero-priced services in a sliding 24-hour window. A request is served only while every configured limit still has headroom. Reconnects and seller restarts do not reset the counters. Exhausted buyers receive HTTP 429 with `free_tier_exhausted` and a `limitedBy` field (`address` or `ip`); paid services are unaffected. The address limit alone can be bypassed by creating another identity; the IP limit (IPv6 grouped by /64) closes that gap at the cost of sharing the allowance between users behind one NAT, so set it higher than the per-address limit.

Free requests are recorded on-chain and the seller pays the gas. The seller writes accumulated usage after `freeUsage.recordBatchSize` requests (default 16) or `freeUsage.recordFlushIntervalMs` milliseconds (default 900000, always before the channel deadline), whichever comes first. Raise either to send fewer transactions per active buyer:

```bash
antseed config seller set freeUsage.recordBatchSize 64
antseed config seller set freeUsage.recordFlushIntervalMs 3600000
```

Venice image services can pair generation with a native edit model. The provider advertises image input only when this pairing exists:

```bash
antseed config seller add-service venice grok-imagine-image-quality \
  --upstream grok-imagine-image-quality \
  --venice-edit-model grok-imagine-quality-edit \
  --input 0 --output 0 \
  --unit-billing-models '{"openai-images":{"version":1,"components":[{"unit":"output_images","priceUsd":0.06}]}}'
```

Venice edits support `response_format=b64_json`; explicit `response_format=url` and unsupported multipart fields are rejected before the upstream request. Seller startup warns when `imageEditModel` is configured without an `openai-images` billing model. The example prices reflect Venice's catalog when written; verify current generation and edit pricing through `GET https://api.venice.ai/api/v1/models?type=image` and `?type=inpaint` before advertising a service.

**Routers** select peers and proxy requests (consumer mode):

```bash
antseed buyer start
```

## Configuration

Configuration is stored at `~/.antseed/config.json` by default. Use `-c` / `--config` to specify an alternative path.

Runtime env variables are loaded via `dotenv` from `.env.local` and `.env` in the current working directory.
See `.env.example` for supported keys.

Enable debug logs with either:

```bash
antseed -v <command>
```

or:

```bash
ANTSEED_DEBUG=1 antseed <command>
```

Filter debug logs by source or text with:

```bash
antseed buyer start --log-filter ProxyMux
ANTSEED_LOG_FILTER=PaymentMux,BuyerPayment ANTSEED_DEBUG=1 antseed buyer start
```

For dashboard frontend debug logging, set:

```bash
VITE_ANTSEED_DEBUG=1
```

Pricing is configured in USD per 1M tokens with role-specific defaults and optional provider/service overrides. You can also set node `displayName`, an optional seller `publicAddress`, and per-service category tags announced in discovery metadata:

```json
{
  "identity": {
    "displayName": "Acme Inference - us-east-1"
  },
  "seller": {
    "publicAddress": "peer.example.com:6882",
    "maxUploadBodyBytes": 134217728,
    "freeTier": {
      "maxRequestsPerAddress": 100,
      "maxRequestsPerIp": 300,
      "windowMs": 86400000
    },
    "providers": {
      "anthropic": {
        "plugin": "anthropic",
        "defaults": {
          "inputUsdPerMillion": 10,
          "outputUsdPerMillion": 10,
          "cachedInputUsdPerMillion": 5
        },
        "services": {
          "claude-sonnet-4-5-20250929": {
            "upstreamModel": "claude-sonnet-4-5-20250929",
            "categories": ["coding", "chat"],
            "pricing": {
              "inputUsdPerMillion": 12,
              "outputUsdPerMillion": 18,
              "cachedInputUsdPerMillion": 6
            }
          }
        }
      }
    }
  },
  "buyer": {
    "maxPricing": {
      "defaults": {
        "inputUsdPerMillion": 100,
        "cachedInputUsdPerMillion": 50,
        "outputUsdPerMillion": 100
      }
    },
    "proxyPort": 8377,
    "peerRefreshIntervalMs": 300000,
    "metadataFetchTimeoutMs": 1500,
    "disableMetadataV2Services": false
  }
}
```

Service categories are normalized to lowercase tags. Recommended normie-friendly tags include: `chat`, `coding`, `math`, `study`, `creative`, `writing`, `tasks`, `fast`, `free`, `translate` (custom tags are also allowed).

The set of keys under `seller.providers.<name>.services` determines which services this peer announces on the network — there's no separate allow-list.

### Ant Agent

Providers can wrap their service with an ant agent — a read-only, knowledge-augmented AI service that injects a persona, guardrails, and on-demand loaded knowledge into buyer requests.

```json
{
  "seller": {
    "agentDir": "./my-agent"
  }
}
```

The agent directory contains an `agent.json` manifest that defines the agent's persona, guardrails, and knowledge modules. Knowledge modules are loaded on demand via the `antseed_load_knowledge` tool — the LLM decides which modules to load during the conversation and only relevant knowledge is brought into context. Buyers only see the LLM's natural response, never the injected content or internal tool calls.

See the [`@antseed/ant-agent` README](../../packages/ant-agent/README.md) for the full manifest reference and directory structure.

Role-first config examples:

```bash
# Identity / metadata display name
antseed config set identity.displayName "Acme Inference - us-east-1"

# Add a provider and then a service
antseed config seller add-provider anthropic --plugin anthropic --input 12 --output 18
antseed config seller add-service anthropic claude-sonnet-4-5-20250929 \
  --upstream "claude-sonnet-4-5-20250929" \
  --input 12 --output 18 --cached 6 \
  --categories coding,chat

# Remove a service
antseed config seller remove-service anthropic claude-sonnet-4-5-20250929

# Fine-grained edits to a service already in the config (auto-creates
# intermediate objects; --dynamic paths under seller.providers.* are allowed)
antseed config seller set providers.anthropic.defaults.inputUsdPerMillion 12
antseed config seller set providers.anthropic.services.claude-sonnet-4-5-20250929.pricing.outputUsdPerMillion 20
antseed config seller set providers.anthropic.services.claude-sonnet-4-5-20250929.categories '["coding","legal"]'
antseed config seller set providers.anthropic.services.claude-sonnet-4-5-20250929.capabilities '{"contextWindow":200000,"inputs":["text","image"],"toolUse":true}'

# Seller public address override for load-balanced deployments
antseed config seller set publicAddress "peer.example.com:6882"

# Raise the seller per-request upload cap (bytes) for large Codex-style payloads
antseed config seller set maxUploadBodyBytes 134217728

# Cap zero-priced services per authenticated buyer address and per remote IP
antseed config seller set freeTier.maxRequestsPerAddress 100
antseed config seller set freeTier.maxRequestsPerIp 300
antseed config seller set freeTier.windowMs 86400000

# Batch on-chain free-usage records: every N requests or every N ms, whichever first
antseed config seller set freeUsage.recordBatchSize 64
antseed config seller set freeUsage.recordFlushIntervalMs 3600000

# Buyer max pricing, DHT peer refresh cadence, and metadata fetch timeout
antseed config buyer set maxPricing.defaults.inputUsdPerMillion 25
antseed config buyer set maxPricing.defaults.cachedInputUsdPerMillion 12
antseed config buyer set maxPricing.defaults.outputUsdPerMillion 75
antseed config buyer set routingPreferences.minTrustScore 60
antseed config buyer set routingPreferences.maxInputUsdPerMillion 25
antseed config buyer set peerRefreshIntervalMs 300000
antseed config buyer set metadataFetchTimeoutMs 1500
antseed config buyer set disableMetadataV2Services true
```

Runtime-only overrides (do not write your config file):

```bash
antseed seller start --provider anthropic --input-usd-per-million 10 --cached-input-usd-per-million 5 --output-usd-per-million 30
antseed seller start --base-rpc-url https://base-mainnet.infura.io/v3/<key>
antseed buyer start --max-input-usd-per-million 20 --max-cached-input-usd-per-million 10 --max-output-usd-per-million 60
antseed buyer start --metadata-fetch-timeout-ms 1500
antseed buyer start --disable-metadata-v2-services
```

For production sellers, prefer a dedicated Base JSON-RPC endpoint over public defaults. You can set it durably with `payments.crypto.rpcUrl`, at runtime with `ANTSEED_BASE_RPC_URL`, or for one run with `antseed seller start --base-rpc-url <url>`.

### Metadata v12 rollout

This release announces metadata v12. Buyers supporting only older metadata versions drop v12 sellers from discovery, while updated buyers continue accepting older v10/v11 sellers. Upgrade buyer CLIs and desktop apps before upgrading sellers. Removing capability or unit-billing fields does not downgrade the metadata version; rollback requires running the older seller binary.

### Model-only routing and peer pinning

Pinning a peer is optional. A request that names only a model uses the shared
Price + Trust ranking configured under `buyer.routingPreferences`. The default
`minTrustScore` is `60` and acts as a hard eligibility gate; eligible offers are
ordered using trust, token or image price, cached-input pricing coverage, recent
failures, cooldowns, free-peer preference, and seller access rules. Model-only
requests can fail over on peer-attributed retryable errors.

Discover what the network serves without any pin:

```bash
# Every model on the network, aggregated across sellers (answered locally)
curl -s http://localhost:8377/v1/models | jq '.data[].id'

# Filter the list by modality, or inspect one unified model and its ranked offers
curl -s 'http://localhost:8377/v1/models?type=text'
curl -s 'http://localhost:8377/v1/models?type=images'
curl -s 'http://localhost:8377/v1/models?type=decisions'
curl -s http://localhost:8377/v1/models/<model-id>

# Peers, pricing, protocols, capabilities, and reputation
antseed network browse
```

`GET /v1/models` is network-wide and groups compatible aliases. Duplicate
offers from one seller collapse to its cheapest matching service. For recognized
conversations, the first successful automatic route becomes a soft affinity:
later turns prefer the same seller and service while they remain healthy and
policy-eligible, but can still fail over. Explicit pins remain hard.

When you do want to force a specific seller, pin it. After `antseed buyer
start` is running, you can pin all subsequent requests to a peer without
restarting:

```bash
# Pin all requests to a specific peer (bypasses router for peer selection)
antseed buyer connection set --peer <40-char-hex-peer-id>

# Check current session state
antseed buyer connection get

# Clear the session pin
antseed buyer connection clear
```

Session peer pins are stored in `~/.antseed/buyer.state.json`, survive proxy restarts, and are picked up by the running proxy immediately via file-watching. The desktop app reads and writes the same file to expose explicit peer selection in its UI.

For tools that can only set a model name, use `<peerId>@<model>` as the model. The proxy strips the peer prefix before provider matching and forwards only `<model>` to the seller. If both this model prefix and `x-antseed-pin-peer` are sent, the header selects the peer and the model prefix is still stripped.

## Payments

Payments run on **Base Mainnet** by default. Contract addresses are resolved automatically — no manual configuration needed.

**Protocol start: September 10, 2026 at 09:54:21 UTC (epoch 22).**
See [Recognized Usage and ANTS Rewards](../website/docs/protocol/recognized-usage.md)
for ANTS pool positions, seller eligibility, and usage rewards. The SDK exposes
the contract inventory as `getChainConfig('base-mainnet').recognizedUsage`.
See [Reward Policies](../website/docs/protocol/reward-policies.md) for how usage
points are adjusted and historical wash-trading evidence affects rewards.

Looking for pre-migration USDC staking or rewards? See
[Legacy emissions and claims](../website/docs/archive/legacy-emissions.md).
The setup commands below use that legacy USDC interface; they do not create
ANTS pool positions.

### ANTS Staking Dashboard and Commands

`antseed ants` starts a local dashboard on `http://127.0.0.1:3119` and opens it
in your browser. Browse pools before connecting; once you connect a browser
wallet it becomes the acting account for staking, positions and seller
actions, and every transaction is approved in that wallet. The dashboard binds
to localhost only and requires the one-time session token embedded in the URL
it prints, so no other page can act with your wallet. Pass `--no-open` to
print the URL only, or `--port` to change the port. Buyer rewards follow the
connected wallet too: a wallet that is a buyer account in its own right sees
its own usage and legacy buyer rewards. If the wallet is instead the on-chain
authorized operator of the local identity's buyer account (the one in
`--data-dir`), that buyer account's rewards are shown, and the existing
payments flow can authorize such an operator.

`antseed ants --address 0x...` pins the dashboard to one account instead.
Seller and position actions then require that account's wallet, buyer reward
actions require its current deposits operator, and switching browser wallets
does not change the pinned account. It does not use the local wallet, load or
create a local identity, or offer the local authorization flow. Buyer rewards
and positions created by staking them belong to the authorized operator; pin
the operator's address to manage those positions.

Pool statistics, volume history, and closed positions come from the Antscan
indexer (`payments.crypto.explorerApiUrl`). Positions, personal pool totals, and
staking rewards share its paginated `/api/staking/positions?include=rewards`
response, including closed positions with unclaimed rewards. Power and status
are included by default; there is no separate live-mode request. Wallet totals
are calculated across all pages rather than treating page totals as wallet totals.
Claims and restaking still validate positions and amounts on-chain.

The configured Antscan deployment must include Antscan PR #8 and complete its
reward backfill. Stale or incomplete rewards appear as unavailable, not zero;
JSON reward amounts can be `null`. Live-state failures do not discard usable
indexed rewards. Position/personal-pool reads show an error instead of repeating
per-position RPC calls when the configured indexer is unavailable. An explicitly
unconfigured indexer retains direct chain reads for local setups.

During a dashboard session, confirmed transactions temporarily block older
position/reward snapshots until Antscan catches up. This marker is in memory,
not saved to disk or shared with later CLI invocations. After a restart, indexed
amounts remain estimates at the displayed source block, not transaction quotes.

Everything the dashboard does is also a command under `antseed ants`, so the
dashboard is optional:

```bash
antseed ants status                                   # phase, epoch countdown, balances, claimable rewards
antseed ants stake 250 --agent 84990 --epochs 12      # stake into a registered seller pool
antseed ants positions --json                         # positions, pending rewards, exit slash
antseed ants split 7 100 && antseed ants merge 8 9    # restructure (effective next epoch)
antseed ants move 7 --to 84991                        # move stake to another pool
antseed ants withdraw 7 --preview                     # slashing estimate before an early exit
antseed ants rewards && antseed ants rewards claim    # all buckets: staker, seller, buyer, legacy, locked
antseed ants rewards compound --epochs 8 --to 59096   # restake all rewards (bonus kept), move them into pool 59096
antseed ants verify submit seller-proof.json          # stage → authenticate chunks → finalize
```

Before the cutover (phase `deployed`) the commands read the deployed contracts
and can stake once ANTS transfers are enabled for your wallet; reward accounting
starts at the effective epoch. Buyer usage rewards are paid to the deposits
operator, so they are claimable here only when the node wallet is its own
operator. Loop-proof artifacts come from the `antseed-loop-proof` host
(`kind: antseed-wash-trading-seller-proof`); submission is resumable, so a
partially authenticated proof can be re-submitted with the same file.
The [staking guide](../website/docs/provide/staking.md) walks through the
dashboard tabs and how to read the pool table.

### Legacy USDC Provider Setup (Pre-Migration)

```bash
# 1. Set your identity (secp256k1 private key)
export ANTSEED_IDENTITY_HEX=<your-private-key-hex>

# 2. Fund your wallet with ETH (for gas) on Base Mainnet

# 3. Register your identity on-chain
antseed seller register

# 4. Optional: stake USDC (minimum $10 if you stake)
antseed seller legacy stake 10

# 5. Start providing
antseed seller start
```

Staking is optional: the seller registry's minimum pool stake is currently 0, so a registered seller can start without staking. After the M001 recognized-usage cutover, new seller stake moves from legacy USDC staking to ANTS seller pools:

```bash
antseed seller register
antseed seller legacy claim-starter
antseed seller stake 100 --epochs 4
antseed seller pool positions
antseed seller rewards
antseed seller rewards claim
```

`antseed seller stake <ants> --epochs <n>` always stakes ANTS and requires the recognized-usage upgrade. On older networks it stops without sending a transaction and directs you to `antseed seller legacy stake <usdc>`. New legacy USDC stakes are rejected after the upgrade. `antseed seller legacy unstake` withdraws legacy stake and warns that doing so can remove temporary eligibility before an ANTS position becomes active. `antseed seller legacy claim-starter` claims the starter position for an eligible legacy seller. `antseed seller rewards` combines legacy emissions, recognized-use emissions, and pool-staking rewards.

`seller register` explicitly binds your existing agent identity to the current seller registry, independently of legacy stake. Repeating it when already bound sends no transaction. If registration needs updating, `seller stake` stops and asks you to run `antseed seller register`; staking never registers you silently.

`seller rewards` is read-only: it calculates unclaimed rewards from completed epochs using existing contract getters, including pool earnings that have not yet been indexed. It does not sign transactions or spend gas. Pool previews use the same reward-index and position-segment rounding as the payout calculation. The pool contribution is read at a single block; amounts can change before a claim confirms. Historical position discovery includes withdrawn and closed positions using receipt burn events and may require an archive-capable RPC with historical log support. Read failures are reported rather than treated as zero rewards.

`seller rewards claim` prepares pool accounting in bounded transactions when necessary, then claims all eligible seller rewards to the current wallet. Preparation and claims require gas. Confirmed transaction hashes are printed immediately, and received amounts are read from ANTS transfer receipts. If a later step fails, the CLI reports partial completion; rerun the command to collect remaining rewards. Position-specific claims and alternate reward recipients are not exposed by this minimal command.

#### Command migration

These are intentional command-surface breaks, not hidden aliases:

| Removed command or behavior | Replacement |
|---|---|
| `seller stake <amount>` staking USDC | `seller legacy stake <usdc>` |
| `seller stake --agent-id <id>` | Bind the identity with `seller register --agent-id <id>` first, then stake ANTS without an identity override |
| `seller unstake` | `seller legacy unstake` |
| `seller pool claim-starter`, `seller pool bootstrap`, `seller pool init` | `seller legacy claim-starter` |
| `seller emissions info`, `seller pool rewards` | `seller rewards` |
| `seller emissions claim`, `seller pool rewards claim` | `seller rewards claim` (all eligible rewards to the current wallet; no era, position, or recipient flags) |
| `network contracts` | No replacement command; registry/address validation remains automatic inside payment commands |

Buyer emissions commands and their `--legacy-only` / `--new-only` filters are unchanged.

Early withdrawal requires `--accept-slashing` and interactive confirmation; add `--yes` for automation. The CLI rechecks the estimate before submitting. Existing contracts determine slashing at execution and do not accept a maximum-loss bound, so the displayed estimate is not a guaranteed cap if rates change before confirmation.

### M001 Anvil rehearsal

The repository includes a persistent Base-mainnet fork sandbox for exercising the exact pre-cutover and post-cutover CLI paths. It requires an archive-capable `BASE_MAINNET_RPC_URL` and an `ANTS_HOLDER` address with ANTS at the pinned fork block. Seller USDC is sourced from the forked legacy staking contract.

```bash
export BASE_MAINNET_RPC_URL=https://your-archive-base-rpc.example
export ANTS_HOLDER=0x...

pnpm m001:sandbox up
pnpm m001:sandbox status

# Use .m001-sandbox/cli-config.json with CLI commands before cutover.
pnpm m001:sandbox cutover
pnpm m001:sandbox advance-epoch 2
pnpm m001:sandbox fund-ants 0xYourCliWallet 100
pnpm m001:sandbox down
```

Use `--port <port>` and `--out <dir>` on each sandbox command to override the defaults (`8545` and `.m001-sandbox/`).

### Buyer Setup (Consuming)

```bash
# 1. Set your identity (secp256k1 private key)
export ANTSEED_IDENTITY_HEX=<your-private-key-hex>

# 2. Connect to the network
antseed buyer start
# Proxy listening on http://localhost:8377

# 3. Fund your node: shows your address + a QR code, then deposits incoming
#    USDC into your credits automatically (gasless — a relayer submits the
#    transaction for a fixed ~$0.05 USDC fee)
antseed buyer deposit
```

Point your AI tools (Claude Code, Codex, etc.) at `http://localhost:8377` as the API base URL. The router handles peer selection and failover transparently.

### Depositing USDC

`antseed buyer deposit` prints your node's funding address and a QR code (an EIP-681 payment request any mobile wallet can scan). Send USDC on Base to that address from anywhere — an exchange withdrawal, another wallet, a card on-ramp. Incoming funds are swept into your deposits balance gaslessly: your node signs an EIP-3009 authorization and a permissionless relayer submits the transaction for a fixed ~$0.05 USDC fee, so the hot wallet never needs ETH. While watching, the command also serves the connected-wallet checkout page and prints its link (`http://127.0.0.1:3118?token=…`) for depositing from a browser-extension wallet instead.

While `antseed buyer start` is running, this sweeping happens automatically in the background (disable with `buyer.autoSweep: false` in your config). `antseed buyer sweep` triggers the same gasless sweep manually, and `antseed buyer deposit --onchain <usdc>` remains for direct on-chain deposits from a hot wallet that holds ETH. (The `antseed payments` web portal is retired.)

### Set an authorized wallet

```bash
# Recommended: open the secure local page, connect an external wallet,
# and approve the transaction from that wallet.
antseed buyer set-authorized-wallet

# Print the secure local URL without opening the browser automatically.
antseed buyer set-authorized-wallet --no-open

# Alternatively, make the buyer hot wallet its own authorized wallet.
antseed buyer set-authorized-wallet --self

# Select the same buyer identity/config used for your deposits:
antseed --data-dir ~/.antseed-buyer --config ~/.antseed-buyer/config.json buyer set-authorized-wallet
```

By default, the command opens the same **Set authorized wallet** browser flow used by Antseed Desktop. The local buyer identity signs the deposits contract's EIP-712 authorization, then the connected external wallet submits `setOperator` and pays ETH gas. The CLI prints the localhost URL as a fallback and waits for confirmation before shutting down the local server. Use `--no-open` to print the URL without launching the browser.

With `--self`, the CLI makes the buyer hot wallet its own authorized wallet. The buyer signs and submits the transaction, so it must have ETH on the configured chain. Both modes respect the selected data directory, identity environment override, and payment chain/contract configuration. The command does not accept an arbitrary address: connect an external wallet to prove control, or explicitly choose the buyer wallet with `--self`.

**The authorized wallet gains control of withdrawals and future authorization transfers.** Choose a wallet you control. Initial authorization is only possible when no authorized wallet is set. Self-authorization sends no transaction when the buyer wallet is already authorized and rejects replacement of a different existing wallet. Changing it later requires an operator-transfer transaction from the current authorized wallet, not the buyer identity.

`antseed buyer withdraw` still submits from the buyer identity. If you authorize an external wallet, withdraw from that wallet on the gateway console's **Wallet & Funding** page (for the workspace that uses this buyer identity) or through the deposits contract, not through the current CLI withdrawal command. To use CLI withdrawal, the buyer identity itself must be the authorized wallet. Setting an operator does not resolve other withdrawal constraints, such as reserved funds or insufficient available balance.


### Configuration

```json
{
  "payments": {
    "preferredMethod": "crypto",
    "crypto": {
      "chainId": "base-mainnet"
    }
  }
}
```

Use `base-sepolia` for testing with MockUSDC.

### Runtime Controls

- `ANTSEED_BASE_RPC_URL=<url>` — custom Base JSON-RPC endpoint for seller on-chain operations (recommended for production)
- `ANTSEED_BASE_FALLBACK_RPC_URLS=<url>,<url>` — HTTPS RPC fallbacks for seller on-chain operations, ahead of fallbacks in the config file. HTTP is allowed only on loopback
- `ANTSEED_COMPARABLE_PRICES_URL=<url>` — retail-prices models API for the `antseed buyer activity` Saved tile (OpenRouter-compatible schema, e.g. `https://openrouter.ai/api/v1/models`). Release builds ship with a baked-in default; set the variable to override it, or set it to an empty string to disable the savings baseline. Builds from source have no default
- `ANTSEED_BUYER_METADATA_FETCH_TIMEOUT_MS=<ms>` — runtime override for buyer peer-discovery metadata fetch timeout
- `ANTSEED_BUYER_DISABLE_METADATA_V2_SERVICES=true` — suppress buyer per-service metadata v2 attribution while keeping aggregate usage totals
- `ANTSEED_SETTLEMENT_IDLE_MS=600000` — idle time before settling a session (default: 10 minutes)
- `ANTSEED_DEFAULT_DEPOSIT_USDC=1` — default lock amount per session
- `ANTSEED_IDENTITY_HEX=<hex>` — inject identity via env (supports 0x prefix)

Provider-specific options are configured via each plugin's config schema (see the plugin's README). `antseed config seller add-provider <name> --plugin <plugin>` installs the plugin.

## Assigned Model Audits

`antseed verifier` runs **KBF audits** (Knowledge Boundary Fingerprinting), which check
that a seller serves the model it lists, and **billing audits**, which check that it
bills what was sent and delivered. They are the first of many verification methods
Antseed is launching; more are coming. They work with four core contracts and two
optional modules:

| Contract | `payments.crypto` key | What it holds |
| --- | --- | --- |
| `AntseedAuditorRegistry` | `auditorRegistryAddress` | The auditors, their roles, payout addresses and public profiles. The owner approves an auditor by giving it the KBF role. |
| `AntseedVerificationRegistry` | `verificationRegistryAddress` | The verification methods in use, and the seller and buyer points multipliers they add up to. |
| `AntseedVerificationRewards` | `verificationRewardsAddress` | Audit credits and the auditors' share of emissions. |
| `AntseedKbfAuditsV2` | `kbfAuditsV2Address` | The KBF audits and each seller service's verdict. Auditors submit here. |
| `AntseedBillingAudits` (optional) | `billingAuditsAddress` | The billing audits: `CLEAN`, `FAULT` or `UNDETERMINED` per seller service. Submitting here takes the billing role. |
| `AntseedEpochBoundaries` (optional) | `epochBoundariesAddress` | The first block of each epoch. |

The first four addresses are one deployment: set all of them or none. Without the two
optional ones, billing findings stay in the published evidence and no boundary is recorded. `verificationV2DeployBlock`
is the block they were deployed in, where the CLI starts reading their events. This
release has no built-in addresses for Base mainnet yet, so set them in
`payments.crypto`. `antseed verifier v2-status` shows how the contracts are set, and
this auditor's role and payout address.

One more optional contract: `AntseedTeeAttestationAudits`
(`teeAttestationAuditsAddress`) records which sellers proved a TEE. The migration `M007`
deploys it together with the core contracts. Without its address
`v2-status` shows `TEE attestation audits: not configured`, and everything else works
the same. See [TEE attestations](#tee-attestations).

The audited models are a list built into the CLI (`src/verifier/audited-models.ts`):
each model's service id, the aliases sellers use for it, and its OpenRouter id. A
verifier's config never lists models. It sets the auditor and where the genuine
answers come from:

```json
{
  "verifier": {
    "auditor": "0xYourAuditorAddress",
    "keystore": "~/.foundry/keystores/auditor",
    "referenceEndpoint": {
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKeyEnv": "OPENROUTER_API_KEY",
      "sourceId": "openrouter",
      "trust": "trusted"
    },
    "upstreams": {
      "anthropic": { "type": "anthropic", "baseUrl": "https://api.anthropic.com/v1", "apiKeyEnv": "ANTHROPIC_API_KEY" }
    },
    "models": {
      "claude-opus-5.5": { "upstream": { "name": "anthropic", "model": "claude-opus-5-5" } }
    }
  }
}
```

A model without an `upstream` takes its genuine answers from `referenceEndpoint`
(OpenRouter by default); only list the models you send elsewhere. `antseed
verifier models` prints each model's source, model id, provider pin and contrast models.

`verifier.models.<model>` is optional and only accepts audited models. It can set
`upstream`, `referenceProvider`, `contrastModels`, `excludedDomains`,
`pricing` and `referenceRoute`. Each audited model has built-in contrast
models (OpenRouter ids, never `:free`); `contrastModels` replaces them. Without
either, or with `referenceEndpoint.contrastModelBank` set, they are picked
automatically when a bank is built. Each epoch's bank keeps the contrasts, provider
pin and other settings of its first build; a change applies from the next epoch. `antseed verifier models` shows each model's contrasts and their source. A model list under
`referenceEndpoint.models` (older configs) is rejected. Models can't be turned
off: an auditor audits every model assigned to it, so `enabled` is rejected too.

`verifier run` with no model audits the models assigned to the auditor in the
current epoch and prints the assignment first:

```bash
antseed --config ./audit-config.json verifier run
```

The auditor is `--auditor <address>`, then `verifier.auditor`, then the address
of `verifier.keystore`, then the data-dir identity. `verifier submit` and
`verifier rewards --claim` sign with `--keystore`, then `verifier.keystore`, then
the data-dir identity, and refuse a signer whose address differs from
`verifier.auditor`. `verifier run <model>` and `--all` ignore the assignment.

An audit never pays a seller more than the model costs upstream. At the start of
a run each model's price is resolved (its `upstream.pricing` or
`referenceRoute.pricing`, then `verifier.models.<model>.pricing`, then the
OpenRouter catalog). A seller whose input or output price is above that price
times `verifier.auditPriceRatio` (default 1.0) is skipped with
`price_above_reference` and listed in the published evidence. The limit also holds for
the offer the billing check is sent to. The verifier does
not use `buyer.maxPricing` to choose sellers, but audit requests still pass the
buyer proxy's caps, so set `buyer.maxPricing.defaults` at least as high as the
most expensive reference price.

Every `verifier run` labels its evidence with the current on-chain epoch from the
emissions gate, the epoch `AntseedKbfAuditsV2` checks on submit. When no chain
is reachable it falls back to the UTC-day epoch with a warning; that evidence
cannot be submitted on-chain. The assignment uses the same epoch: every audited
model is audited every epoch, split round robin across the auditors that hold the KBF
role on the auditor registry now. The auditor registry keeps no past epochs, so approving or
removing an auditor changes the split at once, also in the current epoch. Auditors are
sorted by address and models by name, and in epoch `e` model `i` goes to auditor
`(i + e) mod auditors`. `antseed verifier assignment [--epoch <n>] [--epochs <count>]`
shows every auditor's models; any epoch but the current one is a preview with the
auditors approved now. The split is off-chain only: halfway through the
epoch, a model with no audit that counts yet (at least 20% of its sellers got a
SAME or DIFF) goes to the next auditor in its rotation with such an audit this
epoch (from three quarters on, to the one after that), who audits it like its
own; an auditor that shares findings with the others (see below) and then makes no
progress for 12 hours loses its models without an audit at once, and leaves one that its
stand-in is still auditing when it comes back; `verifier assignment` shows these
stand-ins and `verifier run` prints `Stand-in: …`. How far the epoch has come is
read from the chain's latest block. `--auditor` cannot be
combined with `<model>`, `--all`, or `--resume-run`.

## Billing Checks

Every first audit of a seller also checks how it bills. Each check's flag goes to
`AntseedBillingAudits` under its own check bit:

| Bit | Check | Raised by | Points cut |
| --- | --- | --- | --- |
| 0 | Input overbilling | the input overhead check, the billing check | 10% |
| 1 | Output overbilling | the echo check, the billing check | 50% |
| 2 | Impossible cache use | the billing check | 50% |
| 3 | Charged above the signed usage | nothing yet, kept in the evidence only | observed only |
| 4 | Tokenizer mismatch | the tokenizer pre-check | 50% |

The **input overhead check** sends one long fresh text right after the tokenizer
pre-check and compares the total input tokens the seller signs with the model's own
count. It flags a seller above 1% plus 160 tokens when the model's other sellers back
that count. The **billing check** runs last: an agent conversation of 23 short calls in
the API the seller advertises, with its signed input, output and cache use held against
the model's counts. Payments come from the buyer's spend record and are only reported.

`verifier.tokenizerPrecheck: false` turns off the pre-check and the input overhead
check, and `verifier.billing: false` the billing check. Every auditor must use the
defaults, so a run with either needs `--skip-version-check`.

A seller is `CLEAN` when the billing and input overhead checks both passed and no billing
check flagged, `FAULT` when one with a penalty flagged, and `UNDETERMINED` otherwise. A
billing flag never makes a model `DIFF`.

## Submitting Model Audits

Approved auditors submit the current epoch with one transaction per model, and a second
one for its billing results where the deployment has the billing audits and the auditor
holds the billing role:

```bash
antseed verifier submit --dry-run
antseed verifier submit --yes
```

Without `--run-id`, every run of the epoch is merged and the latest result per
model and seller is submitted; `--run-id <run-id>` submits one run only. Running
`verifier run` again in the same epoch continues it: it prints a plan from the
earlier runs, skips finished sellers (SAME, DIFF), retries failures on
the auditor's side every run and seller failures once per epoch, asks close
calls their missing extra questions, audits the sellers whose DIFF from another
auditor waits for this auditor's confirmation, and audits new or previously
skipped sellers. One run retries
what is left in up to `--max-rounds` rounds (default 3), with another
enrollment budget each round, and stops early when nothing is left or a round
makes no progress. `--fresh` ignores the earlier runs, including close calls
waiting for extra questions and an interrupted run's checkpoints, and audits the
sellers of every open audit window again from the start. A closed window stays
closed: its questions may already be public, so the model is audited next epoch.

`verifier run` and `verifier submit` first check that this CLI audits the same
way as the latest `@antseed/cli` on npm (the version `antseed update` installs):
they compare its verifier compat number (`antseedVerifier.compat` in
`package.json`), which goes up only when a release changes how audits work. A
higher compat on npm stops with an update hint; a newer release with the same
compat only prints that an update is available. A release without the field
counts as 0. When the npm registry can't be reached, `run` warns and a real
`submit` stops; `--skip-version-check` skips it.

Each model's submission covers every seller result for that model: `SAME`,
`DIFF`, and `UNDETERMINED`. Only runs audited on the current on-chain epoch can
be submitted. The KBF and the billing contracts reject any other epoch, so submit
before the epoch ends. Results the contract would reject (your own agent, unknown agents,
evidence that no longer matches its hash) are listed as excluded and do not
block the model. Only what changes the auditor's on-chain position is sent.
`verifier submit` prints each result it leaves out with the reason
("claude-opus-5.5 agent 1234: left out: already reported SAME this round") and
their number at the end. The published evidence holds only the results that are
sent, with their own references and audit files, so its results match the
transaction's `resultCount`; a model with nothing left is skipped ("no model
result left to send"). With `--no-publish-ipfs` only the DIFFs and billing FAULTs are held back, since
a confirmer could not read them. A first report, a confirmation of another
auditor's report and a changed verdict are always sent; a report is sent again
only when an auditor revocation stopped it counting, or when the audit is newer
than a DIFF change that started a new report round. Re-running is safe: a ledger under
`<evidenceDir>/submissions/<run-id>/` records each model, a retry after a failed
transaction checks the results again and re-sends the same evidence unless one
of them dropped out, and models already recorded on-chain are skipped. A seller service's SAME or DIFF verdict counts
through the next epoch and then drops out on its own. One report records a SAME;
a DIFF needs two auditors that flag the same check. An UNDETERMINED needs one
report: it clears a SAME and its bonus, but never a DIFF that still counts.
One SAME report replaces a DIFF that still counts, so the CLI holds a recorded
DIFF: it sends no SAME or UNDETERMINED for that service in the next epoch.
Billing works much the same way: a FAULT needs two auditors that flag the same
check, or one for a tokenizer mismatch, a CLEAN or an UNDETERMINED one, and replacing a FAULT that still counts
takes two CLEAN reports. Billing results, like model verdicts, are submitted only
for the current epoch.

A model with a DIFF or a billing FAULT other than a tokenizer mismatch goes to
the other auditors first, so that nobody sees it on-chain before a second auditor
has looked. What follows about a DIFF and a SAME holds for a FAULT and a CLEAN too:

```bash
antseed verifier exchange
```

`exchange` reads what the other auditors shared, signs this auditor's finished
audits that have a DIFF and shares them, and submits the audits that are ready.
`verifier watch` runs it every 10 minutes, also while a long `verifier run` goes
on. The auditors find each other in the DHT and connect directly; what they send
is encrypted for the auditors approved now. `watch` listens on TCP port 6883
(`verifier.channel.port`) while it runs and asks your router to open it. If the
port stays closed, your auditor still calls the others, and one auditor with an
open port is enough for all. `exchange` by itself only calls the others.
The IP address `watch` runs on is public: anyone can look it up under your auditor
address. A seller that knows it can recognise your audits, so audits must reach
sellers from another IP address and another wallet.

The whole model is held, on both contracts, its evidence
is uploaded encrypted, and its question set is retired. The next auditor in the
rotation that was heard from in the last hour audits the seller, at least an hour
after the DIFF was shared. If it flags the same check, finds SAME or stays undecided,
both audits go out in one transaction. An UNDETERMINED doesn't cancel the DIFF:
it waits on-chain, and the next auditor is asked. With no
answer after 24 hours, or with less than 24 hours left in the epoch, the first
audit goes out alone. Any auditor can send the audits of one that went offline;
each audit is credited to the auditor that signed it. An audit that nobody could
send within two more hours lapses: it no longer counts, and its auditor's next
`exchange` prepares it again. When no other auditor can be
reached, `verifier submit` sends every audit as it is, except one the others already
have, which still waits for its answer.
`verifier.channel.enabled: false` turns the sharing off.

A DIFF sent alone is one auditor's report, and the contract records it only once a
second auditor confirms it with the same check (`antseed
verifier assignment` shows each model's confirmer). The contract counts payout
addresses, not keys: auditors that share a payout address are one auditor, so they
never confirm each other or audit each other's sellers, and a result one of them already
reported is not sent again.
After a submit the CLI lists the results still waiting for another auditor (`agent 1234: DIFF 1/2`). Auditors don't recheck their own DIFFs; the
confirmer's independent audit is the second check.

To read other auditors' evidence through your own IPFS gateway, pass
`--ipfs-gateway <url>` to `verifier run` and `verifier submit`. If you use
`verifier watch`, it passes the URL to both steps for you.

```bash
antseed verifier watch --ipfs-gateway https://gateway.example.com/ipfs
```

Use the gateway's HTTP or HTTPS base URL, including its path (usually `/ipfs`).
Leave out credentials, query strings and fragments. Keep secrets out of the
path too, since error messages can include the URL.

The CLI appends the CID and file path to the URL and uses only that gateway.
Without the flag it tries `ipfs.io`, `gateway.pinata.cloud` and `dweb.link` in
order. The verifier checks the evidence against the on-chain hash either way.
Publishing to Pinata still requires `PINATA_JWT`.
On a local fork, `verifier.testPublication` takes precedence and requires both
the chain RPC and the test gateway to be local.

Every seller of a model gets the same questions: the auditor's question set for
the model and epoch (`<banksDir>/<model>/epochs/<epoch>/set.json`, method
`epoch-shared-set-v1`), with two extra sets for close calls. Unless the run uses
`--no-enroll`, the model's first run of the epoch builds it from new questions
in the epoch's own bank (`<banksDir>/<model>/epochs/<epoch>/bank.json`, up to 4
builds); it is never used after its epoch. A pinned OpenRouter provider that
OpenRouter no longer lists for the model is left out of the epoch's pin, and when
none is left one listed provider is pinned in its place (same quantization first,
then by tag), the same on every auditor. Each model is audited once per epoch in an audit
window (`<evidenceDir>/epochs/<epoch>/windows/<model>.json`): the first run fixes
the window's sellers, later runs only retry them and finish their close calls,
and `verifier submit` sends the model once the window closes (every seller
finished, or less than 45 minutes left in the epoch). A seller that came online
later gets no result that epoch; an undecided one is submitted UNDETERMINED.

`verifier run` and `verifier submit` also write
`<evidenceDir>/epochs/<epoch>/overview.html`: every seller × model from all of
the epoch's runs, merged in submit order, with the reason for each inconclusive
or skipped result in the same words as AntScan. `verifier overview [--epoch <n>]
[--run <ids...>]` rebuilds it.

`verifier rewards --epochs <list>` shows the audit credits and the reward of each
epoch, whether it is claimable, and the payout address it goes to; the current epoch
shows 0 until it ends. Every verification method, model and billing audits alike,
credits one shared pool per epoch, split by credits. `--claim` claims what is claimable on `AntseedVerificationRewards`,
one transaction per epoch. An epoch becomes claimable once it has ended and the
contract's claim delay is over (0 by default, so as soon as the next epoch starts). The reward always goes to the auditor's payout address,
so the auditor key can claim for a separate wallet (`claimAuditorRewardFor`). One payout address gets at most the
per-auditor cap (20% by default); the rest of a capped reward goes to the emissions
reserve in the same claim.

`verifier epoch record [--epoch <n>] [--force]` records the current epoch's first block on
`AntseedEpochBoundaries`, where it is configured. Anyone may do it, so the auditors take
turns: the CLI sends the transaction only when it is this auditor's turn, and `--force`
sends it anyway. A first block can be proven for about 27 minutes after the epoch starts, so
the turns change at 13 and 20 minutes. `verifier watch` does it at every tick that submits.
`verifier epoch show [--epoch <n>]` prints an epoch's start time and recorded first block.

`verifier profile` shows your public auditor profile on the auditor registry;
`--name`, `--icon` and `--url` set it (each flag replaces its field, `""` clears
it; links must be `https://` or `ipfs://`). It signs like `verifier rewards
--claim`, and only auditors with a role on the auditor registry can set one. `--auditor <address>` shows
another auditor's profile.

### TEE attestations

An auditor with the TEE role on the auditor registry can also report which sellers run in a TEE.
`AntseedTeeAttestationAudits` confirms a level once two payout addresses report the same
level and image for the same seller in the same epoch. `FULL_STACK` then adds 25% to the
points of the seller and its buyers, and `NODE` is recorded without a bonus. A TEE report
never lowers anybody's points and earns no auditor credits.

```bash
antseed verifier tee attest --peer <peerId>              # check one seller and report its level
antseed verifier tee attest --all                        # every discovered seller that advertises a TEE
antseed verifier tee submit --agent <id> --result <file> # report from a verification result file
antseed verifier tee status --agent <id>                 # settings, and an agent's attestation; signs nothing
```

`tee attest` needs your running buyer, which makes the check itself. The record of each
check is saved in `<evidenceDir>/tee`, and its hash goes on-chain with the report. A check
that could not judge the seller reports nothing. `verifier watch` runs `--all` at the end of
every tick that submits when the contract is configured. `--all` checks a seller your payout
address already attested in the current round again only once a day, and `--peer` always. If
its level or image changed, the new report replaces the earlier one; the same result is not
sent again. A NONE is a vote of its own that neither replaces an attestation nor is replaced
by one.

A NONE (an attested seller failed the check) goes to the other auditors first, since one alone
only warns the seller. `verifier exchange` shares it, every other auditor in reach with the TEE
role checks the seller once with its own buyer, and two NONEs go on-chain in one transaction.
Without a second one, its author checks the seller again after 24 hours: it drops the NONE if
the seller passes and sends it alone if not. If the agent's round changed meanwhile, the author
drops it and checks again. Without another auditor in reach, with a NONE on-chain already, or in
the epoch's last 24 hours, it is sent right away.

You can't report on a seller owned by you, by your
payout address or by another key with that payout address; `tee attest` doesn't check such a seller.

`tee submit` takes a JSON file with these fields:

| Field | Value |
| --- | --- |
| `level` | `0` (NONE, a vote to revoke), `1` (NODE) or `2` (FULL_STACK) |
| `imageDigest` | the approved image as `0x` and 64 hex digits; `null` for a NONE |
| `reason` | what the check found |
| `inconclusive` | `false` when the check judged the seller's TEE; required for a NONE |
| `upstreamAbsent` | required for a NODE while the seller's FULL_STACK is live: `true` when the seller sent no usable evidence for its model provider, so nothing is reported yet; `false` when that evidence was checked and failed |
| `agentId`, `owner` | the agent and the wallet that owns it; for a NONE, the owner its attestation is for |
| `epoch`, `round` | the epoch and the agent's round from before you asked the seller for evidence |

`tee status --agent <id>` prints the epoch, the round and the attestation's owner. A file
without `agentId`, `owner`, `epoch` or `round`, or with values that no longer match the chain,
is refused, so evidence from before an attestation was cleared or revoked can't restore it.
The records `tee attest` saves have every field they need.

## Checking Other Endpoints

`verifier check` reuses the latest published audit for a model to check any
OpenAI- or Anthropic-compatible endpoint, such as another network or a provider's
own API:

```bash
VERIFY_API_KEY=... antseed verifier check meta-llama/llama-3.3-70b-instruct \
  --base-url https://api.example.com/v1 --target-model their-model-id
```

It finds the newest `ModelAudited` event for the model on-chain, downloads its
evidence from IPFS, checks the evidence against the on-chain hash, and audits the
endpoint with the largest KBF reference the audit published. Pass
`--audit ipfs://<cid>` to use a specific audit without a chain lookup. Use
`--protocol anthropic` for Messages-API endpoints. Exit codes are 0 for `SAME`,
2 for `DIFF`, and 3 for `UNDETERMINED`. Results stay local and are never
submitted on-chain.

## Model Audits With Reference Enrollment

Audits use the epoch's question set and make reference-building calls only
when a selected model has no set for the epoch yet, or its set isn't calibrated.
This is on by default; `--no-enroll` turns it off. A model whose bank isn't ready
is then not audited, and the run audits the others and exits with an error:

```bash
antseed --config ./audit-config.json verifier run gpt-6.2-sol --max-enrollment-requests 1000
```

The request budget is **per build and round** (2000 unless `--max-enrollment-requests`
sets it) and includes retries. A build that runs out continues from its
checkpoint in the next round or run with another budget, up to a total per build
of `referenceMaxRequestsPerBuild` (default: 3 times the budget), which counts
the requests of earlier runs. One model can need several builds in a run for its
epoch question set. It is a request limit, not a dollar spending cap.
Probe growth also respects `referenceMaximumProbeCount` (default 500) and the
configured no-progress limit. An assigned or `--all` run applies this process to
each model with eligible sellers; it can therefore spend up to the per-model limit for each.

An epoch's bank retains its enrolled probes and self-test answers. New stable
candidates are checked against the existing contrasts, with preference given to
probes distinguishing failing contrasts. Existing contrast models are not replaced
with easier ones. A model whose question set for the epoch is ready causes no
enrollment calls; incompatible enrollment settings fail before new model calls. A model without
this epoch's question set after its builds is not audited in that run.

`--resume-run` repairs never enroll.
Failed enrollment retains compatible cached requests for a bounded retry. No
seller audit starts for a model whose enrollment failed. Use explicit local
`verifier.banksDir`, `verifier.referencesDir`, and `verifier.evidenceDir` settings
when existing operator artifacts must not be changed.

## Metrics

Expose a Prometheus-compatible endpoint for a buyer or seller:

```bash
antseed --config ~/.antseed/config.json --data-dir ~/.antseed \
  metrics serve --role seller --host 0.0.0.0 --port 9108 --instance my-peer
```

Endpoints:

```text
/metrics
/healthz
/readyz
```

See [Metrics](../../apps/website/docs/provide/metrics.md) for metric names, labels, and operational notes.

## Development

Blockchain access and reward calculations live in `@antseed/node/payments`.
The CLI uses those SDK clients for registration, position discovery, reward
previews/claims, slashing estimates, and confirmed token receipts. Command
parsing, output, actionable instructions, and withdrawal confirmation stay in
the CLI; it has no direct `ethers` dependency.

```bash
npm install
npm run build
npm run dev
```

### Buyer TEE evidence cache

`src/proxy/tee-verification.ts` owns a TanStack Query Core `QueryClient` per
buyer session. CLI routing and Electron's verification control endpoint share
that buyer's cache; separate buyer processes do not share memory. Query Core
stores evidence and deduplicates in-flight checks, with keys containing the
seller ID, selected verifier, and advertised-verifier fingerprint. The renderer
does not need a new query client for this service.

### Router model-list cache

`RoutingModelsCache` in `src/proxy/router-execution.ts` keeps each
routing service's free `GET /v1/routing/models` response in a TanStack Query Core
`QueryClient`, keyed by peer, provider and service. Model lists are reused for
60 seconds, concurrent requests share one models call, and the entry is
removed when a routing attempt fails. A 422 from the router refreshes the
list and retries the ranking once. Paid rank results are not stored in Query Core.

Trust lifetimes remain explicit in the service: successful badge evidence lasts
up to 24 hours from check start, but routing evidence lasts only five minutes.
Transient outcomes are not reused, and each caller recomputes its routing
allowance from its own policy. Query freshness is not routing authorization.
Refreshes hide old success while checking; new failed or unavailable results
replace it. Capability changes, discovery removal, and buyer shutdown remove
queries and prevent late results from restoring evidence.

This headless client has no automatic retries or browser-connectivity pausing.
The service limits actual checks to eight and cached entries to 512, evicting
settled entries rather than pending checks. Timer-based garbage collection is
disabled; the entry bound and buyer lifecycle own cleanup instead. There is no
disk persistence and no per-inference-response proof in this cache.

## fal image services

Use `@antseed/provider-fal-image` to sell fal.ai image models through the OpenAI Images API (`/v1/images/generations` and `/v1/images/edits`), billed per output image. See the [plugin README](../../plugins/provider-fal-image/README.md).

## Native video services

Use `@antseed/provider-venice-video` or `@antseed/provider-fal-video` (fal.ai models) to sell native video services. Buyers can discover them with `GET /v1/models?type=videos` and send native provider requests to the buyer proxy. See [native video integration](../../docs/protocol/spec/10-native-video.md).

## Links

- Node SDK: `@antseed/node` (`../node`)
