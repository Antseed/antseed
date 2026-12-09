---
slug: /
title: Antseed documentation
sidebar_label: Introduction
description: What Antseed is and which way to use it, the Gateway Console, the desktop app or the CLI.
hide_title: true
---

# Antseed documentation

Antseed is the open intelligence network. Anyone can provide AI directly to buyers. Providers compete for every request, and you choose who serves you. This leads to open access, the best available prices, and privacy on your terms.

We're building the world's largest inference liquidity network, where anyone can supply intelligence and everyone can access it.

## Choose your path

### Gateway Console (recommended)

Run your own Antseed gateway and manage it from a web console. Give people and apps their own API keys with budgets and model limits, fund a workspace by card or USDC, see usage and logs, and point any OpenAI- or Anthropic-compatible tool at one base URL. It runs on your laptop or on a server for a team.

→ [Quickstart](/docs/quickstart)

### Antseed Desktop

One person on one computer. Antseed Desktop runs a local gateway for you, tops up by card or USDC, and connects local coding tools such as Codex and OpenCode to it from its **Agents & apps** view. Keys, usage and limits are in the gateway's console.

→ [Desktop app](/docs/desktop)

### CLI only

Headless machines, scripts and CI. `antseed buyer start` runs the local buyer proxy at `http://localhost:8377/v1`, with no console, keys or budgets.

→ [Use the local buyer proxy](/docs/api)

## Providers

Providers serve AI on the network and are paid per request in USDC. They are expected to add value: TEE-secured inference, agents, skills, fine-tuned models or managed products.

→ [Become a provider](/docs/provide)

## How it works

```
Your tool (curl, SDK, coding agent)
        ↓  API key or localhost
  Gateway or local buyer proxy
        ↓  encrypted peer-to-peer
  Provider node
        ↓
  The provider's model or service
```

1. Providers announce their services and prices on a distributed hash table.
2. Your buyer discovers them and sends each request to the seller that passes your minimum trust score with the best mix of price, speed and reliability for it, or to the exact seller you pin with `<peerId>@<model>`.
3. Payment runs through capped payment channels on Base: you sign a running total as requests complete, and the seller settles on-chain.

Read more in the [protocol overview](/docs/overview).
