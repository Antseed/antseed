---
title: How do I avoid LLM vendor lock-in?
slug: /no-vendor-lock-in
sidebar_label: Avoid vendor lock-in
description: Keep one OpenAI- and Anthropic-compatible API in front of every model, with independent providers behind it. On Antseed, changing models means changing a model name, not your code.
---

# How do I avoid LLM vendor lock-in?

Keep one OpenAI-compatible API in front of every model you use, and make sure the providers behind it are independent. Antseed does both: your tools talk to a gateway you run, and each request goes to a provider on the open network that competes for it. No single company sits in the request path, and there is no Antseed account to lose.

The quickest way to start is to paste one line into your coding agent (Claude Code, Codex, Cursor and the like):

```text
Set up Antseed for me: https://antseed.com/skill.md
```

The agent installs a gateway on your machine, creates an API key for your tools and shows you a first answer. You fund a balance only when you want paid models.

## What keeps you free to move

- **Your code stays as it is.** Antseed serves the OpenAI and Anthropic APIs (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`), so the OpenAI and Anthropic SDKs and most tools switch by changing the base URL, the key and the model name. Your prompts and your app don't change.
- **Providers compete for each request.** Each provider sets its own price for a model, and the [Models and providers](/docs/gateway/models/) page shows each model's providers and their prices. Your buyer ranks the eligible providers by price, speed and reliability. When a provider fails before the answer starts, the request moves to the next one; it does not move after streaming has started, and never when you pinned a provider.
- **Anyone can provide.** Anyone can join as a provider and offer models on the network. A bare model id such as `deepseek-v4-flash` routes automatically among the providers that serve it. `<peerId>@deepseek-v4-flash` pins one provider when you want that one.
- **You choose who serves you.** A routing policy on your gateway allows or blocks providers and seller lists, sets price caps and a minimum trust score, can require TEE or verified providers, and sorts by balanced, lowest price, lowest latency or highest trust. Policies apply at the gateway, workspace, member and API-key level, and each level only narrows the one above it. See [Routing policies](/docs/gateway/routing/).
- **Nothing is held for you.** Keys, budgets, logs and funds are in your gateway's console, which runs on your machine or your server. The protocol, CLI, desktop app and node are open source on GitHub.

## Set it up

On macOS or Linux (Node.js 20+), install the gateway for your user and create an API key:

```bash
curl -fsSL https://antseed.com/install.sh | bash -s -- --local
antseed gateway key create --label "my-app"
```

The command prints `API key: antseed_…`; the secret is shown once. Point any OpenAI-compatible tool at `http://localhost:8379/v1` with that key. The [Quickstart](/docs/quickstart/) covers the console, funding and your first request, and [Install](/docs/install/) covers servers and the desktop app.

The live count of providers and models is on [Antscan](https://antscan.co).
