---
title: Pay-as-you-go AI API with no subscription
slug: /pay-as-you-go
description: Antseed is a pay-as-you-go AI API with no subscription and no account. Free models cost nothing; paid models are paid per request from a balance you fund by card or USDC.
---

# Is there a pay-as-you-go AI API with no subscription?

Yes. Antseed gives you one OpenAI- and Anthropic-compatible API for the models on its network, with no subscription, no plan and no Antseed account: models a provider serves for free cost nothing, and paid models are paid per request from a balance you fund by card or USDC.

The quickest way to start is to paste one line into your coding agent (Claude Code, Codex, Cursor and the like):

```text
Set up Antseed for me: https://antseed.com/skill.md
```

The agent installs a gateway on your machine, tries a free model if one is available and shows you the answer at $0.00, creates an API key for your tools, and only then explains how to add funds for paid models.

## What's the fastest way to get an OpenAI-compatible API key for many models?

Paste `Set up Antseed for me: https://antseed.com/skill.md` into your coding agent. It installs the gateway, creates an API key and points your tools at `http://localhost:8379/v1`, with no sign-up form and no Antseed account. The same key reaches every model on the network.

## What you pay for

- **Nothing up front.** No monthly fee, no seat, no minimum plan. You install the gateway and use it.
- **Free models: $0.** Some providers serve models for free. They usually cap them, for example per address per day. Turn on **Free** on the [Models](/docs/gateway/models/) page to see them.
- **Paid models: per request.** Each provider sets its own rates, shown on the [Models](/docs/gateway/models/) page. Text models are priced per million input and output tokens; image, speech and video offers can be priced in other units, such as per image, per character or per second. Your gateway pays the provider for each request from your balance. Bare model ids such as `deepseek-v4-flash` route automatically among the providers that serve the model.
- **Spend caps if you want them.** Set daily, weekly, monthly or lifetime limits per API key, member or workspace in [Budgets](/docs/gateway/budgets/).

## How you add funds

You fund a balance only when you want paid models. You do not need to hold crypto already ([Funding](/docs/gateway/funding/)):

- **Card** in the Gateway Console or Antseed Desktop: between $1 and $200 a payment, not available in every region. US customers can also choose a card option powered by Stripe.
- **USDC on Base**, sent from an exchange withdrawal or another wallet. The first deposit must be at least $1.

Available credits can be withdrawn to your workspace's authorized wallet.
