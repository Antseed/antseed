---
title: Run a colony pool
slug: /local-ai/run-a-pool
sidebar_label: Run a pool
description: Deploy the AntseedColonyPool contract and run the seller that workers connect to, with the reference values they must prove against, pricing, model pins and worker ranking.
---

# Run a colony pool

A pool operator runs one Antseed seller with the `colony-pool` provider. Workers connect to it over a WebSocket; buyers pay it like any other seller; the `AntseedColonyPool` contract splits each settlement between the workers that answered. This guide assumes a working seller: see [Become a provider](/docs/provide) first.

A pool admits only workers that pass [the proof](/docs/local-ai/privacy#the-proof): [Macs](#macs) enrolled in your MDM, and [sealed DGX Sparks](#reference-values) matching a reference.

## 1. Deploy the pool contract

`AntseedColonyPool` fronts your seller on-chain: buyers pay it, and your seller node, as its operator, settles through it. Deploy it from `packages/contracts` in the [Antseed repository](https://github.com/Antseed/antseed) with the chain's `AntseedRegistry` address (listed in [Contracts](/docs/contracts)) and your seller's address as the first operator (`antseed seller status` shows it).

The wallet that deploys the pool becomes its owner, so keep its key out of commands: never pass it with `--private-key`, where other software on the machine can read it from the process list. Import it once into an encrypted Foundry keystore instead. `cast` asks for the key and a password at its prompts:

```bash
cast wallet import pool-owner --interactive
```

Then set the addresses, replacing the example values, and deploy as that account. The script asks for the keystore's password at its prompt:

```bash
export REGISTRY="0x..."   # AntseedRegistry on your chain, from Contracts
export OPERATOR="0x..."   # your seller's wallet address, from antseed seller status

cd packages/contracts
forge script script/DeployColonyPool.s.sol \
  --rpc-url "$BASE_RPC_URL" --account pool-owner --broadcast
```

With a hardware wallet, use `--ledger` or `--trezor` in place of `--account pool-owner`. The script creates your pool through the network's `AntseedColonyPoolFactory` (deploying the factory first if nobody has) and prints the pool contract's address after `pool:`. That address comes from the script's simulation: confirm it against the `PoolCreated` event of the mined transaction (its receipt is in the `broadcast/` folder) before you use it, since another pool created just before yours changes it. Send the owner calls below (with `cast send <pool address> … --account pool-owner`, say) the same way.

Then, as the contract's owner:

- `registerAgent(agentURI)` mints the pool its own ERC-8004 agent, and `registerSeller(agentId)` binds it, which the pool needs before it can open channels. Use that fresh agent rather than transferring in an existing one: an agent brings its stake, recorded points and unclaimed rewards with it. Opening channels currently needs no staked ANTS on Base mainnet.
- Before the first settlement, set your fee recipient and your remainder recipient (the two calls below) to a cold address. Both start as your seller's address, whose key lives on the seller machine, and the fee's USDC is sent to its recipient at every settlement.
- Earning ANTS does need stake. A pool earns points on at most what its committed ANTS back: currently 45,000 points per committed ANTS per weekly epoch on Base mainnet (a point is one micro-USDC of settled usage before verification bonuses or penalties, so $0.045 of usage). Short locks commit nothing: stake with 10 or fewer weeks of lock left earns no points, a 104-week lock counts in full, and locks between count in part. Usage above the cap still settles in USDC but adds no ANTS weight, so once an epoch's cap is reached, that epoch's ANTS go to the workers of the settlements made before it.
- ANTS transfers are open on Base mainnet, so recorded ANTS can be claimed. On a network whose token still restricts transfers, claims wait and fail with `AntsNotTransferableYet` until the transfers open or the pool is whitelisted; `antsTransferable()` tells you which. USDC is never affected.
- `setOperatorFee(feeBps, recipient)` sets your fee (10% by default, 20% at most), taken after the protocol fee (currently 4% on Base mainnet, set in the Channels contract). A change applies at once, to the USDC of later settlements and the ANTS of later pulls. Each settlement's share of an epoch's ANTS follows the points the network recorded for it.
- `setRemainderRecipient(recipient)` names who receives the part of a settlement no worker is attributed (requests no worker answered, and rounding). A settlement's unattributed part is first held for the channel, so a buyer can still name the worker of an answer its signed headroom covered: the pool's operator can pay a worker from it with `attributeHeld` and the buyer's signed authorization while the channel is open and for 7 days after it ends. Only an operator can submit it, since a buyer could sign an authorization that credits an address of its own; workers rely on your seller node to do it. Your seller node submits the latest authorization it accepted from the buyer, after the same checks it runs before paying any worker, from its own key, which must stay an operator of the pool. It then gives what is left to the remainder recipient with `releaseHeld` once those 7 days have passed. When the 7 days start depends on how the channel ended. For a channel closed through the pool, they start at the close. For one that ended outside it (a buyer withdrew after the channel timed out, say), the contract doesn't know when it ended: the first `releaseHeld` only starts the 7 days, and moves nothing. A second call releases after them. `heldReleaseAt(channelId)` shows when, and reads 0 until the 7 days have started. Your seller node makes the first call as soon as it sees the channel end and the second at that time. To release by hand, make both calls the same way.

Workers ask the network's published pool factory whether it created your pool contract, and show any other contract, including one deployed without the factory, as an **Unverified pool**. They keep serving it, but count no payment its contract reports, so each buyer channel gets only the few answers a buyer may run ahead of payment.

Point your seller at the contract with `payments.sellerContract.address` in [Seller configuration](/docs/provide/config#payment-settings), so buyers pay the pool and check that your seller operates it.

## 2. Add the pool provider

```bash
antseed config seller add-provider pool --plugin colony-pool
antseed config seller add-service pool qwen3.5-2b --input 0.05 --output 0.2
```

Every service the pool sells needs a price: workers are paid from what buyers pay, so a pool refuses to start with a free service unless you opt in (see [Free pools](#free-pools)).

Set the pool's settings as environment variables before `antseed seller start`. `COLONY_POOL_SELLER_ADDRESS` is the pool contract address the deploy script printed:

```bash
POOL_ADDRESS="0x..."   # the pool contract, from step 1
export COLONY_POOL_SELLER_ADDRESS="$POOL_ADDRESS"
export COLONY_POOL_RPC_URL=https://mainnet.base.org
export COLONY_POOL_SEALED_SPARKS=/etc/antseed/sealed-sparks.json
antseed seller start
```

Workers then join with `--pool wss://<your host>:8790`. Serve `wss://` directly with `COLONY_POOL_TLS_CERT` and `COLONY_POOL_TLS_KEY`, or put a TLS proxy in front of the port.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `COLONY_POOL_SELLER_ADDRESS` | required | The address buyers pay: the pool contract (or your seller's own address). Workers certify their keys for it |
| `COLONY_POOL_PORT` / `COLONY_POOL_HOST` | `8790` / `0.0.0.0` | Where workers connect |
| `COLONY_POOL_TLS_CERT`, `COLONY_POOL_TLS_KEY` | none | PEM files to serve `wss://` directly |
| `COLONY_POOL_ID` | `antseed-pool` | Name workers sign into their join message |
| `COLONY_POOL_RPC_URL` | none | Reads the contract's operator fee and the Channels contract's protocol fee (every 10 minutes), so the earnings workers see match what it pays |
| `COLONY_POOL_WORKER_SHARE_BPS` | `9000` | Only when the seller address is your own: the share of each paid request credited to workers |
| `COLONY_POOL_PROTOCOL_FEE_BPS` | `400` | Only without `COLONY_POOL_RPC_URL`: the protocol fee, in basis points, taken out of the earnings workers see (`400` is Base mainnet's 4%) |
| `COLONY_POOL_ALLOW_FREE` | `false` | Let a service priced at zero be served for free. Its workers earn nothing for it |
| `COLONY_POOL_ALLOWED_WORKERS` | anyone | Worker addresses allowed to join |
| `COLONY_POOL_WORKER_PRIORITY` | `1` each | Ranking weights, `0xaddress=weight,…`; `2` doubles a worker's score, `0` never routes to it |
| `COLONY_POOL_SEALED_SPARKS` | none | Your own [reference values](#reference-values) for sealed DGX Sparks, beside those Antseed publishes |
| `COLONY_POOL_MDM_*` | none | Your MDM, for [Macs](#macs). Without it no Mac joins |
| `COLONY_POOL_MODELS` | none | The model each service must run, `service=repo@revision`, optionally `#<sha256>` of its files |
| `COLONY_POOL_VERIFY_ON_JOIN` | `true` | Test each newly offered model before routing buyers to it |
| `COLONY_POOL_LEDGER_PATH` | `<data dir>/colony-pool.db` | SQLite file for worker earnings and ranks |
| `ANTSEED_MAX_CONCURRENCY` | `64` | Concurrent requests across all workers |

On/off settings take `true` or `false` (`1` or `0` also work, in any case). The pool refuses to start on any other value.

## Reference values

A worker joins only if its TPM evidence matches a reference you give the pool. `COLONY_POOL_SEALED_SPARKS` is the path of a JSON file listing them:

```json
[
  {
    "chips": ["<SHA-256 of the TPM's endorsement certificate>"],
    "bootPcrs": { "0": "…", "2": "…", "4": "…", "7": "…", "8": "…", "9": "…", "14": "…" },
    "files": [["/usr/bin/…", "sha256:…", true]],
    "dataPaths": ["/var/*"]
  }
]
```

`bootPcrs`, `files` and `dataPaths` are the record of a good boot, which [spark-seal](https://github.com/Antseed/spark-seal)'s `verify.py enroll` writes. Add `chips` yourself: the TPMs of the machines you mean, as lowercase hex without colons (`openssl x509 -inform der -noout -fingerprint -sha256` on the certificate from `tpm2_nvread 0x01c00002`). Only list chips you know are in a Spark: a TPM module anyone can buy gives a certificate from the same maker.

Antseed publishes references in its repository, none yet. Your pool's check admits workers; buyers check each worker again against references of their own, so publish yours where buyers can judge them.

A buyer checks the same proof against its own references. A CLI buyer lists those Antseed doesn't publish in a file of the same format, named in its config:

```json
{ "buyer": { "colonyPoolSealedSparksFile": "/path/to/sealed-sparks.json" } }
```

## Pin the model

Workers report the model each service runs, and Antseed Colony attests a hash of its model files at every launch. With `COLONY_POOL_MODELS`, the pool routes a service only to workers reporting exactly that `repo@revision`. It also sends these pins to every worker that joins, and Antseed Colony offers them to the Mac's owner to pick from (a [Node.js worker](/docs/local-ai/worker) ignores them, so its operator passes the same pins with `--models`), so list each service you want Macs to run, pinned to a full 40-character commit. Add `#<sha256>` to require the attested files too. The pool logs each digest a worker attests, so you can pin the one a known-good Mac reports, or compute it from the model's snapshot:

```bash
cd ~/.cache/huggingface/hub/models--ORG--REPO/snapshots/REVISION
find -L . -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 | shasum -a 256
```

Both are the worker's own report: they catch a wrong revision or drifting files, not a modified worker. A sealed Spark attests no files, so a pin with `#<sha256>` never routes to one.

## Free pools

A pool can serve a service for free, so its workers answer real buyers' encrypted requests for nothing. Prices are per service, so one pool can sell some services free and others paid.

A pool that serves only free services needs no pool contract, no chain reads and no payments. Run the seller with its own address as the pool's (`antseed seller status` shows it):

```bash
SELLER_ADDRESS="0x..."   # your seller's wallet address, from antseed seller status

antseed config seller add-provider pool --plugin colony-pool
antseed config seller add-service pool qwen3.5-2b --input 0 --output 0

export COLONY_POOL_ALLOW_FREE=true
export COLONY_POOL_SELLER_ADDRESS="$SELLER_ADDRESS"
export COLONY_POOL_SEALED_SPARKS=/etc/antseed/sealed-sparks.json
export ANTSEED_ENABLE_SETTLEMENT=false
antseed seller start
```

Leave out `COLONY_POOL_RPC_URL` and `payments.sellerContract`: buyers then encrypt to workers certified for your seller's own address. `ANTSEED_ENABLE_SETTLEMENT=false` runs the seller without payments, so it needs no registration or stake to start.

What each side checks:

- **Buyers** send a free service's request encrypted to workers they have verified, signed and bound to no payment channel, and pay nothing for it. They need a buyer that encrypts to workers (the web SDK does not) and reference values of their own.
- **Workers** serve a request for free only when the buyer's signature is valid, it is bound to no channel, and the pool's prices for that model, which it sends every worker on joining, are all zero. Each request is served once. A sealed Spark's worker can refuse free requests with `--no-serve-free`, or cap them with `--free-per-hour <n>`.

Buyers reach your pool like any seller, so their trust floor applies: by default, automatic routing skips sellers with a trust score below 60 or none, which an unstaked seller doesn't reach. Until you stake, buyers reach your pool by pinning it, as `<peer id>@qwen3.5-2b`.

## Ranking and the Workers panel

The pool sends each buyer its best-ranked workers with a free slot: operator weight × reliability × decode speed relative to the fastest worker on that model, divided by 1 + load. Buyers ask again every 2 minutes, so a worker that joins later gets work too. When a buyer's workers are all busy, its request waits for a free slot, up to 15 seconds. A worker that fails a request is benched for 30 seconds, doubling up to 10 minutes, until it answers again. Ranks survive reconnects and restarts, so a flaky worker can't reset its record by reconnecting.

The seller dashboard's **Workers** panel lists workers in that order, with status, the share of requests answered over 24 hours and 7 days, speed, requests over 7 days, median first byte, online time and estimated earnings.

## Macs

To admit Macs you run your own MDM server ([NanoMDM](https://github.com/micromdm/nanomdm) is supported) and Mac owners enroll in it. Antseed runs no MDM. A Mac joins only when Apple attests it (SIP on, Full Security boot) and its app reports itself hardened; your pool and every buyer check both.

You need an Apple MDM push certificate and Macs with Apple silicon on macOS 14 or later. Enrolling gives you MDM powers over a Mac, which its owner should weigh.

Antseed Colony keeps the Mac's serial number and hardware UUID out of its attestation unless the Mac is enrolled for device verification, and without them the pool can't ask Apple about the Mac. Once they are in it, your pool passes them to every buyer that checks that Mac, with the rest of the attestation, so tell Mac owners before they enroll. Without this a Mac can't join. Push a configuration profile with the managed preference `DeviceVerification` = `true` for `com.antseed.colony` to enrolled Macs (or have their owners launch the app with `--device-verification on`).

| Setting | What it does |
|---|---|
| `COLONY_POOL_MDM_URL`, `COLONY_POOL_MDM_API_KEY` | Your NanoMDM server and its API key |
| `COLONY_POOL_MDM_WEBHOOK_PATH` | Secret webhook path, at least 16 random characters (required) |
| `COLONY_POOL_MDM_WEBHOOK_PORT`, `COLONY_POOL_MDM_WEBHOOK_HOST` | Where the plain-HTTP webhook listens (`8791`, `127.0.0.1`). Put an HTTPS proxy or private tunnel in front of it and point NanoMDM at `https://<proxy>/<path>` |
| `COLONY_POOL_MDM_DEVICES` | Each enrolled Mac bound to the worker you expect on it, `UDID=0xworker,…` (required). Apple attests the Mac, not the worker, so the binding is your word: a worker naming a Mac bound to another is refused |

Apple's attestation proves the Mac and its security state, not which app runs on it: see [Privacy and verification](/docs/local-ai/privacy#macs).
