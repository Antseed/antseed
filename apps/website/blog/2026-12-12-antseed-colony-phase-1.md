---
slug: antseed-colony-phase-1
title: "Antseed Colony: phase 1"
authors: [antseed]
tags: [providers, AI]
description: "Phase 1 of Antseed Colony: Macs join a colony pool, run open models on their own GPU and answer encrypted requests from Antseed buyers."
keywords: [Antseed Colony, Mac AI, local AI, colony pool, Apple silicon, TensorFold]
image: /img/blog/antseed-colony-phase-1/app-window.png
date: 2026-12-12
---

![The Antseed Colony app on a Mac, sharing a Qwen3.5 9B model with a colony pool (sample data).](/img/blog/antseed-colony-phase-1/app-window.webp)

Antseed Colony is starting phase 1.

A Mac's GPU can run a capable open model, and much of the day it sits idle. Colony lets a Mac run that model and serve buyers on the Antseed network, as one of many machines behind a single seller.

<!-- truncate -->

## One seller, many Macs

A colony pool is one Antseed seller that serves buyers from many worker machines. The pool stakes, holds the buyers' payment channels and settles on-chain. Buyers see one seller. Behind it, Macs join and leave as their owners use them.

Workers dial out to the pool, so a Mac behind a home router needs no open port.

```
buyer ──encrypted request──▶ pool seller ──▶ worker (your Mac)
buyer ◀─encrypted answer──── pool seller ◀── worker
```

## Encrypted to the Mac that answers

The buyer encrypts each request for the worker that will answer it, and the worker encrypts its answer back. The pool seller routes ciphertext: it can't read prompts on the way through or claim that another worker answered.

Each Mac proves what it runs. The app attests the exact model checkpoint it serves, a hash of its weight files and its engine's execution witness, and every answer is bound to them.

## Paid by the answer

Every payment a buyer signs names how much it has paid each worker on its channel. The `AntseedColonyPool` contract settles like any seller, reads that attribution, and credits each worker its share of the USDC and of the pool's ANTS emissions. Workers, or the wallets they link, claim directly from the contract.

A worker only keeps serving a buyer whose payments cover its earlier answers, so nobody gets more than two unpaid answers out of a Mac.

## The Antseed Colony app

Antseed Colony is a Mac app. Pick a model, and the Mac downloads it, loads it on its GPU and joins the pool. The window shows what the Mac earns, how fast it answers and what it runs. The screenshot above uses sample data.

It runs the bundled TensorFold engine in its confidential mode, over a private socket with no network port. It keeps the Mac awake only while sharing, and by default only when plugged in. Pause from the window whenever you need the Mac back.

There's also a local endpoint, so the Mac's owner can use the same model from their own apps. While they do, the pool sends its requests to other Macs.

## What's in phase 1

Phase 1 is a testing round with an early group of Mac owners:

- **Mac colony on the Antseed network.** A free colony pool live on the public network. Every model is priced at $0, so testers' Macs answer real requests with no wallet involved.
- **An earning colony on a test network.** The full payment flow on a private test chain running the protocol contracts and the pool contract. Macs earn test USDC and ANTS, link a wallet and claim.

Models in this round:

- Qwen3.5 2B, for any Apple silicon Mac
- Qwen3.5 9B, for 16 GB of memory or more
- Qwen3.8 27B, for 32 GB or more
- GLM-5.3 Flash, for Mac Studios with 192 GB or more

## What comes next

We're using phase 1 to see how real Macs behave as workers: how they come and go, how fast they answer and how the payment flow holds up. Next comes a signed Antseed Colony release and colony pools that pay workers in USDC on Base.

## Join

Want your Mac in the colony? Join the waitlist at [antseed.com/colony](https://antseed.com/colony/join) and follow along in the [Colony group on Telegram](https://t.me/localai_colony).

The guides are in [Local AI](https://antseed.com/docs/local-ai), and the full protocol is in the [colony pool specification](https://github.com/Antseed/antseed/blob/main/docs/protocol/colony-pool.md).
