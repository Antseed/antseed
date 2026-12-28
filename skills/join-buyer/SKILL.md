---
name: join-buyer
description: Set the user up with their own Antseed gateway and show it working on free models before they spend anything, then connect their coding tools and agents with an Antseed API key and help them fund it for every model. Use when the user asks to install Antseed, try Antseed, become an Antseed buyer, use Antseed from the CLI, route a tool or agent through Antseed, or fund Antseed.
---

# Join Antseed with a Gateway

Set the user up to use AI models from the Antseed peer-to-peer network through their own **gateway**. This file is also served at https://antseed.com/skill.md. Per-tool setup pages live at https://antseed.com/integrations.

The result is an OpenAI- and Anthropic-compatible API at `http://localhost:8379/v1` (or `https://<domain>/v1` on a server), protected by Antseed API keys, plus a web console at `/console` for funding, keys, models and the request log.

## How this setup feels to the user

You do the work; the user watches it work. Keep to this order:

1. **You install everything.** No browser, no account, no wallet.
2. **The user sees a real answer, free.** A free model answers in this chat, with the seller and a cost of $0.00. If a free image model is up, they also get a picture.
3. **The user sees what they have access to:** how many models and providers, and that images, videos and speech are there too.
4. **You hand over the base URL, where the key is saved and a model, and set up the tools they use.** The key itself never appears in the chat.
5. **Only then, the funding message (Step 7):** free now, many more models at discounted prices once they add funds. If you can pay x402 yourself, you top up; otherwise the user picks USDC on Base (a QR code in the chat) or card (the console).
6. **After funding, you ask what matters most** (cost, quality or speed) and set routing to match.

Steps 1–4 never wait on the user except for the tool question. Talk in short lines and lead with results.

## Step 0: Check where you are running

The gateway is a program that keeps running on a computer or server. Before Step 1, check that you can install it on one that stays up:

- **You can run shell commands on a machine that stays up**: carry on with Step 1. This includes a coding agent on the user's computer, a session the user drives from their phone while it runs on their computer (remote control), and an agent with its own server, such as Hermes or OpenClaw. Run `uname -s` to confirm: `Darwin` or `Linux` is fine. With no desktop session (a server), use `where: server`.
- **You can run commands, but in a temporary sandbox** (a cloud session that is deleted when the chat ends, which its own instructions or environment usually say): the gateway, its wallet and the key would be lost with it. Do not install there; treat it as the next case.
- **You cannot run commands at all**: a chat app on a phone, or a chat on the web with no computer behind it. Do not pretend to install anything and do not print the steps for the user to type. Say it in one short message:

  > Antseed runs your own gateway on a computer or server that stays on, and I can't reach one from here. Two ways to go on:
  > 1. **Later, on your computer:** open your coding agent there (Claude Code, Codex, Cursor…) and paste: `Set up Antseed for me: https://antseed.com/skill.md`
  > 2. **Now, on a small server:** I'll guide you through renting one and setting it up from your phone, and you then use it from anywhere.

  If they pick 1, stop there. If they pick 2, guide them one step at a time, waiting for each to be done:
  1. Rent a small Linux server (1 vCPU and 1–2 GB of RAM are enough) with Ubuntu, from any cloud provider they like. Never pick a provider, a plan or a price for them.
  2. Point a hostname at the server's IP address (an `A` record at their domain's DNS), so the gateway can serve HTTPS. Without a hostname it is reachable only on the server itself, which is no use from a phone.
  3. Open inbound TCP ports 80 and 443 in the provider's firewall (and the server's own, if it has one), so the certificate can be issued and the phone can reach it. Keep every other port closed, 8379 and 8377 included.
  4. Open the provider's web console (in the browser) or an SSH app on the phone, and run the server installer for HTTPS at a hostname from Step 1.
  5. Ask only whether it finished, and have them open `https://<host>/console` on the phone to check it loads (they don't sign in yet). Never ask for the installer's summary: it holds the `admin` API key and can hold a one-time console setup link, and both stay with the user, out of the chat. If a setup link was pasted anyway, have them make a fresh one later (`sudo antseed gateway console-link`) and open it themselves.
  6. Then go on from Step 2 with `$BASE` = `https://<host>`: the user runs each command you give them and pastes the output back, and you never ask for a secret. For funding (Step 7), card works best from the phone: `sudo antseed gateway console-link` on the server, and they open the link themselves.

  Their agents, scripts and phone apps then use `https://<host>/v1` with an Antseed API key. See https://antseed.com/docs/gateway/server.

## Picture

```
Your tool / agent  →  gateway :8379 (API keys, budgets, console)  →  buyer :8377  →  Antseed P2P  →  Provider peer
```

- The gateway checks the API key, applies budgets and routing policies, logs the request and hands it to the buyer. `antseed gateway start` starts the buyer too.
- The buyer discovers providers over the DHT, opens a payment channel per provider and signs a per-request voucher. Providers do all on-chain work; the wallet never needs ETH.
- Payment is per request in USDC on Base, from the workspace's wallet. Funds can come from a card checkout in the console, USDC sent on Base, or an x402 top-up paid by an agent's own wallet. Nothing is prepaid to Antseed.

## Prerequisites

- macOS or Linux, Node.js 20+ and `npm` (the installer handles a Linux server with systemd itself), `curl` and `jq`.
- No account and no funds. Models that a seller serves for free work right away.

## Parameters

Use these values; ask the user only for what you cannot infer:

- `where`: `local` (default: this computer) or `server` (an always-on Linux host)
- `domain`: for `server`, a hostname whose DNS points at the server, to serve HTTPS. Without it the gateway listens only on the server.
- `tools`: what to connect, asked in Step 6: `claude-code`, `codex`, `opencode`, `cursor`, `hermes`, `openclaw`, `python`, `curl` or `any` (any OpenAI-compatible client)

Below, `$BASE` is the gateway's address without `/v1`: `http://localhost:8379` locally, and on a server the `Base URL:` from the installer's summary with its `/v1` taken off. That is `https://<domain>` with a domain. Without one it is a loopback address that only tools on that server can use; for others, see "Agents on another machine" in Step 6. On a server installed with an encrypted wallet passphrase, run CLI commands as `sudo antseed …`.

## Step 1: Install and start the gateway

Install without opening a browser: the console comes later, when the user funds.

```bash
curl -fsSL https://antseed.com/install.sh | ANTSEED_INSTALL_NO_OPEN=1 bash
```

- **macOS, a Linux desktop session or WSL**: installs `@antseed/cli` with npm for this user (no sudo), starts `antseed gateway start` in the background and waits until the buyer has discovered sellers. Add `--local` to force this anywhere: `… | ANTSEED_INSTALL_NO_OPEN=1 bash -s -- --local`.
- **Linux with systemd and no desktop session (e.g. over SSH)**: runs the server installer with `sudo`, which installs the gateway and buyer as services. Use the commands below instead of the one above. The installer's summary includes a first API key labelled `admin`, shown once. That key is the user's: do not use it for tools, and keep it out of the chat by sending the output to a private file and reading it with the secrets masked:

  ```bash
  LOG="$(mktemp ~/antseed-install.XXXXXX)" && (      # a new file each run, readable only by this user
    set -o pipefail
    curl -fsSL https://antseed.com/install.sh | bash -s -- --domain <host> > "$LOG" 2>&1   # without a hostname: --server
    rc=$?      # not "status", which zsh reserves
    sed -E 's/antseed_[A-Za-z0-9_-]+/antseed_…/g; s|(/setup#)[^[:space:]]+|\1…|g' "$LOG"
    echo "Full output: $LOG (installer exit status $rc)"
    exit "$rc"
  )
  ```

  If the status is not 0, the gateway is not ready: tell the user what the masked output says went wrong and fix that before Step 2.

  If the masked summary has an `API key:` line, tell the user now that their `admin` key is in the file named after `Full output:`, on the server: they open the file in their own terminal, save the key in their password manager and delete the file. Never read the key out or ask for it.

  Never read that file unmasked, and never delete or overwrite one from an earlier run: it can hold the only copy of the `admin` key. See https://antseed.com/docs/gateway/server.

The local installer prints a console setup link. **Do not show it to the user yet and never open it yourself.** It expires in an hour; Step 7 makes a fresh one.

Manual alternative (any machine with Node.js):

```bash
npm install -g @antseed/cli
antseed gateway start          # also starts the buyer; run it in the background and keep it running
```

Installs take 1–3 minutes; use a long timeout. Right after start the buyer is still discovering sellers: a model it has not found yet answers `503` with `Retry-After`. Wait a few seconds and retry.

## Step 2: Check the balance and choose free first

The Default workspace pays from the buyer's `default` wallet:

```bash
antseed buyer balance --json
# {"address": "0x…", "walletUSDC": "0.00", "depositsAvailable": "0.00", "depositsReserved": "0.00"}
```

- **`depositsAvailable` and `walletUSDC` are both zero** (a new user): turn on **free sellers first**, so automatic routing tries a free seller before a paid one:

  ```bash
  antseed gateway settings set-buyer --prefer-free on
  ```

  The buyer applies it at once. It ranks free sellers first and blocks nothing, so nothing needs undoing after a deposit. The test requests below use a key that cannot spend at all (Step 4).
- **Either is above zero**: the user already has funds (USDC in the wallet is deposited by the running buyer on its own). Skip free first: do Steps 3–6, then go straight to Step 8.

## Step 3: Create an API key

```bash
save_key() (      # save_key <name> <label> [options]: saves a new key in ~/.antseed/<name>-key.secret, never over one that is there
  set -o pipefail; umask 077; F=~/.antseed/"$1"-key.secret; LABEL="$2"; shift 2; mkdir -p ~/.antseed
  [ ! -e "$F" ] || { echo KEY-EXISTS; exit 0; }
  antseed gateway key create --label "$LABEL" "$@" --json | jq -er .apiKey > "$F.new" && mv "$F.new" "$F" && echo KEY-SAVED || { rm -f "$F.new"; echo KEY-FAILED; }
)
check_key() {      # check_key <key file>: prints the key's id and limits, or the gateway's error code; free, and reaches no seller
  printf 'header = "Authorization: Bearer %s"\n' "$(cat "$1")" | curl -s -K - "$BASE/v1/key" \
  | jq -c 'if .data then (.data | {id, label, limits: (.limits | map_values(.limit_usd))}) else .error.code end'
}
save_key first "<first tool, or 'My agent'>" --allow-topup
check_key ~/.antseed/first-key.secret      # note the id, for limits
```

`KEY-EXISTS` means an earlier setup saved a key there, and tools may still read that file. If `check_key` prints its details, use that key and leave its limits as they are. If it prints an error code, the key belongs to another gateway or no longer works: leave the file alone, save a new key under another name (`save_key second …`) and use that name wherever this skill says `first-key`. If it prints nothing, no gateway answers at `$BASE`: fix that first.

Read the secret from that file whenever you need it (`ANTSEED_API_KEY="$(cat ~/.antseed/first-key.secret)"`). Never print it, in the chat or in a command's output. Give a new key no spend limit: a $0 limit would keep refusing paid models after the user funds. `--allow-topup` lets whoever holds the key add funds to the wallet with x402 (Step 7); top-ups only add money, they never spend it.

## Step 4: The first answer, free

Pick a free text model that automatic routing will use (free, and with a trust score of at least 60, the default minimum; automatic routing also skips a new seller that has no score yet). Prefer one that can use tools, so it also suits coding agents:

```bash
export ANTSEED_API_KEY="$(cat ~/.antseed/first-key.secret)"
curl -s "$BASE/v1/models" -H "Authorization: Bearer $ANTSEED_API_KEY" > /tmp/antseed-models.json
jq -r '[.data[] | select(.type == "text" and any(.peers[]; .inputUsdPerMillion == 0 and .outputUsdPerMillion == 0 and ((.effectiveReputationScore // 0) >= 60)))]
       | (map(select(.capabilities.tool_use == true)) + .) | .[0].id // empty' /tmp/antseed-models.json
```

If nothing comes back, the buyer may still be discovering sellers: wait 30 seconds and run it again. If there is still no free model, say so in one line and skip the rest of this step. Still do Steps 5 and 6, without the test requests: the user picks a model from Step 5's list for their tools, and it works once they have added funds.

Make a second key for the test requests, with a $0 spend limit. The gateway sends such a key to free sellers only, for text and images, and refuses the request when there is none. The key from Step 3 has no limit, and a model with a free seller can have paid ones too, so a test with that key could cost money:

```bash
( set -o pipefail; umask 077; F=~/.antseed/check-key
  antseed gateway key create --label "Setup check (free only)" --total-limit 0 --expires-in-days 1 --json > "$F.json" \
  && jq -er .id "$F.json" > "$F.id" && jq -er .apiKey "$F.json" > "$F.secret" && echo CHECK-KEY-SAVED || { rm -f "$F.id" "$F.secret"; echo CHECK-KEY-FAILED; }
  rm -f "$F.json" )
```

On `CHECK-KEY-FAILED`, send no test request until it is fixed. If a test request finds no seller, wait and try again, or use another free model. Never repeat it with another key.

The request goes to a seller on the network, so send this fixed prompt, translated if the user writes in another language. Never put anything about the user, their files or the current folder in it. Stream nothing; keep the reply small:

```bash
jq -n --arg model "<free model>" --arg prompt "Write a four-line poem about ants carrying seeds." \
  '{model: $model, max_tokens: 300, messages: [{role: "user", content: $prompt}]}' \
| curl -s "$BASE/v1/chat/completions" -H "Authorization: Bearer $(cat ~/.antseed/check-key.secret)" -H "Content-Type: application/json" -d @- \
| jq -r '.choices[0].message.content // .error.message'
```

Then read the request from the gateway's log:

```bash
antseed gateway logs --key "$(cat ~/.antseed/check-key.id)" --limit 1
# time  tag  status  key  model  seller  latency  in/out tokens  cost
```

Show the user, in a few lines: the answer, the model, the seller (the shortened peer id from the log), the response time and **cost: $0.00**. One sentence: "That ran on a seller in the Antseed network, through your own gateway, for free."

### A free picture, when there is one

```bash
jq -r '[.data[] | select(.type == "image" and any(.peers[]; .maxImageUsdPerImage == 0 and ((.effectiveReputationScore // 0) >= 60)))] | .[0].id // empty' /tmp/antseed-models.json
```

If that prints a model, make one picture with this fixed prompt, again with nothing about the user or their project in it, and save it; never print the base64:

```bash
jq -n --arg model "<free image model>" --arg prompt "A friendly ant carrying a glowing seed, flat illustration" '{model: $model, prompt: $prompt, n: 1, response_format: "b64_json"}' \
| curl -s "$BASE/v1/images/generations" -H "Authorization: Bearer $(cat ~/.antseed/check-key.secret)" -H "Content-Type: application/json" -d @- > /tmp/antseed-image.json
PICTURE="$(mktemp -d)/antseed-first-image.png"      # outside the user's project
jq -r '.data[0].b64_json // .images[0] // empty' /tmp/antseed-image.json | base64 --decode > "$PICTURE"
[ -s "$PICTURE" ] && echo "$PICTURE" || echo NO-PICTURE
rm /tmp/antseed-image.json
```

On a local machine open it (`open` on macOS, `xdg-open` on Linux); on a server give the path. If it prints `NO-PICTURE` or no image model is free, skip it silently: images come up again in Step 5.

## Step 5: Show what the network offers

Count the live catalog and show it as a short list. Never quote numbers from memory or from this file; the network changes all the time.

```bash
jq '{
  providers: ([.data[].peers[].peerId] | unique | length),
  types: (.data | group_by(.type) | map({
    type: .[0].type,
    models: length,
    providers: ([.[].peers[].peerId] | unique | length),
    free_models: (map(select(any(.peers[];
      (.type == "text" and .inputUsdPerMillion == 0 and .outputUsdPerMillion == 0)
      or (.type == "image" and .maxImageUsdPerImage == 0)))) | length),
    examples: (map(.id) | .[0:4])
  }))
}' /tmp/antseed-models.json
```

Leave out the `decision` type (routing services). Present it like this, with the real numbers:

> **What your gateway can reach right now**
> - **Text:** N models from M providers, K of them free right now: e.g. `deepseek-v4-flash`, `kimi-k2.6`, `gpt-oss-120b`
> - **Images:** N models, e.g. `qwen-image`
> - **Videos:** N models, priced per second of video
> - **Speech:** N models
>
> Use a model by its id and the gateway picks the best provider each time, failing over when one drops.

For one model's prices and providers: `antseed gateway routing preview --model <id>`. Use the model ids that are actually in the list. `rm /tmp/antseed-models.json` when done.

## Step 6: Hand over, then set up the user's tools

Give the user everything in one block. Say where the key is, never the key itself: anything in the chat stays in its transcript, and whoever reads it could use the key.

> **Your Antseed gateway**
> - Base URL: `$BASE/v1` (Anthropic-format tools: `$BASE`)
> - API key: "<label>", saved in `~/.antseed/first-key.secret`. To see it, run `cat ~/.antseed/first-key.secret` in your own terminal, not in this chat.
> - Model: `<free model>` (with no free model: the one they pick, "once you add funds")
> - Console: `$BASE/console` (you'll open it when you add funds)

Then ask **"What do you want to use it for?"** and offer what people use Antseed for:

| Use | What you set up |
|---|---|
| Coding agents: Claude Code, Codex, OpenCode, Cursor | the tool's config, below |
| Always-on agents: Hermes, OpenClaw | the `hermes-antseed` / `openclaw-antseed` skill |
| Your own app or script | `OPENAI_BASE_URL` + key; one key per app, each with its own budget and routing |
| Images and videos | `gh skill install Antseed/antseed antseed-images` and `antseed-videos` |
| A second opinion from another model | `gh skill install Antseed/antseed antseed-ask` |

Set up only what the user picks. For each tool, start with its key:

1. **Give it a key.** Use the one from Step 3, or make the tool its own, so its usage shows up separately in the log. Use the two commands from Step 3, with what it says about `KEY-EXISTS`:

   ```bash
   save_key <tool> "<tool>"
   check_key ~/.antseed/<tool>-key.secret
   ```

   Cursor, Hermes and OpenClaw: go to their own sections now. For every other tool, carry on:

2. **Write its config**, below, with that key file and the model. Where an example says `http://localhost:8379`, write the value of `$BASE`.
3. **Ask the gateway, not the tool.** A coding tool adds the user's own instructions, memory and project to its requests, and those would go to a seller. Send one fixed request yourself instead, with the $0 key from Step 4:

   ```bash
   ask() (      # ask <path> <JSON body>: prints the status and, on a failure, the gateway's error code and Retry-After
     OUT="$(mktemp -d)"
     STATUS="$(printf 'header = "Authorization: Bearer %s"\n' "$(cat ~/.antseed/check-key.secret)" | curl -s -K - -D "$OUT/headers" -o "$OUT/body" -w '%{http_code}' "$BASE/v1/$1" -H "Content-Type: application/json" -d "$2")"
     echo "$STATUS"
     if [ "$STATUS" != 200 ]; then
       jq -c '.error | {type, code, limit, resets_at} | with_entries(select(.value != null))' "$OUT/body" 2>/dev/null
       grep -i '^retry-after:' "$OUT/headers" 2>/dev/null
     fi
     rm -rf "$OUT"
   )
   CHAT="$(jq -n --arg model "<free model>" '{model: $model, max_tokens: 64, messages: [{role: "user", content: "Reply with OK."}]}')"
   ```

   Run only the one for the API format the tool uses:

   - OpenAI-compatible tools and SDKs: `ask chat/completions "$CHAT"`
   - Claude Code and the Anthropic SDK: `ask messages "$CHAT"`
   - Codex: `ask responses "$(jq -n --arg model "<free model>" '{model: $model, max_output_tokens: 64, input: "Reply with OK."}')"`

4. **Say what that shows, and no more.** `check_key` showed that the gateway accepts the tool's key, and `200` that it answers in the tool's format. It does not show that the tool read its config or that the tool's own model answers, so don't call the tool ready: tell the user it is set up, that their first message in a new session of the tool is the real test, and that the message shows up in `antseed gateway logs --limit 1`. If the wallet has funds, also tell them that messages from the tool can cost money, even with a model that has a free seller. On any other status, look up the error code it printed under Troubleshooting (`000`: nothing answers at `$BASE`), fix it and ask again before you hand the tool over. If Step 4 found no free model, or no free seller answers now, skip this request and say that the setup is not fully checked yet.

When the tools are done, or the user wants none, remove the test key if you made one: `antseed gateway key revoke "$(cat ~/.antseed/check-key.id)" && rm ~/.antseed/check-key.id ~/.antseed/check-key.secret`. To set up another tool later, make a new one as in Step 4.

Then go on to Step 7 right away: unless the user already has funds, the setup is not finished until you have sent its funding message.

Models: a bare id (`deepseek-v4-flash`) lets the gateway pick the provider and fail over. `<peerId>@<model>` pins one provider; use it only when the user asks to pin. Until the user funds, use the free model from Step 4.

### Any OpenAI-compatible tool or SDK (Python, JS)

```bash
export OPENAI_BASE_URL=http://localhost:8379/v1
export OPENAI_API_KEY="$(cat ~/.antseed/first-key.secret)"      # the key file you gave this app
```


```python
from openai import OpenAI
client = OpenAI()      # reads OPENAI_BASE_URL and OPENAI_API_KEY
r = client.chat.completions.create(model="deepseek-v4-flash", messages=[{"role": "user", "content": "Hello"}])
```

### Cursor

Cursor sends some requests from its own servers, so it cannot reach `localhost`. It needs a gateway with a public HTTPS address: a server with `--domain` (Step 1), or a tunnel to this computer. Without one, say so in one line and set up their other tools.

With one, the user enters the settings themselves, as https://antseed.com/docs/tunnels#use-it-with-cursor shows: the public base URL ending in `/v1`, the model id, and the key, which they copy from the key file in their own terminal, never through this chat. A request from this machine says nothing about Cursor, so leave it as not yet checked until the user has sent a message from Cursor and it shows in `antseed gateway logs --limit 1`.

### Anthropic-format clients (Claude Code, Anthropic SDK)

The base URL has **no** `/v1`. Use a bearer token (`ANTHROPIC_AUTH_TOKEN` / `authToken`), not `ANTHROPIC_API_KEY`, which is sent as `x-api-key` and rejected by the gateway.

For Claude Code, add a command to the user's shell profile (`~/.zshrc` or `~/.bashrc`). It reads the key file each time, and plain `claude` stays as it was. Set the tool's model in all three places, or Claude Code sends background tasks and subagents to other models:

```bash
claude-antseed() {
  ANTHROPIC_BASE_URL=http://localhost:8379 \
  ANTHROPIC_AUTH_TOKEN="$(cat ~/.antseed/first-key.secret)" \
  ANTHROPIC_MODEL=deepseek-v4-flash \
  ANTHROPIC_DEFAULT_HAIKU_MODEL=deepseek-v4-flash \
  CLAUDE_CODE_SUBAGENT_MODEL=deepseek-v4-flash \
  claude "$@"
}
```

### Codex

Use a preset as the model: `@preset/<slug>` is a model with default parameters and a routing policy, so changing models later is one command and no config edit:

```bash
antseed gateway preset create --slug coder --name Coder --model <free model>
```

If it answers that the preset exists, look at it with `antseed gateway preset show coder`. Use it as it is only if an earlier setup made it (name `Coder`, no system prompt); otherwise create one with another slug and leave that one alone.

Then add a command to the user's shell profile (`~/.zshrc` or `~/.bashrc`), with the key file you gave Codex. Plain `codex` and `~/.codex/config.toml` stay as they were. The key's variable is Codex's own, because the image, video and ask skills read `ANTSEED_API_KEY` and may have a different key:

```bash
codex-antseed() {
  ANTSEED_CODEX_API_KEY="$(cat ~/.antseed/first-key.secret)" \
  codex -c 'model="@preset/coder"' -c 'model_provider="antseed"' \
    -c 'model_providers.antseed.name="Antseed gateway"' \
    -c 'model_providers.antseed.base_url="http://localhost:8379/v1"' \
    -c 'model_providers.antseed.wire_api="responses"' \
    -c 'model_providers.antseed.env_key="ANTSEED_CODEX_API_KEY"' "$@"
}
```

Tell them to open a new terminal and start it with `codex-antseed`. If they want plain `codex` or the Codex app on Antseed too, that changes their default: ask first, copy `~/.codex/config.toml` to a new backup file, and follow https://antseed.com/integrations/codex.

### OpenCode

Follow https://antseed.com/integrations/opencode, with `$BASE/v1` as the `baseURL` and the key read from the file you gave OpenCode. If the user already has an `opencode.json`, copy it to a new backup file and add the `antseed` provider to it; change nothing else in it.

The `antseed claude | codex | opencode` wrappers target the local buyer proxy and send a placeholder key. Against the gateway, configure the tools as described here.

### Hermes and OpenClaw

Use the dedicated skills, which cover their provider schemas: `skills/hermes-antseed` and `skills/openclaw-antseed` in the Antseed repository. **Ask before you start either one**, and tell the user what it does:

- It changes the agent's model provider to Antseed.
- It sends real requests through the agent, which carry the agent's own instructions and memory to a seller. They use the agent's normal key, so **on a wallet with funds they can cost money**, also with a model that has a free seller.
- Hermes only: it first tries a few models with a fixed prompt, which can cost money too. Then it tests the agent on Antseed before the switch and again after it. If the switch fails, it puts the old settings back and tests the previous provider once.

If they say no, do not start the skill and change nothing: the agent stays as it is.

If they say yes, hand the base URL and key over as files. Never ask the user for a key, paste one or type one into a command:

```bash
(
  DIR=~/.antseed/openclaw      # or ~/.antseed/hermes
  : "${BASE:?set BASE first}"
  [ -n "$(check_key ~/.antseed/first-key.secret)" ] || { echo "stop: define check_key again (Step 3), or no gateway answers at $BASE"; exit 1; }
  mkdir -p "$DIR" && chmod 700 "$DIR"
  NOW="$(date +%Y%m%d%H%M%S)"      # each earlier setup keeps its own copy
  for f in base-url api-key; do [ ! -e "$DIR/$f" ] || cp -p "$DIR/$f" "$DIR/$f.before-$NOW" || exit 1; done
  printf '%s\n' "$BASE/v1" > "$DIR/base-url"
  [ -s "$DIR/api-key" ] && check_key "$DIR/api-key" | grep -q '"id"' \
  || ( umask 077 && cat ~/.antseed/first-key.secret > "$DIR/api-key" )      # or the agent's own key file; a key that works stays, with its limits
  chmod 600 "$DIR"/api-key*
  echo "saved in $DIR; earlier files, if any, end in .before-$NOW"
)
```

Then skip the parts that ask for a key or set up a gateway: in `openclaw-antseed`, copy OpenClaw's config file to a new `<file>.before-antseed-<date and time>` and start at "Configure OpenClaw service provider"; in `hermes-antseed`, do "Snapshot and note the current model" and go on from "Pick models that actually answer". If the agent already had an `antseed` provider and the setup fails, put back the copy or the snapshot and this run's `.before-…` files instead of removing the provider. See https://antseed.com/docs/agents.

### Image, video and ask skills

They call the gateway when these are set, in the shell profile the user's agent reads:

```bash
export ANTSEED_PROXY_URL=http://localhost:8379     # no /v1
export ANTSEED_API_KEY="$(cat ~/.antseed/first-key.secret)"
```

### Agents on another machine

A local gateway is only reachable on its own machine. For agents elsewhere, run the gateway on a server with `--domain` (Step 1), or move the local one there: https://antseed.com/docs/gateway/migrate.

## Step 7: Add funds for every model

Skip this step when Step 2 found the user already has funds, unless they ask to add more; then go to "If they say yes" below.

Once the tools work, send this as its own message, word for word. It is Antseed's own wording: do not shorten or rephrase it, only translate it if the user writes in another language.

> You can use Antseed for free right now. Antseed has many more models, at discounted prices, once you add funds. Want to add funds?

If not, stop here: everything keeps working on free models.

**If they say yes.** Before anything moves, note the balance: `depositsAvailable` from `antseed buyer balance --json`. Never suggest an amount; the user names it. The money comes only from the user, by one of the ways below: never look for funds any other way (faucets, minting, test accounts, raw chain calls). Then pick the first way that applies:

**1. You have x402.** Check your own tools, not the user's machine: a tool that pays x402 requests from a USDC wallet on Base (for example Coinbase AgentKit's `make_http_request_with_x402`, a Coinbase wallet or another x402 client). Do not install one. If you have it, say so, ask how much, and pay with it:

- `POST $BASE/v1/key/topup`, header `Authorization: Bearer <the API key>`, JSON body `{"amount_usd": "<amount>"}`.
- The gateway answers `402` with what to pay; your x402 tool pays it and repeats the request. `200` with `topped_up_usd` means the payment went through: the credits are the amount less a $0.05 network fee, and usually arrive within a minute. `202` with `"status": "pending"` means it has not landed yet: wait the `Retry-After` seconds and send the same payment again (it is charged at most once). Tell the user, then check the balance (below) before you rely on them.
- A top-up is $2–$500. On `credit_limit_exceeded` the error names the most it takes now: tell the user and ask again.

**2. No x402.** Ask: **"Pay with USDC on Base, or by card?"**

- **USDC on Base:** run `antseed buyer deposit --no-watch` and copy its QR code and address into your reply, inside a code block, exactly as printed. Never leave the QR code out or tell the user to run the command: it is plain text made for chat, and the user scans it from your message with a phone wallet. The first deposit must be at least $1.05: the $1 minimum plus the $0.05 network fee. Base only, never another network. The running gateway moves it into the credits by itself within a minute or two.
- **Card:** run `antseed gateway console-link` and give the user the link it prints. They open it, click **Create a passkey** (or **Sign in with a wallet**), then **Wallet & Funding → Add funds → Card** ($1–$200, not in every region). Whoever claims the console owns the wallet, so **never open the link yourself**. On a server without `--domain`, they first forward the port: `ssh -N -L 8379:127.0.0.1:8379 <user>@<server>`. If the console already has an owner, `console-link` prints its URL instead.

When the user says they paid, or the x402 top-up answered `200`, say the payment is confirmed and the credits are on their way. Then check `antseed buyer balance --json` every 30 seconds until `depositsAvailable` is above the balance you noted before the payment (a card payment can take a few minutes). Then tell them the balance and go on. A new wallet's credits have a limit that grows as it is used: USDC above it stays in the wallet (`walletUSDC`) until there is room, so say so if part of the payment shows there. If `walletUSDC` shows a payment that arrived but stays below $1.05, and the credits do not rise, it was too small to deposit: tell the user how much more to send instead of waiting. A `walletUSDC` of 0 means the payment has not arrived yet: keep waiting.

## Step 8: Ask what matters most, and set routing

Ask one question: **"What matters most to you: lowest cost, best quality, or speed?"** Before you apply the answer, run `antseed gateway routing show` and `antseed gateway settings show`: these settings hold for every key and tool on the gateway. If a sort order or free first was already set before this setup, show the user what would change and ask. Then apply it:

| Answer | Commands | Model advice |
|---|---|---|
| Lowest cost | `antseed gateway routing set --merge --sort price` (keep free first on) | keep the current model |
| Best quality | `antseed gateway settings set-buyer --prefer-free off` and `antseed gateway routing set --merge --sort trust` | offer a stronger model from Step 5's list: larger, with reasoning, and show its price with `antseed gateway routing preview --model <id>` |
| Speed | `antseed gateway settings set-buyer --prefer-free off` and `antseed gateway routing set --merge --sort latency` | keep the current model |
| Not sure | `antseed gateway settings set-buyer --prefer-free off` and `antseed gateway routing set --merge --sort balanced` (the default ranking) | keep the current model |

`--merge` keeps any other routing rules already set. Quality comes mostly from the model; the ranking only chooses among the providers of that model, so say that when the user asks for quality. If they change model, update the tools from Step 6 (for Codex: `antseed gateway preset update coder --model <id>`).

Offer a spending limit for the key, with an amount the user chooses: `antseed gateway key limits <keyId> --monthly-limit <usd>` (also `--daily-limit`, `--weekly-limit`, `--total-limit`; `none` removes one).

If the user wanted videos, now is the time: the `antseed-videos` skill quotes every price and asks before it pays.

## Without a gateway (local buyer proxy only)

For a single local tool with no keys, budgets or console, run just the buyer:

```bash
npm install -g @antseed/cli
antseed buyer start             # OpenAI/Anthropic API at http://localhost:8377, no API key
antseed buyer deposit           # paid models only: funding address + QR for USDC on Base
antseed claude --model deepseek-v4-flash
```

For free text models only, start the buyer with its token price caps at zero, so it never routes a text request to a paid seller: `antseed buyer start --max-input-usd-per-million 0 --max-output-usd-per-million 0`. These caps don't cover image models.

The wrappers `antseed claude | codex | opencode` work against it unchanged. Full guide: https://antseed.com/docs/api.

## Safety and Output Rules

- Never show an API key secret in the chat, the server's `admin` key included, and never print one in a command's output. Write it only into the tool configs the user asked for and the `~/.antseed/*-key.secret` files. In commands and examples you show, write `$(cat ~/.antseed/first-key.secret)` instead of the key. Never print wallet private keys, `identity.key`, `ANTSEED_IDENTITY_HEX`, `ANTSEED_PASSPHRASE`, `/etc/antseed/wallet.env` or config files that hold them; refer to them by path.
- In the requests you send to try things out (Steps 4 and 6), never include details of the user, their files or their project. Use the fixed prompts, sent straight to the gateway, not through the user's tools. The one exception is the Hermes and OpenClaw setup in Step 6, after the user's yes.
- Never open a setup, recovery or invite link yourself, and never register a passkey or wallet sign-in for the user.
- Do not expose ports 8379 or 8377 beyond loopback: no `--host 0.0.0.0`, port forwards or ad-hoc reverse proxies. For remote access use the server installer with `--domain`, a Cloudflare tunnel or an SSH forward.
- Never send funds, never suggest funding amounts or spending limits, and never send USDC anywhere except a workspace address shown by the console or the CLI, on Base only. The one exception: an x402 top-up from your own wallet to this gateway's `/v1/key/topup`, of the amount the user named, when the user asks for it.
- Never make a paid request before the user has funded and chosen to: until then use free models only. The model requests you send yourself to test (Steps 4 and 6) always use the $0 key from Step 4, also on a wallet that already has funds. The one exception is the Hermes and OpenClaw setup, after the user's yes to its possible cost. After funding, a single paid image or video still needs the user's yes.
- Do not construct `<peerId>@<model>` unless the user asks to pin a provider.
- Never quote network numbers (models, providers, prices) from memory: read them from `/v1/models` each time.
- Long-running commands (`curl … | bash`, `npm install -g`, `antseed gateway start`) need a long timeout or a background process. Keep the gateway running after setup.

## Verification checklist

- [ ] `antseed --version` prints a version, and `curl -s $BASE/console/api/auth/config` answers
- [ ] A free model answered in chat, and `antseed gateway logs` shows it with cost $0
- [ ] The $0 test key is revoked and its files are gone
- [ ] The user has the base URL, knows where the key is saved, has a model, and saw what the network offers
- [ ] No API key appears in the chat, and no trial request held details of the user's project
- [ ] Each tool the user picked is configured, a minimal request in its API format answered `200`, and the user knows their first message in the tool is the real test (Cursor, Hermes and OpenClaw: as their sections say)
- [ ] Unless the user already had funds, you sent the Step 7 funding message, and funded the way that applies (x402, USDC or card) if the user said yes
- [ ] If the user funded: the balance shows, the routing preference is set, and the user knows that messages from their tools now can cost money (don't send a paid request yourself to check)

## Troubleshooting

- **`401 invalid_api_key` / `key_revoked` / `key_expired`**: wrong, revoked or expired key, or the wrong base URL. Check the `Authorization: Bearer` header; create a new key as in Step 3.
- **`402 antseed_buyer_fault` / `insufficient_deposits`** ("You are out of Antseed credits"): the request went to a paid seller and the wallet has no funds. Without funds, use a model with a free seller (Step 4) and check free first is on (`antseed gateway settings show`); otherwise this is the moment for Step 7.
- **`402` from a paid top-up with `credit_limit_exceeded`**: the wallet's credit limit caps its credits; the error names the most it takes now. Top up that much, or less. **`settlement_unavailable`**: no seller that settles top-ups is reachable yet; nothing was charged, try again later. The paid request can take a few minutes to answer: wait for it, and never sign a second payment while it runs. **`settlement_failed`**: nothing was charged; ask the user before trying again.
- **`501 topup_unavailable`** on `/v1/key/topup`: the gateway runs with `--x402-facilitator off` or a CLI older than default top-ups; update it (`npm install -g @antseed/cli`) and restart it. **`403 topup_not_allowed`**: the key was made without `--allow-topup`; run `antseed gateway key topup <keyId> on`.
- **`429 free_tier_exhausted`**: a free seller's rate limit, or a model that is free only to stakers (`…-free-for-stakers`). Wait, or use another free model.
- **`model_not_found`** ("No policy-allowed peer currently serves model …"): no seller your routing policy allows serves the model. Right after `antseed gateway start` the buyer is still discovering sellers; wait a minute and retry.
- **`503` with `Retry-After`**: the buyer has not found that model yet. Retry after the given seconds.
- **`402 spend_limit_reached`**: a key, member or workspace budget ran out; `error.limit` says which and `resets_at`. Wait, or raise it.
- **`403 model_not_allowed`**: a routing policy allows only certain models. Use an allowed model; `antseed gateway routing show` shows the policy.
- **`502 buyer_unavailable` / `503 spend_tracking_unavailable`**: the buyer isn't running or doesn't match the gateway. Run both from `antseed gateway start` with the same `--data-dir`.
- **No "Sign in with a passkey" button / passkey refused**: the console is open on an IP, plain HTTP or a different hostname than the passkey's. Open it at `http://localhost:8379` or its HTTPS domain, or sign in with a wallet.
- **"This link is not valid"**: the setup link was used, expired or replaced. Run `antseed gateway console-link` again.
- **"Identity at … is encrypted"**: run CLI commands on the server as `sudo antseed …`.
- **Connection refused on 8379**: the gateway isn't running, or runs on another `--port`.
- **Slow first request**: the first request discovers and connects to a provider (5–10s); later ones reuse the connection.

More: https://antseed.com/docs/gateway/troubleshooting.

## References

- Quickstart: https://antseed.com/docs/quickstart
- The gateway: https://antseed.com/docs/gateway
- Models and providers: https://antseed.com/docs/gateway/models
- Calling the API: https://antseed.com/docs/gateway/api
- Funding: https://antseed.com/docs/gateway/funding
- Gateway on a server: https://antseed.com/docs/gateway/server
- Videos: https://antseed.com/docs/videos
- Local buyer proxy API: https://antseed.com/docs/api
- Agents: https://antseed.com/docs/agents
