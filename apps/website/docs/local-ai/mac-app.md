---
title: Earn with your Mac
slug: /local-ai/mac
sidebar_label: Earn with your Mac
description: Run Antseed Colony to serve a colony pool's encrypted requests on a local model, link your wallet and claim your USDC and ANTS.
---

# Earn with your Mac

Antseed Colony is a menu bar app that joins a [colony pool](/docs/local-ai) and answers its buyers' requests on a model running on your Mac. It shows today's estimated earnings, and you claim what you earn to your own wallet.

## Before a Mac can join

A pool admits a Mac, and a buyer sends it a prompt, only with both of these:

- Apple's device attestation that the Mac has System Integrity Protection on and Full Security boot. The pool's operator runs an MDM server: enroll your Mac in it and turn device verification on (see [What your Mac shares](#what-your-mac-shares)).
- The app's own report that it is hardened: a signed build whose engine runs in confidential mode. The engine attests that only for some models (Qwen3.5 2B so far), so those are the only ones a Mac can serve.

This proves the Mac and its SIP state, not which app runs on it. See [Privacy and verification](/docs/local-ai/privacy#macs).

## Requirements

- A Mac with Apple silicon on macOS 14 or later.
- System Integrity Protection on (the default). A signed build stops serving when it is off.
- The address of a pool to join (`wss://…`), from its operator.
- A wallet on Base for your earnings.

## Install

1. Get Antseed Colony. It is in its first test phase: join the [waitlist](/colony/join) or the [Colony group on Telegram](https://t.me/localai_colony) for the test build. The signed release, notarized by Apple and updating itself, comes next.
2. Unzip it and drag **Antseed Colony** to **Applications**. The test build is not notarized yet: the first time, right-click it and choose **Open**.
3. Open **Antseed Colony**. It lives in the menu bar (the ant icon). Its window opens on the first launch; later, click the ant and choose **Open Antseed Colony** (or **Quit Antseed Colony**). Closing the window keeps it running and earning.

On first launch the app creates its keys. Models run on the bundled [TensorFold](https://github.com/ashhart/TensorFold) engine.

## Join a pool

In the window, enter the pool's address from its operator (`wss://…`) under **Pool**, and choose **Join**. The app keeps the address for later launches; **Settings** (the gear) → **Pool** → **Change** switches to another one.

## What your Mac shares

When it joins, the app tells the pool about the Mac. The pool passes its keys on to buyers, and the signed attestation to each buyer that checks your Mac before sending it a prompt:

- **Every time it joins:** its worker address (the key its earnings are tied to), its encryption and attestation public keys, the name it gives the pool (`Mac` unless you set `--name`), the services and pinned models it runs with their file hashes, and a signed attestation of the app: its signing team and code hash, whether SIP and the hardened runtime are on, and the macOS version. The pool also sees the IP address the Mac connects from.
- **With device verification on, which a pool requires:** the Mac's serial number and hardware UUID, signed into the attestation. It is off unless you start the app with `--device-verification on` or an MDM profile you installed sets `DeviceVerification`. Turn it on only for a pool whose MDM you enrolled the Mac in, so that Apple can [verify the Mac](/docs/local-ai/privacy#macs). The app sends them only to the pool the Mac enrolled with (the first one joined with device verification on, or the one joined when launched with `--device-verification on`); another pool gets neither unless you choose **Share them with this pool** in Settings. That pool then passes them on: the attestation a buyer checks carries them, so every buyer assigned your Mac receives its serial number and hardware UUID.
- **When you link a wallet:** the pool contract records your wallet next to the Mac's worker address, on-chain and public.

The pool never receives requests you send to your own endpoint (see [Use the model yourself](#use-the-model-yourself)).

## Choose a model

Once joined, the app lists the models the pool runs: each service it sells, the exact model pinned for it, and its download size. Pick one. The app downloads that pinned model, checks its files and starts serving it. Models whose weights take more than half your Mac's memory are marked **needs more memory** and can't be picked. A Mac with more than 48 GB can go further: it runs any model that leaves 24 GB free (up to 104 GB of weights on a 128 GB Mac).

A model already complete in the Hugging Face cache (`~/.cache/huggingface`) is marked **On this Mac** and downloads nothing. If you have it somewhere else, such as LM Studio, choose **Use a folder on this Mac…** and pick the folder with its `.safetensors` files. The app checks the files against the exact version the pool pins, copies the matching ones into the cache and downloads only what is missing. A folder with another version or quantization is refused. Your own files are never changed.

The app keeps your choice for later launches. **Settings** → **Model** → **Change** switches to another of the pool's models; the app stops serving while the new one downloads. A pool that pins no models gets the built-in one, `qwen3.5-2b` on Qwen3.5-2B (4-bit MLX).

The window shows the app's status, today's estimated earnings, what the Mac runs (its model, its pool and your endpoint) and what protects the prompts it serves. The switch at the top pauses sharing without leaving the pool, and stays paused when the app starts again (at login, say) until you switch it back on. The gear opens **Settings**: the pool and model, your endpoint and **This Mac**.

## See what it's doing

Once the model is loaded, the **Activity** card shows it live while the window is open: the generation speed (tokens per second) while it answers, and whom it answers (the pool or you), how busy the Mac's GPU is, the memory the model holds, and the prompt and generated tokens since it started.

**Open dashboard** opens the engine's own live page in your browser: its decode and prefill speed, the last five minutes of generation speed, memory, the requests running and waiting, and token totals. It shows numbers only, never a prompt, and the app serves it on this Mac only.

## Use the model yourself

The model the Mac shares can answer your own apps too. In **Settings**, under **Use it yourself**, choose **Turn on**: the app opens an endpoint on this Mac, `http://127.0.0.1:11435/v1`, and shows a key. Use **Copy URL** and **Copy key** to paste them into any app that speaks the OpenAI API (chat completions, completions, responses) or the Anthropic Messages API:

```bash
curl http://127.0.0.1:11435/v1/chat/completions \
  -H "Authorization: Bearer $COLONY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "qwen3.5-2b", "messages": [{"role": "user", "content": "Hello"}]}'
```

- Your requests are yours: they go straight to the model on your Mac, never to the pool, cost nothing and earn nothing.
- It answers only on this Mac (`127.0.0.1`) and only callers with the key. Anthropic-style apps can send the key as `x-api-key`. The setting and key are kept for later launches.
- It serves the model the Mac runs for the pool, under that service's name, whatever model a request names.
- While you use it, and for a minute after your last request, the Mac stops offering its model to the pool, so the pool sends its buyers to other Macs. Using it heavily means earning less. Pausing sharing keeps the endpoint working.
- **Turn off** closes it. The port can be changed with `--local-port`.

## Keep it earning

Under **This Mac** in **Settings**:

- **Open at login** (on from the first launch): the app starts again after a restart, so the Mac keeps earning.
- **Keep awake while sharing** (on): the Mac doesn't go to sleep while it shares with its pool; the display still can. **Only when plugged in** (on) lets a laptop sleep as usual on battery.
- **Check for updates**: the app also checks for new versions once a day and installs them, signed by Antseed, when you agree.

## Command-line options

You don't need these to earn. They are for pool operators and for running a Mac with no one at the screen:

```bash
open -a "Antseed Colony" --args --pool wss://pool.example.com:8790 --name studio-mac
```

| Option | What it does |
|---|---|
| `--pool <url>` | The pool to join, instead of the one saved in the app: `wss://`, or `ws://` only to a pool on this Mac |
| `--service <id>` | The service to serve, instead of the one chosen in the app (default `qwen3.5-2b`) |
| `--model <repo@commit>` | The model that serves it, pinned to a full 40-character commit, instead of the one chosen in the app. The app refuses an unpinned model, since it could change under the service name |
| `--name <text>` | The name the pool's operator sees (default: `Mac`) |
| `--device-verification on` | Share this Mac's serial number and hardware UUID with the pool, so a pool whose MDM you enrolled in can have Apple verify the Mac (off by default; an MDM profile can turn it on with the `DeviceVerification` setting) |
| `--rpc <url>` | The Base RPC the app checks channels and your payout wallet on (default: Base's public RPC and its fallbacks) |
| `--channels <address>` | The Channels contract to check requests against, for a chain other than Base mainnet or Base Sepolia |
| `--data-dir <path>` | Where the app keeps its key file and accounts (default `~/Library/Application Support/AntseedMacWorker`). Each data directory is a separate worker identity |
| `--link-payout <address>` | Sign a payout link for this wallet once joined, for a Mac with no one at the screen (the code is also written to the log) |
| `--log <path>` | Append activity lines to this file |
| `--local-port <port>` | The port of the endpoint for your own apps (default `11435`), when it is turned on |

## Link your wallet

The app's key lives on your Mac; your earnings go to a wallet you choose. Everything happens from the app: the only step outside it is your wallet approving a transaction, on the Antseed payments page the app opens in your browser.

1. Once the app has joined a pool, choose **Link wallet** under **Rewards** in the window. Your browser opens the payments page, served by the app on your Mac.
2. Connect your wallet (a browser extension such as MetaMask, or a mobile wallet through WalletConnect) and choose **Link this wallet**. The app signs the link for that wallet with the Mac's key, and you confirm one transaction that records it in the pool contract.

Linking also moves what the Mac's own key holds to that wallet: its unclaimed USDC and its ANTS from recent epochs (older ANTS stay with the key, and **Claim** sends them to the wallet). The window then shows the wallet under **Payout wallet**; **Change** links another one. Changing the wallet sends future earnings to the new one: what the pool already credited to the old wallet stays there, so claim it with the old wallet.

## Claim

The **Rewards** card in the window shows what the pool owes your wallet: USDC, and ANTS for finished epochs. A finished epoch's ANTS can still grow: when the pool's seller pays you later for an answer from what a buyer's channel held, that pay counts in the epoch the held payment settled in, so the card adds ANTS there, even for an epoch you already claimed. Choose **Claim**, connect the same wallet on the payments page, and confirm the transactions: USDC first, then ANTS. When the pool hasn't pulled its ANTS for some finished epochs yet, the claim pulls them first, as the card notes. The pool's operator can pause new settlements, but never these claims. While ANTS transfers are still closed, the card says so and **Claim** takes only the USDC: the pool keeps the ANTS it owes you until transfers open.

The Antseed desktop app's **Rewards** and the ANTS dashboard (`antseed ants`) also show and claim a linked Mac's earnings, but only on the colony pools they know: those configured for their chain, and those you linked a Mac from in the dashboard itself. Linking from the app doesn't add its pool there, so claim those earnings from the app. To add the pool to the dashboard, start the app with `--link-payout <your wallet>` (once joined, it copies the link code and writes it to its log) and paste the code into **Link a Mac**: when the Mac already pays to that wallet, the dashboard records the pool without another transaction.

## What the app does with requests

- It answers only requests encrypted for it, and checks on-chain that each request's channel belongs to that buyer and that pool before it decrypts the request.
- It serves OpenAI chat completions with tool calls. It refuses input it can't read (images, audio, files) and options it can't honor with a `400` before inference, so a buyer is never billed for a different answer than the one asked for.
- It keeps its decryption and attestation keys in the Secure Enclave, refuses debuggers, and proves its model files by hash to the pool at every launch. See [Privacy and verification](/docs/local-ai/privacy) for what that does and doesn't protect.
- It keeps the key behind its address, which also signs payout links, in the macOS keychain where only the signed app can read it; `keys.json` in its data directory records which keychain item holds it. A development build without the keychain entitlement keeps it in `keys.json`, readable only by you. If the keychain item is ever gone, the app stops and says so rather than starting over as a new worker, so link a payout wallet early: what the Mac earned then doesn't depend on that key.
- It checks that the pool's contract address, where it reads what the pool credited it, holds a contract the network's pool factory created. When it doesn't, the window and **Settings** say **Unverified pool**: such a contract could report earnings it never pays, so the Mac counts no buyer payment that contract reports and serves each channel only the few answers it may run ahead of payment. A pool with no contract, a seller paying from its own address, is noted too. Neither stops the Mac from serving.
- It tells the pool no serial number or hardware UUID unless you turn on `--device-verification` (or an MDM profile does), which you must to join a pool. Once it does, the pool passes them to the buyers that check the Mac (see [What your Mac shares](#what-your-mac-shares)). Its name in the pool is `Mac` unless you choose one with `--name`.
- It keeps each channel's account in `payments.json` in its data directory, readable only by you, so a restart never lets an old payment pay for new answers.

## Build from source

Developers can build the app from the [Antseed repository](https://github.com/Antseed/antseed) with Xcode's command-line tools, Node.js 24 and pnpm. The app bundles the payments page that **Link wallet** and **Claim** open, so build that first (`build:web:standalone` also builds the workspace packages the page uses):

```bash
git clone https://github.com/Antseed/antseed.git
cd antseed
pnpm install
pnpm --filter @antseed/payments run build:web:standalone
cd apps/mac-worker
REQUIRE_PAY_PAGE=1 scripts/build-app.sh
open "build/Antseed Colony.app"
```

`REQUIRE_PAY_PAGE=1` stops the build when the payments page is missing, instead of packaging an app whose wallet steps can't open.

Without a Developer ID the build is signed ad hoc, which is enough to run it on your own Mac.
