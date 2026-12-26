---
title: One OpenAI-compatible API key for every model
slug: /one-api-key
description: Get one OpenAI-compatible API key that works with many models, Claude, GPT, Gemini and open models alike, through your own Antseed gateway. Your coding agent sets it up from one line.
---

# One OpenAI-compatible API key for every model

An Antseed gateway gives you one OpenAI-compatible API key that reaches the models the Antseed network offers from many providers. Your coding agent sets it up from one line, and you point any OpenAI or Anthropic SDK at its base URL.

It takes a few minutes.

## 1. Give your agent the setup skill

Paste this into your coding agent (Claude Code, Codex, Cursor and the like):

```text
Set up Antseed for me: https://antseed.com/skill.md
```

The agent installs the gateway on your machine, tries a free model if one is available, and creates your first API key. The gateway serves its API at `http://localhost:8379/v1`.

## 2. Add more API keys

The agent made your first key. For more, open **Keys** in the console and click **Create key**, or on the gateway machine:

```bash
antseed gateway key create --label "my-agent" --json | jq -r .apiKey
```

Each key can have its own budget, expiry date and routing policy, so you can tell your apps apart in the logs. See [Calling the API](/docs/gateway/api#create-an-api-key).

## 3. Pick a model and call it

```bash
export ANTSEED_API_KEY="antseed_…"

curl http://localhost:8379/v1/chat/completions \
  -H "Authorization: Bearer $ANTSEED_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-v4-flash","messages":[{"role":"user","content":"Hello"}]}'
```

A model name on its own, such as `deepseek-v4-flash`, lets the gateway pick the provider for each request. A pinned id, such as `<peerId>@deepseek-v4-flash`, always goes to that provider. List what is live with `GET /v1/models` (free), or browse the **Models** page in the console. See [Models and providers](/docs/gateway/models).

In an OpenAI SDK, set `base_url` to your gateway's `/v1` and use the key as the API key. The same endpoint also speaks the Anthropic Messages API, so tools such as Claude Code and Codex work with it too. Setup pages for each tool are under [Integrations](/integrations).

## 4. Fund it, or use free models first

Requests to paid providers are paid in USDC on Base from the workspace's wallet. Fund it by card or USDC in the console under **Wallet & Funding**. Providers marked **Free** answer without any funds, so you can try a request first. See [Funding](/docs/gateway/funding).

## What one key gives you

- Many models from many providers behind one base URL and one key.
- The same key for the OpenAI SDK, the Anthropic SDK and coding tools.
- Budgets, routing rules and usage logs per key, set in the console or the CLI.
- Fallback across providers: a key's [routing policy](/docs/gateway/routing) sets the providers that may serve it, and fallback chains try them in the order you choose.
