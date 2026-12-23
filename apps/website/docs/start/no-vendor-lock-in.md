---
title: How do I avoid LLM vendor lock-in?
slug: /no-vendor-lock-in
sidebar_label: Avoid vendor lock-in
description: Keep one OpenAI- and Anthropic-compatible API for the models on the network, with independent providers behind it. Tools on the gateway's supported routes switch models by changing a model name.
---

# How do I avoid LLM vendor lock-in?

Keep one OpenAI- and Anthropic-compatible API for the models on the network, and make sure the providers behind it are independent. Antseed does both: your tools talk to a gateway you run, and each request goes to a provider on the open network that competes for it. No single company sits in the request path, and there is no Antseed account to lose.

The quickest way to start is to paste one line into your coding agent (Claude Code, Codex, Cursor and the like):

```text
Set up Antseed for me: https://antseed.com/skill.md
```

The agent installs a gateway on your machine, creates an API key for your tools and shows you a first answer. You fund a balance only when you want paid models.

## What keeps you free to move

- **Your code stays as it is.** Antseed serves the OpenAI and Anthropic APIs on the routes in [Supported routes](/docs/gateway/api/#supported-routes): `/v1/chat/completions`, `/v1/responses`, `/v1/messages`, the image and speech routes, and the Venice- and fal-format video job routes. A tool that calls one of those routes switches by changing the base URL, the key and the model name, as long as the new model speaks the same API and supports the features you use. A tool that needs a route the gateway does not serve, such as embeddings, keeps that call where it is.
- **Providers compete for each request.** Each provider sets its own price for a model, and the [Models and providers](/docs/gateway/models/) page shows each model's providers and their prices. Your buyer ranks the eligible providers by price, speed and reliability. After a retryable failure before the response starts, automatic routing tries the next eligible provider; it does not move after streaming has started or on a non-retryable error, never when you pinned a provider, and native video jobs do not fail over.
- **Anyone can provide.** Anyone can join as a provider and offer models on the network. A bare model id such as `deepseek-v4-flash` routes automatically among the providers that serve it. `<peerId>@deepseek-v4-flash` pins one provider when you want that one.
- **You choose who serves you.** A routing policy on your gateway allows or blocks providers and seller lists, sets price caps and a minimum trust score, can require TEE or verified providers, and sorts by balanced, lowest price, lowest latency or highest trust. Policies apply at the gateway, workspace, member and API-key level. Each level can only narrow the ones above it, with tighter allowed providers, price caps and trust minimum, and the most specific level that sets a sort order uses it. See [Routing policies](/docs/gateway/routing/).
- **Your gateway, your data.** Keys, budgets, policies and logs live in your gateway's console, on your machine or your server. Deposited USDC is held on Base and withdrawn to your workspace's authorized wallet; [Funding](/docs/gateway/funding/) covers deposits and withdrawals. The protocol, CLI, desktop app and node are open source on GitHub.

## Set it up

Prefer to set it up yourself? Follow the [Quickstart](/docs/quickstart/) to [install the gateway for your user](/docs/quickstart/#on-your-computer), [create an API key without a browser](/docs/quickstart/#without-a-browser) and [send your first request](/docs/quickstart/#send-your-first-request). [Install](/docs/install/) covers servers and Antseed Desktop, and [Gateway API](/docs/gateway/api/) lists the supported routes, base URL and SDKs.

The live count of providers and models is on [Antscan](https://antscan.co).
