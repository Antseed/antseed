---
title: Model verification
sidebar_label: Overview
slug: /verify/overview
description: How Antseed checks that sellers serve the models they advertise and bill them correctly, what the results mean, and how they affect routing and ANTS rewards.
---

# Model verification

When you pay a seller for Claude Opus or GLM, you should get Claude Opus or GLM, not a cheaper model sold under the same name. Model verification is how the network checks this. Independent auditors buy from sellers like any other buyer, test the answers, and record the result on-chain, where anyone can look it up.

The first method is the **KBF audit**, which checks the model. **Billing audits**, made in the same run, check that a seller bills what was sent and delivered. More methods will follow. Each records its own results, and one registry combines them into their effect on ANTS rewards.

## How a KBF audit works

Every model remembers obscure facts in its own way, including the ones it gets slightly wrong. Ask two different models for the melting point of tantalum carbide and you will often get two different numbers. Taken over many such questions, that pattern is a fingerprint of the model. KBF stands for Knowledge Boundary Fingerprinting.

For each model, the auditor first asks the genuine model a large bank of these questions, through the model maker's API or OpenRouter. It keeps the questions that tell the real model apart from its look-alikes, and measures how often the real model itself gets them wrong. Then it asks every seller of the model the same set of them, one set per model and epoch, of between 100 and 500 questions: as many as it needs for a reliable result. The questions go ten to a request, and only the wording of the prompt around them changes, picked at random for each request. The auditor compares how often the seller misses with how often the genuine model does.

Audit requests are ordinary paid requests with no special label, and the seller is paid for them like any other traffic.

## What the results mean

| Result | Meaning |
|---|---|
| **SAME** | The seller answered the way the genuine model does. This is strong evidence, not proof. |
| **DIFF** | The seller missed far more often than the genuine model, so it is very likely serving a different model. |
| **UNDETERMINED** | There weren't enough usable answers to decide, usually because the seller returned errors, timed out or sent empty answers. |

A few rules keep this fair:

- One auditor can't mark a seller DIFF on its own. A DIFF is recorded only after a second auditor tests the same seller on its own material and the same check flags it again. By default, a single `SAME` replaces a live DIFF on-chain (the contract owner can raise that quorum); to keep a DIFF standing while the seller fixes its setup, the verifier CLI holds off re-auditing a DIFF service for one epoch (`diffHoldEpochs`), separate from the on-chain quorum. See [Protocol: Model verification](/docs/model-verification) for the exact rules.
- Results expire. A result counts for the epoch it was given in and the next one, so one to two weeks. Sellers are audited every epoch, except during the one-epoch CLI hold after a DIFF, and a seller that fixes its setup recovers once the DIFF expires or a new `SAME` replaces it.
- Each result covers one service: one seller's offer of one model.
- The evidence is public. The questions, the seller's answers and the statistics go to IPFS, and anyone can run the same check again.

The auditors also check how a seller counts and bills tokens. That gives a separate billing result, **CLEAN**, **FAULT** or **UNDETERMINED**, and never changes the model result. A FAULT also needs two auditors that find the same problem, except for a tokenizer mismatch, where exact counts are compared and one auditor is enough. It expires the same way. See [Billing audits](/docs/model-verification#billing-audits).

## What a result changes

**Routing.** A service with a DIFF keeps only 10% of its reputation, so automatic routing stops sending requests to it. The seller's overall trust score is scaled like its points (below), so a DIFF also ranks it lower for its other models, and verified services rank it higher.

**ANTS rewards.** Every settlement with a seller earns points for the seller and the buyer, and those points decide how much ANTS each of them gets. A seller's results scale those points, counting all of its services together:

- Each model with a SAME adds 2%, up to +50% in total. Several services that sell the same model count once.
- Services with a DIFF take away 4% times the number of DIFF services squared, on top of that bonus.

| DIFF services | Effect on points, after the SAME bonus |
|---|---|
| 0 | None |
| 1 | −4% |
| 2 | −16% |
| 3 | −36% |
| 4 | −64% |
| 5 or more | No points at all |

A seller with a live SAME on 6 distinct models and no DIFF earns 112% of its usual points. Its buyers earn 112% too. With those 6 models and 1 DIFF service, both get 96% of that, about 107.5%. Billing findings are recorded and cost no points for now; once the contract owner gives a billing check a penalty, a FAULT on it takes points away and turns the bonus off too. Because staker rewards follow the points of the seller's pool, people staking in that pool see the same effect.

These are the contracts' default settings, and they apply once the points adjustment is switched on. The contracts are [not on Base mainnet yet](/docs/contracts#verification-contracts), and until they replace the current ones there, buyers keep using the current results. The contract owner can change the settings, and a change applies from the next settlement.

Results never touch USDC payments. A seller with a DIFF is still paid for what it served.

## Where to see results

[Antscan](https://antscan.co/view/verifications) lists every audited seller with its SAME and DIFF services, and links each result to its audit and evidence.

## Read next

- [For buyers](/docs/verify/buyers): what verification does for you, and how to check a seller yourself.
- [For providers](/docs/verify/providers): how you are audited, what a DIFF costs, and how to fix one.
- [Become a verifier](/docs/verify): run audits and earn ANTS for them.
- [How audits run](/docs/verify/audits): every step of an audit in detail.
- [Protocol: Model verification](/docs/model-verification): the contracts and the exact rules.
