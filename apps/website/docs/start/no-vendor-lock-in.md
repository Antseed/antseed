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

The agent installs a gateway on your machine, creates an API key for your tools and, when an eligible free text model is available, shows you a first answer. You fund a balance only when you want paid models.

## What keeps you free to move

- **Your code stays as it is.** If your tool calls a [supported gateway route](/docs/gateway/api/#supported-routes), switch by changing the base URL, API key and model name. The new model must speak the same API and support the features you use. Keep unsupported calls, such as embeddings, on your existing endpoint.
- **Providers compete for each request.** Each provider sets its own price for a model, and the [Models and providers](/docs/gateway/models/) page shows each model's providers and their prices. Your buyer ranks the eligible providers by price, speed and reliability. Automatic routing can try another eligible provider before streaming starts, including after some seller-side request rejections. It does not move after streaming has started, never when you pinned a provider, and native video jobs do not fail over.
- **Anyone can provide.** Anyone can join as a provider and offer models on the network. A bare model id such as `deepseek-v4-flash` routes automatically among the providers that serve it. `<peerId>@deepseek-v4-flash` pins one provider when you want that one.
- **You choose who serves you.** Your gateway's routing policies let you decide which providers are eligible and how they're ranked. See [what a policy can say](/docs/gateway/routing/#what-a-policy-can-say) and [how policy levels combine](/docs/gateway/routing/#policy-levels).
- **Your gateway, your data.** Keys, budgets, policies and logs live in your gateway's console, on your machine or your server. Deposited USDC is held on Base and withdrawn to your workspace's authorized wallet; [Funding](/docs/gateway/funding/) covers deposits and withdrawals. The protocol, CLI, desktop app and node are open source on GitHub.

## Set it up

Prefer to set it up yourself? Follow the [Quickstart](/docs/quickstart/) to [install the gateway for your user](/docs/quickstart/#on-your-computer), [create an API key without a browser](/docs/quickstart/#without-a-browser) and [send your first request](/docs/quickstart/#send-your-first-request). [Install](/docs/install/) covers servers and Antseed Desktop, and [Gateway API](/docs/gateway/api/) lists the supported routes, base URL and SDKs.

The live count of providers and models is on [Antscan](https://antscan.co).
