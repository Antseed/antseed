---
slug: road-to-decentralized-antseed
title: "The road to a decentralized Antseed: AIP-7 to AIP-10"
authors: [antseed]
tags: [ANTS, AIPs, staking, rewards]
description: "Four AIPs share ANTS rewards across more sellers, so a new seller with a better offering can compete. What each one changes for stakers, sellers and buyers."
keywords: [Antseed AIPs, AIP-7, AIP-8, AIP-9, AIP-10, ANTS rewards, ANTS staking, decentralized AI inference, liquid inference, seller pools]
image: /img/blog/road-to-decentralized-antseed/og.jpg
date: 2026-12-30
---

![Watercolour: ants run small market stalls of the same size across an open meadow, while one ant puts the roof on a new stall and its first customer already waits.](/img/blog/road-to-decentralized-antseed/cover.webp)

**Antseed is the largest decentralized inference liquidity layer.** Our long-term vision is to build a global, decentralized market for AI inference, where anyone can supply intelligence, anyone can access it, and no single participant controls how it is distributed.

<!-- truncate -->

We believe the future of AI should be powered by thousands of independent sellers, competing on the quality, price, reliability and privacy of the inference they provide. A network where a new seller with a better offering can compete with the largest players from day one.

Getting there requires more than connecting buyers and sellers. It requires an economic model that makes decentralization sustainable as the network grows.

ANTS is at the center of that model. It is there for decentralized liquid inference: access to AI that isn’t tied to one provider or one model. It’s your AI inference to keep, move or pass on.

ANTS rewards exist to grow that network. They bring in sellers providing AI that people really use, buyers with real usage and stakers who back the sellers they trust for the long term. The four AIPs below are how we make those rewards fairer.

Today, ANTS rewards concentrate: a pool with more stake pays its buyers more per dollar, which brings it more usage, which brings it more stake. Over time, this creates a self-reinforcing cycle that favors the largest pools and makes it harder for new sellers to compete.

The more Antseed grows, the more important it becomes to get these incentives right. We want growth to bring more independent sellers, more competition, more choice for buyers and a more resilient network.

**Over the next two weeks, we are taking four important steps toward that vision, one AIP at a time.**

## Our goals

1. **No single pool decides an epoch.** Rewards are shared across many sellers, supporting a more distributed and competitive network.
2. **A buyer earns the same wherever they buy.** Sellers compete on service, price and privacy, not on the size of their stake.
3. **Rewards follow real usage.** Usage that no stake stands behind earns little.
4. **Stake represents a long-term commitment to a seller.** The incentive is to support the growth of a seller over time, rather than chase this week’s best yield.

## The four steps

### [AIP-7](https://aips.antseed.com/aip-7/): The stake-backed usage limit

**Live since 22 December.**

A pool is rewarded for usage only up to what its committed stake backs: 45,000 points per committed ANTS per epoch. Usage above the limit still settles and pays the seller, and its buyers keep 10% of their points. Only stake with more than 10 epochs of lock left counts, so short locks back nothing.

### [AIP-8](https://aips.antseed.com/aip-8/): The pool power cap

**Final. Planned from 31 December (epoch 38).**

A pool’s power counts only up to 15% of the network’s pool power. Power above that adds no reward weight. Pools under 15% are not affected. Stake added to a pool above the cap earns less than the same stake in a pool below it.

### [AIP-9](https://aips.antseed.com/aip-9/): Flat buyer reward weight

**In Last Call until 12 January.**

A buyer is booked with the same reward weight at every pool at or above a reference weight, up to that pool’s usage limit. Sellers and stakers are still weighted by pool power. If it reaches Final, it is planned from 14 January (epoch 40), and the reference is announced with the activation.

### [AIP-10](https://aips.antseed.com/aip-10/): The move weight penalty

**In Last Call until 12 January.**

A position moved to another pool keeps its principal and its lock, and loses 10% of its reward weight. Stake that stays loses nothing. If it reaches Final, it is planned from 14 January (epoch 40). The penalty stays at zero for at least one full epoch after the cap is live, and the notice will name the epoch and its start time in UTC.

## What this means for you

### For stakers

Staking becomes more closely tied to the long-term performance of the seller it supports. A pool’s rewards come from the usage it serves, while its committed stake determines how much of that usage is rewarded.

- Longer locks carry more weight, and only stake with more than 10 epochs remaining backs a pool’s usage limit.
- In pools below the 15% cap, additional stake counts in full and increases the seller’s usage limit. Above the cap, additional pool power contributes no additional reward weight.
- Once AIP-10 is activated, moving a position between pools will reduce its reward weight by 10%, while preserving its principal and lock. Positions that remain in the same pool are unaffected.
- For a max-locked position, the 10% reduction lasts for as long as it stays max-locked. Moves made before the penalty takes effect carry no penalty.

### For sellers

The amount of usage eligible for rewards is directly linked to the stake committed to a seller’s pool. This creates a closer relationship between sellers and the stakers who support them.

Under AIP-9, sellers at or above the reference weight will offer buyers the same reward weight, up to their respective usage limits. This reduces the competitive advantage of having a larger pool and gives greater importance to uptime, verified models, pricing, privacy and quality of service.

### For buyers

Under AIP-9, the size of a seller’s pool will no longer determine buyer reward weight once the reference weight is reached, within the pool’s usage limit.

This gives buyers greater freedom to choose between eligible sellers based on the inference experience itself, without a reward advantage for choosing a larger pool. No action is required from buyers.

## The bigger picture

The strength of Antseed will ultimately be measured by how many independent sellers can build sustainable businesses on top of it, how much real inference demand the network serves, and how distributed that activity remains as it scales.

We want every new buyer to create opportunities for more sellers, every new seller to bring more choice to buyers, and every long-term staking commitment to help expand the network’s capacity to reward real usage.

These four AIPs are part of a broader effort to align the interests of buyers, sellers and stakers around the long-term growth of Antseed.

**Our ambition is to make inference a global, open and liquid resource, with an economic model that becomes more decentralized as it grows.**

AIP-9 and AIP-10 are open for comments until 12 January. Read them and tell us what we got wrong: [aips.antseed.com](https://aips.antseed.com/).
