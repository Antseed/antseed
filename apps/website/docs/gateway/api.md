---
title: Calling the API
slug: /gateway/api
description: Create gateway API keys and call Antseed models from curl, the OpenAI and Anthropic SDKs and coding tools, check a key's usage, top it up, and sell requests without a key.
---

# Calling the API

Your gateway serves an OpenAI- and Anthropic-compatible API at `/v1`. An API key determines who pays, which budgets and routing policies apply, and where the request is logged. Clients normally send their own key; if you [sell requests without a key](#x402-requests), those requests run under a key you choose.

## Create an API key

![The Keys page: each key with its owner, limits, routing, 30-day spend and status](/img/docs/gateway/keys.webp)

1. In the console, open **Keys** and click **Create key**.
2. Enter a **Name**. Optionally set budgets, an **Expires** date, and **Allow top-ups**.
3. Click **Create key** and copy the secret (`antseed_…`). It is shown once; the gateway stores only a hash of it.

Every member can create keys in the workspaces they belong to, up to the number an admin allows them. A key spends from its workspace's wallet. Use the row menu to **Edit**, **Rotate secret** (a new secret, same key, limits and usage) or **Revoke**. Changes apply immediately, even while the gateway runs.

On the gateway host you can do the same from the command line:

```bash
antseed gateway key create --label "CI" --workspace Research --weekly-limit 25
antseed gateway key list
antseed gateway key rotate <keyId>
antseed gateway key revoke <keyId>
```

See [Commands](/docs/commands) for every option.

## Base URL and key

| Setting | Value |
|---|---|
| Base URL | `https://gateway.example.com/v1` on a server, `http://localhost:8379/v1` for a local gateway. The console's top bar shows yours. |
| API key | Sent as `Authorization: Bearer $ANTSEED_API_KEY`. |
| Model | `<peerId>@deepseek-v4-flash` pinned to one provider, `deepseek-v4-flash` for automatic routing, or `<routerPeerId>@<routerServiceId>` to let a routing service choose. See [Models and providers](/docs/gateway/models). |

```bash
export ANTSEED_API_KEY="antseed_…"

curl https://gateway.example.com/v1/chat/completions \
  -H "Authorization: Bearer $ANTSEED_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"<peerId>@deepseek-v4-flash","messages":[{"role":"user","content":"Hello"}]}'
```

The same keys work through a [tunnel endpoint](/docs/tunnels).

### Use a routing service

Name a routing service as the model and it picks the model and provider for each request, among the ones the key's routing policy allows. Add optional router settings in a `routing` object, in the terms of the router's protocol. For an `irp-suggest` router, `cost_quality_tradeoff` goes from `0` (best quality) to `10` (cheapest); without it the router uses its default, `5`:

```bash
curl https://gateway.example.com/v1/chat/completions \
  -H "Authorization: Bearer $ANTSEED_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"<routerPeerId>@<routerServiceId>","messages":[{"role":"user","content":"Hello"}],"routing":{"cost_quality_tradeoff":7}}'
```

With the OpenAI SDK, pass `routing` as `extra_body={"routing": {"cost_quality_tradeoff": 7}}`. `GET /v1/models?type=router` lists the routers the key may use, with the `model` value, `protocol` and accepted `options` for each.

A router counts as a model in the key's policy: a key limited to certain models needs the router's service id in its allow list. Its peer must also pass the policy's provider rules (allow and block lists, minimum trust and reputation, TEE); token and image price caps do not apply to a router, which charges per ranking. A router that is offline answers like an offline provider: `502`, peer not reachable. The router's fee and the inference are both charged to the key. See [Use a routing service](/docs/api/routing#use-a-routing-service).

## Supported routes

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/healthz` | Whether the gateway is up. Needs no key. |
| `GET` | `/v1/models` | Models on the network. With a key limited to certain models, only those. Free. |
| `GET` | `/v1/models/<id>` | One model, with its providers and prices. `404 model_not_found` for a model the network doesn't offer or the key may not use. Free. |
| `POST` | `/v1/chat/completions` | OpenAI-compatible chat completions |
| `POST` | `/v1/responses` | OpenAI Responses API |
| `POST` | `/v1/messages` | Anthropic-compatible messages |
| `POST` | `/v1/messages/count_tokens` | Anthropic-compatible token count. Free. |
| `POST` | `/v1/images/generations` | Image generation |
| `POST` | `/v1/images/edits` | Image editing, one or more images |
| `POST` | `/v1/audio/speech` | Text to speech; returns the audio file |
| `POST` | `/api/v1/video/queue`, `/api/v1/video/retrieve` | Venice-format video jobs |
| `POST` | `/fal/v1/video/queue`, `/fal/v1/video/retrieve` | fal-format video jobs, with the fal endpoint id as `model` |
| `GET` | `/v1/key` | Usage and limits of the calling key |
| `POST` | `/v1/key/topup` | Fund the calling key's wallet with x402 |

Other paths return `404`. An unknown, revoked or expired key returns `401`, and so does a missing one, unless you [sell the request](#x402-requests). For other errors, see [Troubleshooting](/docs/gateway/troubleshooting).

Video routes sit at the gateway's root, not under `/v1`. Queue a job, then poll retrieve with its `queue_id` (fal: `request_id`) until the answer is `video/mp4` instead of a JSON status:

```bash
curl https://gateway.example.com/fal/v1/video/queue \
  -H "Authorization: Bearer $ANTSEED_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"<peerId>@<fal-video-endpoint>","prompt":"A tiny ant carrying a seed","duration":"5"}'

curl https://gateway.example.com/fal/v1/video/retrieve \
  -H "Authorization: Bearer $ANTSEED_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"<peerId>@<fal-video-endpoint>","request_id":"<request_id>"}' -o result.out
```

Retrieve goes to the seller that accepted the job. The video is paid once, on the retrieve that delivers the MP4, and that spend counts against the key's limits. See [Video jobs](/docs/api#video-jobs) for the request fields. Video edits send the source video as `video_url` (inline, up to 64 MiB per request, or a public `https` URL) with `duration` set to its length in whole seconds; see [Edit a video](/docs/api#edit-a-video).

Text to speech uses the OpenAI speech API. List speech models and their voices with `GET /v1/models?type=speech`:

```bash
curl https://gateway.example.com/v1/audio/speech \
  -H "Authorization: Bearer $ANTSEED_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"<peerId>@tts-kokoro","input":"Hello from Antseed.","voice":"af_sky"}' \
  -o hello.mp3
```

It is charged per character of `input`, only when audio comes back, and counts against the key's limits like any other spend. See [Text to speech](/docs/api#text-to-speech) and [Edit images](/docs/api#edit-images).

To attribute requests to your own end users, send the OpenAI-style `user` field in the body, or an `x-antseed-end-user` header. The gateway records it in the request log and does not forward the header.

A response the buyer answered includes `x-antseed-gateway-tag`. That value is the request's tag in the [management API](/docs/gateway/management-api) (`GET /console/api/requests/:tag`). It is not the buyer's `x-antseed-request-id`, which the gateway still forwards unchanged.

## SDKs

**OpenAI SDK** (Python):

```python
import os
from openai import OpenAI

client = OpenAI(base_url="https://gateway.example.com/v1", api_key=os.environ["ANTSEED_API_KEY"])

reply = client.chat.completions.create(
    model="<peerId>@deepseek-v4-flash",
    messages=[{"role": "user", "content": "Hello"}],
)
print(reply.choices[0].message.content)
```

**OpenAI SDK** (JavaScript):

```javascript
import OpenAI from 'openai'

const client = new OpenAI({
  baseURL: 'https://gateway.example.com/v1',
  apiKey: process.env.ANTSEED_API_KEY,
})

const reply = await client.chat.completions.create({
  model: '<peerId>@deepseek-v4-flash',
  messages: [{ role: 'user', content: 'Hello' }],
})
console.log(reply.choices[0].message.content)
```

**Anthropic SDK** (JavaScript). The base URL has no `/v1`:

```javascript
import Anthropic from '@anthropic-ai/sdk'

const client = new Anthropic({
  baseURL: 'https://gateway.example.com',
  authToken: process.env.ANTSEED_API_KEY, // sent as Authorization: Bearer
})

const reply = await client.messages.create({
  model: '<peerId>@deepseek-v4-flash',
  max_tokens: 1024,
  messages: [{ role: 'user', content: 'Hello' }],
})
```

## Coding tools

A provider's panel on the console's **Providers** page generates these for any of its models.

**Cursor and other OpenAI-compatible tools**: paste three values into their model settings.

```text
Base URL:  https://gateway.example.com/v1
API key:   $ANTSEED_API_KEY  (your Antseed key)
Model:     <peerId>@deepseek-v4-flash
```

**Claude Code**: point it at the gateway. The gateway translates its requests for models that speak another API.

```bash
export ANTHROPIC_BASE_URL="https://gateway.example.com"
export ANTHROPIC_AUTH_TOKEN="$ANTSEED_API_KEY"
export ANTHROPIC_MODEL="<peerId>@deepseek-v4-flash"
claude
```

**Codex**: add a provider to `~/.codex/config.toml`. Use a [preset](/docs/gateway/routing#presets) as the model: with a raw model name, Codex can switch to a tool format some providers drop.

```toml
# ~/.codex/config.toml
model = "@preset/coder"
model_provider = "antseed"

[model_providers.antseed]
name = "Antseed gateway"
base_url = "https://gateway.example.com/v1"
env_key = "ANTSEED_API_KEY"
wire_api = "responses"
```

Step-by-step setups for more tools (OpenCode, Pi, the Vercel AI SDK, LangChain and others) are in the [Integrations directory](/integrations); for Hermes and OpenClaw, see [Connect agents](/docs/agents). Each uses the same base URL and key. To launch coding tools against Antseed with one click instead, use the [desktop app](/docs/desktop).

## Dropped connections

A streamed answer keeps generating for 30 seconds after the client's connection drops. When the client sends the same request again in that time, with the same key, the gateway replays the answer from the start and streams the rest as it arrives. It is generated and paid for once. Clients that retry a failed request on their own, as most SDKs and coding tools do, need no setup.

If no retry arrives within 30 seconds, the generation is cancelled, as it is for a client that leaves on purpose. The gateway keeps a compressed copy of each streamed answer only while it is in flight, and deletes it once the answer is delivered or the 30 seconds pass. A very long answer that outgrows the copy limit is cancelled on a drop, as before.

## Check a key's usage and limits

Anyone with a key can read its usage and remaining limits:

```bash
curl https://gateway.example.com/v1/key -H "Authorization: Bearer $ANTSEED_API_KEY"
```

```json
{
  "data": {
    "id": "key_…",
    "label": "Alice",
    "created_at": "2026-10-01T09:12:44.000Z",
    "expires_at": null,
    "topup_enabled": false,
    "buyer_address": "0x…",
    "balance": { "available_usd": "24.500000", "reserved_usd": "1.000000", "pending_usd": "0.120000", "wallet_usd": "0.000000", "credit_limit_usd": "500.000000", "operator": null, "stale": false },
    "usage": { "requests": 42, "spent_usd": "1.204310", "topped_up_usd": "0.000000", "input_tokens": 180233, "cached_input_tokens": 90112, "output_tokens": 20118 },
    "limits": {
      "daily": { "limit_usd": "2.000000", "spent_usd": "0.410000", "remaining_usd": "1.590000" },
      "weekly": { "limit_usd": null, "spent_usd": "1.204310", "remaining_usd": null },
      "monthly": { "limit_usd": null, "spent_usd": "1.204310", "remaining_usd": null },
      "total": { "limit_usd": "100.000000", "spent_usd": "1.204310", "remaining_usd": "98.795690" }
    },
    "held": { "held_usd": "0.300000", "requests_usd": "0.300000", "video_usd": "0.000000" }
  }
}
```

`held` is what counts against the limits on top of what is spent: `requests_usd` for requests in flight (each holds up to the most one request may cost until it is charged) and `video_usd` for videos being priced or accepted and not yet charged. A request is refused once spent plus held reaches a limit.

`usage.requests` counts calls to a model. Listing `/v1/models` or checking a video's status shows in the request log but is not counted.

`balance` is what the wallet paying for the key (`buyer_address`) holds: `available_usd` is free to spend, `reserved_usd` is held for open seller channels, `pending_usd` is the part of it already signed to sellers but not settled yet, `wallet_usd` is USDC in the wallet not yet swept into deposits, `credit_limit_usd` is the most the wallet may hold in deposits, and `operator` is the address its withdrawals and rewards go to. `stale` means the gateway couldn't reach the chain and these are its last known values. `balance` is `null` when the gateway can't read it. Antseed Desktop shows this as its balance, with the local gateway and with a remote one.

### Rewards and savings

```bash
curl https://gateway.example.com/v1/key/rewards -H "Authorization: Bearer $ANTSEED_API_KEY"
curl https://gateway.example.com/v1/key/savings -H "Authorization: Bearer $ANTSEED_API_KEY"
```

```json
{ "data": { "available": true, "address": "0x…", "pending_ants": "12.5", "current_epoch": 30, "transfers_enabled": false } }
{ "data": { "retail_usd": 4.2131, "paid_usd": 1.0204, "saved_usd": 3.1927, "matched_requests": 118 } }
```

`/v1/key/rewards` reports the $ANTS the paying wallet earned from usage, read on the gateway's own chain (`available` is false where rewards aren't live). Claiming needs the wallet's operator, so it happens in the console's Rewards page.

`/v1/key/savings` compares this key's own requests with retail reference prices: what they would have cost at retail, and what they paid. It counts only models with a retail price, free requests at $0 paid. Its usage comes from the gateway's records per model, which keep counting requests the gateway pruned from its log. `data` is `null` when retail prices can't be read (`ANTSEED_COMPARABLE_PRICES_URL`) or no request matched. Both answer `null` rather than an error when they can't be read.

`GET /v1/models` lists the same retail prices per model. A text model the price list names has a `reference_price`, in USD per million tokens:

```json
{ "id": "<model>", "reference_price": { "input_usd_per_million": 1.25, "output_usd_per_million": 5, "cached_input_usd_per_million": 0.125 }, "peers": [] }
```

It is a price to compare with, not one a seller charges: what each seller charges is under `peers[]`. A side the price list doesn't price is left out, and so is the whole field for a model it doesn't name, and for image, video and speech models and routers. The buyer reads the price list in the background when it starts and every 10 minutes after that, so a listing never waits for it: until the first read finishes, or when no price list is set, no model has the field. A read that fails keeps the prices from the last one that worked, and is retried after a minute.

A video model's sellers under `peers[]` each list `videoUsdPerSecond`: the cheapest price per second of video for a plain create (no reference video), as that seller's billing prices it at the resolutions it offers, and `videoUsdPerVideo` when its billing adds a fixed charge per video.

`limits` are the key's own limits (the lower of the admins' and the owner's). Member and workspace budgets can stop a request first; see [Budgets and spend limits](/docs/gateway/budgets).

A key holder can also paste their key on the console's sign-in page for a read-only view of its usage. See [Sign-in](/docs/gateway/sign-in).

## Top up a key with x402

A key holder, or an agent using the key, can add funds to the key by paying USDC on Base with [x402](https://github.com/coinbase/x402), the standard for paying over HTTP. Nobody needs an account, a card or the console: an x402 client such as Coinbase AgentKit, or an agent with its own x402 wallet, pays without any Antseed-specific code. Top-ups add funds; they never change the key's limits.

### Turn it on

The gateway accepts top-ups by default, but only for keys an admin allows:

- **Allow top-ups** in the key's form in the console,
- `--allow-topup` on `antseed gateway key create`, or
- `antseed gateway key topup <keyId> on`.

`GET /v1/key` reports `topup_enabled`. A key paid from the `default` wallet can be allowed too; its top-ups fund that wallet, which every key on it spends from.

On the gateway host, `--topup-min-usd` (default 2) and `--topup-max-usd` (default 500) bound each top-up, and `--x402-facilitator off` turns top-ups off.

### Pay

1. `POST /v1/key/topup` with `{"amount_usd": "5"}` and the key as a bearer token.
2. The gateway answers `402` with a `PAYMENT-REQUIRED` header: USDC on Base (`eip155:8453`), paid to the key's wallet.
3. The client signs the payment and sends the same request again with a `PAYMENT-SIGNATURE` header.
4. The gateway answers with one of these:

| Answer | What it means | What to do |
|---|---|---|
| `200` | The payment is on-chain. The `PAYMENT-RESPONSE` header and `transaction` name the transaction that moved the USDC. | Wait for the credits (below). |
| `202` with `"status": "pending"` | The payment was handed to the network and has not landed yet (after about 45 seconds). | Wait the `Retry-After` seconds, then send the **same** `PAYMENT-SIGNATURE` again. |
| `402` | The payment was refused or did not land. `error` says why, and the table below says whether anything was charged. | Fix what it says. Sign a new payment only when the table says nothing was charged. |

Sending the same payment again is always safe: it is charged at most once, counted once in `topped_up_usd`, and always credits the key it was first sent for. The gateway also records a payment that lands after it answered `202`, even if nobody asks again.

**The credits follow the payment.** A `200` means the USDC reached the key's wallet. Moving it into the wallet's credits is a second transaction, which usually follows within a minute, and is retried until it lands. Before a paid request that needs the new funds, check `balance.available_usd` in `GET /v1/key`.

### When a top-up is refused

| Status and code | Why | Charged |
|---|---|---|
| `403 topup_not_allowed` | The key does not allow top-ups. | No |
| `501 topup_unavailable` | The gateway runs with top-ups off. | No |
| `402 credit_limit_exceeded` | The wallet's credits would pass its credit limit, which grows as the wallet is used. The message says the most it takes now. | No |
| `402 amount_below_minimum` | The amount does not cover the deposit minimum and the 0.05 USDC network fee. The message says the minimum. | No |
| `402 invalid_exact_evm_payload_authorization_valid_before` | The payment expires too soon, or too late. A new payment must stay valid for at least 60 seconds after it reaches the gateway, and at most 6 minutes. x402 clients sign for 5. | No |
| `402 settlement_unavailable` | No seller that settles top-ups is reachable right now. | No; try again later |
| `402 payment_already_used` | This payment was already used: by another transfer, by a gateway that settled it before, or it was cancelled. This gateway did not credit it. | Check where the payment went before you sign another |
| `402 settlement_failed` | The payment expired before it landed. | No |
| `402 unexpected_settle_error` | The facilitator failed while it settled the payment (with a facilitator only). The payment may still land. | Maybe: check on-chain whether the payment's authorization was used before you sign another |

The credit limit is checked against the credits, the USDC already waiting in the wallet, and the top-ups still on their way, so two top-ups at once cannot both take the same room.

### How top-ups settle

By default the Antseed network settles them, so the gateway host needs no account anywhere:

1. The gateway checks the payment, then records it before anyone else sees it.
2. It hands the payment to its buyer, which offers it to a seller that settles top-ups.
3. The seller submits it on-chain, into the key's wallet.
4. The buyer moves the USDC into the wallet's credits like any deposit, for the network's fixed 0.05 USDC fee.

The gateway decides every answer from the chain alone, never from what a seller says. A top-up works once at least one seller on a recent release is reachable; until then the answer is `402 settlement_unavailable`.

To settle through an x402 facilitator instead, pick one on the gateway host. The facilitator sends the payment to the key's wallet, and the buyer moves it into the credits the same way:

| Settlement | `--x402-facilitator` | Credentials |
|---|---|---|
| Antseed network (default) | `network` | None |
| Coinbase CDP | `cdp` | `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET` in the environment |
| PayAI | `payai` | None for its free allowance |
| Any other x402 facilitator | its base URL | Optional token in `ANTSEED_X402_FACILITATOR_AUTHORIZATION` |
| No top-ups | `off` | |

```bash
export CDP_API_KEY_ID="…"
export CDP_API_KEY_SECRET="…"
antseed gateway start --x402-facilitator cdp
```

With a facilitator, the gateway answers `200` or `402` and never `202`.

## Sell requests without a key {#x402-requests}

A client without an API key, such as an AI agent, can buy a single chat request with an [x402](https://github.com/x402-foundation/x402) payment on the Canton Network. You set the price, and the payment goes straight to your Canton party. This is off by default.

Create the key these requests run under. `--new-identity` gives it a workspace and a wallet of its own. The key's limits and price caps bound what the requests can cost you, and nothing is sold while no seller fits them. Allow only sellers you trust: a seller reports the tokens it bills, so one could buy your requests itself and bill more than their price:

```bash
antseed gateway key create --label "Paid requests" --new-identity --daily-limit 5
antseed gateway key policy set <keyId> --max-input-price 0.3 --max-output-price 1.2 --allow-peer <peerId>
```

[Fund](/docs/gateway/funding) the workspace that the first command names, here `paid-requests`, not Default. Select it in the console, open **Wallet & Funding**, and click **Add funds**, **Quick deposit** and **Pay from a connected wallet instead**: this puts USDC on Base straight into its credits. While the gateway sells requests with this key, it uses it for nothing else: a chat or other paid request sent with it gets `403 key_sells_requests`.

Describe the sale in a file, and start the gateway with `--x402-requests <file>`:

```json
{
  "keyId": "<keyId>",
  "facilitator": "<URL of an x402 facilitator for Canton>",
  "network": "canton:mainnet",
  "payTo": "<your Canton party ID>",
  "token": { "id": "USDCx", "admin": "<the token's admin party ID>" },
  "prices": { "deepseek-v4-flash": "0.02" },
  "maxInputBytes": 24000,
  "maxOutputTokens": 2000
}
```

On an installed server, put the file in `/etc/antseed`, readable by the `antseed` user, and add `ANTSEED_X402_REQUESTS=<file>` to `/etc/antseed/gateway.env`. The gateway reads the file and `payments.maxPerRequestUsdc` when it starts, so restart it after you change one of them.

- **Payment:** `token` is taken at one US dollar. `payTo` needs a transfer preapproval for it, and should not be used by another x402 service: a payment doesn't say which service it is for.
- **Price:** each model has a fixed price per request. Here, one seller's answer is estimated at up to $0.0096: 24,000 input tokens (one per byte) at $0.30 per million, and 2,000 output tokens at $1.20. It costs more if a seller reports more tokens. $0.02 covers two answers, but one payment can cost you more: it buys up to five tries, and in each the buyer can pay two sellers, if the first one's answer was empty or got lost. Only the key's limits and the credits in its wallet bound that.
- **Credits:** clients pay before a seller gets their request, so it is sold only while the key's wallet can pay for it. It goes to one of the two best sellers that fit, and to the other if the first fails. Each may take `payments.maxReserveAmountUsdc` ($1 by default) of the wallet's credits, to open a payment channel or to top one up. So keep $2 of credits for every request, until a minute after it ends. With less, a request goes to one seller. With none to spare, it goes to those whose open channels have room for all requests in flight, as long as none of these counts on credits. One that ended less than a minute ago takes room too, until the buyer has signed for that seller's answer. With neither credits nor room, requests are sold only while one of the sellers that fit is free. To know in time, set **Low credits below (USD)** under [Alerts](/docs/gateway/alerts) in the key's own workspace: an alert in Default watches another wallet.
- **Wallet:** the key can't share its wallet with another active key, or use the default one, because other requests could take the credits while a client pays. Until you change that, only free sellers answer. Opening **Chat** in the key's workspace creates such a key: revoke it on the **Keys** page.
- **Sellers:** a request is sold only while one of the sellers that fit can be expected to answer it. That leaves out a seller that is full, keeps failing, gave no answer to its last request less than five minutes ago, asked the key's wallet to come back later, or fails a verification that the key or the buyer asks for. It also leaves out one that is [free only for its stakers](/docs/staked-free-tier#programs-per-model), even if the wallet has a stake. A buyer that is pinned to one seller sells nothing: run `antseed buyer connection clear`, and allow only that seller in the key's policy. The buyer learns a seller's minimum per request only from its answer. If the log says that `minBudgetPerRequest` exceeds the buyer's `maxPerRequestUsdc`, raise that limit or block the seller.
- **Limits:** a request that a paid seller may answer holds `payments.maxPerRequestUsdc` ($0.30 by default) under every spend limit of the key, its owner and its workspace, from just before its payment settles until a minute after it ends. It goes to a paid seller only while that fits, covers the seller's answer, estimated as above, and is no less than the buyer's own `maxPerRequestUsdc`. While nothing is spent, a daily limit of $5 has room for 16 requests at once, and for fewer as the day's spend adds up. With a limit of $0, only free sellers answer, and no room is held. In any case, one payer can have four requests at a time, and all payers together 100.
- **Facilitator:** for example `https://facilitator.ftptech.xyz`. It has to list `exact` for this network in `GET /supported`, with `feePayer` and `synchronizerId` in `extra`, and to name the `payer` when it verifies a payment. It has to answer a payment that it settled before with `invalid_exact_canton_payment_already_settled` and the `transaction`: the gateway asks again when an answer got lost.
- **Requests:** text only, on `/v1/chat/completions`, with `model`, `messages` and `max_tokens`, and optionally `temperature` and `top_p`. Others are refused before any payment, and so are streamed answers.
- **Address:** `--host` has to be `127.0.0.1` (the default), `::1`, `0.0.0.0` or `::`, because the gateway sends each sold request to itself. It doesn't start with another one.
- **Your own nginx:** set `large_client_header_buffers 4 32k`. A payment is a header of about 10 KB.
- **Cloudflare:** it [cuts a connection](/docs/gateway/server#keep-long-running-requests-alive-through-a-proxy) after about 100 quiet seconds, and a client gets nothing until its whole answer is there. Behind it, also with a tunnel, choose a `maxOutputTokens` that sellers can generate in well under that time.

The flow is standard x402 v2:

1. The client sends a request without an `Authorization` header and gets `402` with the price in a `PAYMENT-REQUIRED` header.
2. It sends the request again with a signed `PAYMENT-SIGNATURE` header.
3. Once the payment settles on Canton, the request goes to a seller. The answer has a `PAYMENT-RESPONSE` header.

If a paid request fails, the client sends it again with the same `PAYMENT-SIGNATURE`. A `400`, `413` or `422` usually says what to change in it first. Within a day, one payment buys up to five tries, also after a restart of the gateway, as long as you sell the request at the same price. x402 client libraries sign a new payment for every call, so the client has to keep the header itself.

A complete answer, even an empty one, uses the payment up. If it got lost on its way, the client sends the same request with the same `PAYMENT-SIGNATURE` and gets it again, without another seller being paid. That works for a day, too, as long as you sell the request at the same price. While the first request is still being answered, the client gets a `503` and has to wait. Other requests with a used payment, and any after the last try or after a day, get a `402` with `duplicate_settlement`.

The gateway can't refund a payment: a client left without an answer has to ask you. It names the `transaction` from its `PAYMENT-RESPONSE` header or, if it never got one, its party ID and the time.

For a day, the payment can still buy its answer, so don't refund it yet. Fix what the log says is wrong, and have the client send the same request again with the same `PAYMENT-SIGNATURE`. If the log says `a payment sent before is refused now`, ask whoever runs the facilitator: it hasn't confirmed yet that the payment settled.

Wait until the transfer is 25 hours old: the last request that its payment bought may still be running after a day. Refund it then, if:

1. The transfer is in your wallet.
2. Every try failed. Each has a `gateway sold a request` line in the gateway's log, with the transaction, the payer and the request's tag. It failed if the request log shows a status other than `200` for that tag, or the gateway's log has a `gateway did not answer a sold request` line for it.

If no `gateway sold a request` line names the transaction, the facilitator's answer may have got lost when the payment settled. The missing line alone proves nothing. Refund such a transfer, also after 25 hours, if:

1. The facilitator or the ledger confirms the transaction, with this payer and your price.
2. The gateway's log has a `gateway did not answer a sold request` line for the payer at the time of the transfer, or shows that the gateway stopped then.
3. No later try got an answer. The request log names the payer as the end user: each of the payer's requests with status `200` since then has a `gateway sold a request` line with another transaction.

So keep both logs for at least two days.

## Advanced: buyer identities {#buyer-identities}

These options are only available from the command line on the gateway host.

A buyer identity is a wallet the buyer can pay from. Each workspace pays from one, and the `default` identity is the wallet in your data directory. You can give a single key its own identity, so its spending stays separate from everyone else's:

```bash
# A key with a new wallet of its own
antseed gateway key create --label "Alice" --new-identity --allow-topup

# A key paid by an identity you created earlier
antseed buyer identity create team-a
antseed gateway key create --label "Bob" --identity team-a
```

A key made with `--identity` or `--new-identity` lands in the workspace that pays with that identity, which is created if there is none. List identities and their balances with `antseed buyer identity list --balances`.

On a server installed with an encrypted wallet passphrase, run these as `sudo antseed …` so the CLI can read the passphrase. See [Wallet keys](/docs/gateway/wallet-keys).

### Keep a wallet key in a secret manager

By default an identity's private key is stored in `<data-dir>/buyer-identities/<name>/identity.key`. To keep it in a secret manager, create the identity with `--key-from`:

```bash
antseed buyer identity create team-a --key-from env:ANTSEED_KEY_TEAM_A
antseed buyer identity create team-b --key-from file:/run/secrets/antseed-team-b
```

The value is a hex private key. Only the reference is stored. The buyer reads the key each time it loads the identity, so the variable or file must be available to it; if it is missing, the identity is not loaded and the buyer never falls back to another wallet. This is also how you bring an existing wallet.

### The buyer identity header

The gateway tells the buyer which identity pays with the `x-antseed-buyer-identity` header, set from the key. A value sent by a client is ignored. Talking to the buyer directly, once a gateway control secret exists the buyer accepts an identity other than `default` only together with that secret in `x-antseed-gateway-auth`, and otherwise answers `401 gateway_auth_required`. Clients should pay as an identity through a gateway API key instead.

`antseed buyer identity remove <name>` stops using an identity and archives its key instead of deleting it, since the wallet may still hold credits.

## Where state lives

- `<data-dir>/gateway/gateway.db`: hashed keys, the request log, spend and, for about a day, the answers to [sold requests](#x402-requests) (SQLite).
- `<data-dir>/gateway/stream-resume/`: compressed copies of large streamed answers in flight (see [Dropped connections](#dropped-connections)), one folder per running gateway process. A gateway removes the folders of processes that are no longer running when it starts; nothing to back up.
- `<data-dir>/buyer-identities/<name>/`: each extra identity's wallet key, or a reference to it.

Back up the identity directories, or the secrets they point to: each wallet can hold credits.

Next: [Logs, usage and audit](/docs/gateway/activity).
