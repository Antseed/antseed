---
title: Local AI on Antseed
slug: /local-ai
sidebar_label: Overview
description: Earn from models running on your own hardware, either as your own seller or as a worker in a colony pool that admits only machines that pass its proof.
---

# Local AI on Antseed

A model running on your own machine can serve Antseed buyers and earn USDC for every answer. There are two ways to do it:

| | Run your own seller | Join a colony pool |
|---|---|---|
| **Who it suits** | One machine you keep online, with a public address | Macs, and sealed DGX Sparks (experimental), behind any home network |
| **What you run** | The Antseed CLI with the `local-llm` plugin, in front of Ollama, llama.cpp or another OpenAI-compatible server | Antseed Colony, or `antseed-pool-worker` in front of a sealed inference service |
| **Who stakes, settles and sets prices** | You | The pool's operator |
| **How you're paid** | Settlements go to your seller | The pool contract splits each settlement between its workers; you claim to your own wallet |
| **Guide** | [Earn from your local AI model](/blog/earn-from-your-local-ai-model) and [Become a provider](/docs/provide) | [Earn with your Mac](/docs/local-ai/mac), [Sealed DGX Spark](/docs/local-ai/worker) |

The rest of this section covers colony pools. A pool admits, and a buyer encrypts to, only a worker that passes [the proof](/docs/local-ai/privacy#the-proof): a [Mac](/docs/local-ai/mac) Apple attests, or a [sealed DGX Spark](/docs/local-ai/worker). The two proofs are [not equally strong](/docs/local-ai/privacy#macs).

## Colony pools

A colony pool is one Antseed seller that serves buyers from many worker machines. Workers dial out to the pool, so a worker behind a home router needs no open port. The pool stakes, holds the buyers' payment channels and settles on-chain; buyers see one seller.

```
buyer ──encrypted request──▶ pool seller ──▶ worker
buyer ◀─encrypted answer──── pool seller ◀── worker
```

Three things keep the split honest without trusting the pool operator:

1. **End-to-end encryption.** The buyer encrypts each request for the worker that will answer it, and the worker encrypts its answer back. The pool seller routes ciphertext: it can't read prompts on the way through or claim that another worker answered. See [Privacy and verification](/docs/local-ai/privacy).
2. **Buyer-signed attribution.** Every payment the buyer signs names how much it has paid each worker on that channel.
3. **On-chain split.** The `AntseedColonyPool` contract settles like any seller, reads that attribution, and credits each worker its share of the USDC and of the pool's ANTS emissions. Workers, or the wallets they link, claim directly from the contract.

The contract enforces the split for every payment the pool's seller submits, but only the seller can submit one: workers claim directly what the contract has credited them, not a payment the seller holds back (see [What still takes trust](#what-still-takes-trust)).

### How a worker gets paid

- The pool tells each worker its prices when it joins. On a payment channel, a worker serves a paid service only (a [free pool](/docs/local-ai/run-a-pool#free-pools)'s requests carry no channel and pay nothing).
- Each request carries the buyer's latest signed payment on its channel. A worker serves a channel only while that payment covers its earlier answers there, at most one answer behind, so nobody, the pool operator included, gets more than two unpaid answers out of it.
- An answer cut off after the buyer started receiving it (cancelled, or the connection dropped) isn't paid, since the buyer can't verify an answer without its end. A worker serves a channel at most two such answers in 30 minutes, so cancelling every answer gets almost no work.
- Before it counts a payment, the worker reads the pool contract to see what the pool has already settled and paid it on that channel. When a settlement credited the worker less than the buyer signed, the answers that payment covered are owed again until a later payment or settlement pays for them. They count toward the one-answer-behind limit above like any other unpaid answer, so the buyer's next request is refused only if it would pass that limit.
- Each settlement pays the worker its share after the protocol fee (currently 4% on Base mainnet, set in the Channels contract) and the pool's operator fee (10% by default, 20% at most). Attribution a settlement couldn't cover stays owed and is paid first from the next one. A settlement's unattributed part is held until 7 days after the channel ends (after the pool sees it end, for a channel that ended outside the pool) before it goes to the pool, so the pool's seller can still pay a worker the buyer attributes it to later, even after it closed the channel, ANTS included.
- Workers keep their account of each channel across restarts.

### What still takes trust

- Workers rely on the pool's seller to submit the buyers' payments. Only the seller can settle a channel or pay a worker from what it holds, so a buyer cannot redirect it, and the seller pays only attributions its own checks accepted. If the seller settles an older payment, or never submits the latest, a worker can't submit the newer one itself, and can claim only what the contract credited.
- The operator decides routing. It can stop sending work to a worker, which then leaves for another pool.
- The operator picks which workers get each request, and may run workers itself. A worker it runs reads the prompts routed to it. A buyer can restrict which workers it encrypts for. See [The operator picks the workers](/docs/local-ai/privacy#the-operator-picks-the-workers).
- The machine that answers decrypts the prompt. How far its owner is kept out depends on the proof: a Mac's does not show which app holds the keys. See [Limits](/docs/local-ai/privacy#limits).

## In this section

- [Earn with your Mac](/docs/local-ai/mac): run Antseed Colony, link your wallet and claim.
- [Sealed DGX Spark](/docs/local-ai/worker): serve a pool from a sealed inference service.
- [Run a pool](/docs/local-ai/run-a-pool): deploy the pool contract and run the seller workers connect to.
- [Privacy and verification](/docs/local-ai/privacy): what buyers verify about a worker's machine.

The full protocol is in the [colony pool specification](https://github.com/Antseed/antseed/blob/main/docs/protocol/colony-pool.md).
