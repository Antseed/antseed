---
slug: /model-verification
title: Model verification
description: How Antseed checks that sellers serve the model they advertise. The KBF audit is one of the first of many verification methods on the network, with results on-chain that anyone can repeat.
hide_title: true
---

# Model verification

This page is the technical description. For a plain introduction, see [Model verification](/docs/verify/overview), with guides [for buyers](/docs/verify/buyers) and [for providers](/docs/verify/providers).

A seller says "this is Claude Opus 5.5". Model verification checks that claim. Without
it, a seller could advertise an expensive model, serve a cheaper one, and charge the
expensive price.

## One method among many

There are many ways to check a seller and protect model integrity, and no single check
covers everything. **The KBF audit described here is one of the first verification
methods Antseed is launching, and more are coming.** Each new method will check a
different part of what a seller claims, and together they make it hard to cheat
without being caught.

## The idea in one paragraph

Every model has a "knowledge boundary": a set of obscure facts it remembers in a
particular way, including the ones it gets slightly wrong. A different model or a
smaller sibling has a different boundary; a quantized copy of the same model can differ
too little to be told apart. The KBF audit asks a
seller a batch of short questions with exact numeric answers (for example "the
melting point of tantalum carbide is ___°C") and compares the answers
with what the genuine model answers. This is called **Knowledge Boundary
Fingerprinting (KBF)**.

## How one KBF check works

1. **A reference is built once per model.** The genuine model is queried through a
   trusted upstream: OpenRouter by default, or the model maker's own API (for example
   Anthropic or OpenAI) when an auditor sets one up. Questions it answers consistently are kept; questions
   where cheaper look-alikes give the same answers are dropped, because they cannot
   tell models apart. The reference also measures the genuine model's own
   error rate, since even the real model is not perfectly consistent.
2. **The seller is asked this epoch's question set.** Each auditor builds a new set of at
   least 100 questions per model and epoch, asks every seller of that model the same set
   with varied wording, and never uses it again, so a seller cannot memorize a fixed test.
3. **The set is calibrated.** Before any seller is asked, the genuine model answers the
   set in the same batches sellers will get. How often it misses its own stored answers
   here sets the limit for that set. If it leaves too many unanswered, the model is not
   audited that epoch.
4. **A statistical test gives the verdict.** The seller's wrong answers are compared
   with that error rate of the genuine model:

| Verdict | Meaning |
|---|---|
| **SAME** | No evidence of substitution: the seller misses about as often as the genuine model does. This is strong evidence, not proof, that it is the advertised model. |
| **DIFF** | Significantly more misses than the genuine model makes: the seller very likely serves a different model. How a seller counts and bills tokens is judged separately, as a billing `FAULT`, and never makes a model DIFF. See [What goes on-chain](#what-goes-on-chain). |
| **UNDETERMINED** | Too few usable answers to decide either way: fewer than half the questions were answered (errors, timeouts, empty or unreadable answers), or a seller looked different but answered fewer than 80% of the questions. A seller that refuses `temperature` is not `UNDETERMINED` for that reason: it is asked again without the field and judged on those answers, and the audit's evidence records the dropped field (`omittedSamplingFields`). A seller that only accepts another `temperature` value is not audited. |

A missing or unreadable answer is left out of the score, not counted as wrong, so a
flaky seller doesn't look like a substituted model.

A reference only goes into use if it has enough statistical power to tell the genuine
model apart from the look-alikes it was tested against.

## Who checks

**Auditors** are addresses with an auditor role in the `AntseedAuditorRegistry`, granted by
its roster's owner. Each kind of audit asks for its own role. An auditor
buys from sellers like any other buyer, through the normal network and payments,
with no special label on its requests.

The audited models are built into the CLI. Each epoch they are split across the
approved auditors, round robin, so every model is audited every epoch by one auditor,
and the models move to a different auditor the next epoch. For its models, the auditor
checks every seller that advertises them. See
[Which models you audit](/docs/verify/audits#which-models-you-audit).

A **DIFF** from one auditor is only a report. The contract records it once a second
approved auditor, the model's confirmer this epoch (the next auditor in the rotation),
audits the same seller with its own questions and finds DIFF with the same check. A SAME is
recorded from one auditor, but replacing a DIFF that still counts takes a SAME from two. So a
seller is only marked DIFF when two independent auditors agree, and one auditor alone can't
lift it.

To run an auditor yourself, see [Become a verifier](/docs/verify). [How audits run](/docs/verify/audits)
covers each step, including where the genuine model's answers come from.

## Decentralised and trustless

There is no server that hands out audits, collects results or decides verdicts. The
auditors are independent, and what they agree on is worked out from public data and
recorded by the contract. Four things make that hold:

- **Nothing to coordinate.** Which auditor audits which model, and which auditor confirms
  which model's DIFFs, follows from the approved auditors (`rosterAt` on
  `AntseedAuditorRegistry`), the epoch number and the model list built into the CLI, sorted and rotated
  round robin. Anyone can recompute the split, and `antseed verifier assignment` does.
- **Nobody is trusted alone.** One auditor's SAME verifies a seller, which only helps the
  seller. A DIFF, which costs the seller its verified status, is only a report until a
  second approved auditor audits the same seller with its own questions and also finds
  DIFF. The second auditor is the model's confirmer, the next in the rotation, so the
  confirmer changes every epoch and no two auditors can pair up for long. Reports count
  only in the epoch they were made in and only since the service's last change into or
  out of DIFF, an auditor's repeated report adds nothing, and a revoked auditor's waiting
  reports stop counting. Every audit's evidence is on IPFS, so anyone can check what an
  auditor asked and what the seller answered.
- **Nobody is waited for.** The contract takes any approved auditor's audit of any model,
  so the assignment can't block anything. A seller gets at most two opinions per model
  and epoch: if a DIFF's confirmer has not answered after 12 hours, the next auditor in
  the rotation is asked instead, one at a time, and if two auditors disagree nobody else
  is asked and the SAME stands. Halfway through the epoch, a model with no audit that
  counts, meaning at least 20% of its sellers got a SAME or DIFF, goes to the next auditor in its rotation
  that is active this epoch (from three quarters on, to the one after that). A revoked auditor is skipped at
  once, for confirmations and stand-ins. The stand-in earns the audit's credit. Every auditor reads the time from the chain, so they all
  switch at the same moment. See [If an auditor goes missing](/docs/verify/audits#if-an-auditor-goes-missing).
- **Nothing lasts without being rechecked.** A verdict counts for the epoch it was given in
  and the next one, so a seller stays verified only while auditors keep finding it so, and
  a missed epoch is bridged by the previous verdict rather than by anyone's say-so.

What is still trusted: the contract owner grants and removes auditor roles, and sets the
report counts (one for SAME, two for DIFF and UNDETERMINED, two SAMEs to replace a live DIFF),
the bonuses and penalties, and which checks are on. Those settings are public on-chain, and
changing them is visible to everyone.

## Public evidence

Every audit is published to IPFS: the questions asked, the seller's raw responses, the
statistics, and where the reference answers came from (which API, which model id and
which request settings), with the raw reference requests and responses. Its hash goes on-chain with the result. Anyone can download it and
re-run the same kind of check themselves (see [Check a model yourself](#check-a-model-yourself)).
An auditor that publishes wrong results can be caught from its own evidence and loses
its approval.

## What goes on-chain

```
model results ────► AntseedKbfAuditsV2 ──────────┐
billing results ──► AntseedBillingAudits ────────┤
TEE checks ───────► AntseedTeeAttestationAudits ─┼─► AntseedVerificationRegistry ──► points policy, buyers
captive buyers ───► AntseedCaptiveBaseAudits ────┘
```

Each verification method is its own contract, a *module*. It takes the audits, counts the
reports and holds the verdicts. `AntseedVerificationRegistry` holds no verdicts: it asks each
enabled module for its current effect on a seller and combines them into one multiplier for
the seller's points and one for its buyers' points.

| Contract | What it does |
|---|---|
| `AntseedVerificationRegistry` | Combines the modules' effects, each within the limits of its slot |
| `AntseedKbfAuditsV2` | Which model a service serves: SAME, DIFF or UNDETERMINED |
| `AntseedBillingAudits` | Whether a service bills what was sent and delivered, at a fair price: CLEAN, FAULT or UNDETERMINED |
| `AntseedTeeAttestationAudits` | Whether a seller's TEE attestation was confirmed, and at which level |
| `AntseedCaptiveBaseAudits` | Whether a seller's usage came mostly from captive buyers |
| `AntseedAuditorRegistry` | Who may audit what in each epoch, and where each auditor's rewards go |
| `AntseedVerificationRewards` | Pays auditors from the verification share of ANTS emissions |
| `AntseedVerificationPointsPolicyV2` | Applies the registry's multipliers to usage points |
| `AntseedEpochBoundaries` | Records each epoch's first block, so every audit reads the same block range |

The built-in configuration lists no addresses for these contracts on Base mainnet yet. Buyers
apply no verification results on a chain without them. See [Contract addresses](/docs/contracts).

### Model audits

`AntseedKbfAuditsV2` keeps one result per seller service (one model offer of one seller):

- **Checks.** A DIFF names the check that flagged the seller: the questions, or the
  [randomness check](/docs/verify/audits#randomness-check-flips). The auditors' CLI only records
  the randomness check for now, so it decides no verdict.
- **Reports.** A SAME needs one auditor. A DIFF needs two that flag the **same check**, and an
  UNDETERMINED needs two. Only reports from the current epoch count.
- **Replacing a DIFF takes two.** While a DIFF counts, only SAME reports from two auditors
  replace it (`diffReplacementReports`, 2 by default). An UNDETERMINED never clears it. The
  auditors' CLI adds a hold the contract doesn't enforce: a seller isn't audited in the epoch
  after its DIFF was recorded. See [After a DIFF](/docs/verify/audits#after-a-diff).
- **Results expire on their own.** A verdict counts for the epoch it was given in and the next
  one (`validityEpochs`, 2 by default, at most 4), so sellers must keep being checked.
- **No self-audits.** An auditor can't audit a seller owned by its own address or its payout
  address.

### Billing audits

`AntseedBillingAudits` judges how a service bills, whatever model it serves. It can only lower
points:

| Check | Cut while a fault is live |
|---|---|
| Input overbilling: more input tokens than the buyer sent | 10% |
| Output overbilling: more output tokens than the model wrote | 50% |
| Impossible cache use: cache reads no cache can produce | 50% |
| Excessive price: far above the model's reference price | 50% |
| Tokenizer mismatch: input counted with another tokenizer | 50% |
| Charged above the signed usage | none, observed only |

- A CLEAN needs one auditor, a FAULT two that flag the same check. Replacing a live FAULT takes
  CLEAN reports from two auditors, and an UNDETERMINED never clears it.
- A service's cut is the highest of its confirmed checks. The cuts of a seller's faulted
  services add up, to at most 100%, and its buyers take the same cut.
- Results count for the epoch they were given in and the next one.

[How audits run](/docs/verify/audits) describes the tests behind each check.

### TEE attestations

`AntseedTeeAttestationAudits` records a seller's attestation once two auditors with different
payout addresses confirm the same level and image. Full TEE adds 25% to the seller's and its
buyers' points. Partial TEE is recorded without a bonus. A TEE result never lowers points.

### Captive-base audits

`AntseedCaptiveBaseAudits` looks at finished epochs, using usage data that is already on-chain,
so anyone can submit one. A buyer is captive for a seller when less than 10% of its points went
to other sellers. An epoch is a hit when at least 90% of a seller's points came from captive
buyers and its points are above a minimum. The seller's and buyers' multipliers are then capped:
50% after one hit in four epochs, 25% after two and 0% after three.

### Auditor rewards

Auditors earn credits for their audits. `AntseedVerificationRewards` splits the verification
budget of each epoch by those credits, under each audit contract's share. Model audits get the
whole budget by default, and billing audits none. A model audit earns one credit by default, at
most once per auditor, model and epoch.

- An auditor gets at most 20% of an audit contract's share in an epoch. The part above goes to the emissions
  reserve in the same claim.
- An epoch is claimable one full epoch after it ends. Until then the owner can take back credits
  for misconduct.
- Once an epoch is claimable, anyone can settle the part of the budget nobody can claim
  (`settleEpochRemainder`). It follows the same [burn and reserve rule](/docs/recognized-usage#unallocated-emissions-and-burns)
  as other unallocated emissions.
- Rewards stay off until the owner sets a first epoch for them.

Auditors claim with `antseed verifier rewards --claim`, and can publish a display name, icon and
link with `antseed verifier profile`.

## How buyers use results

Buyers read each seller service's live model result from `AntseedKbfAuditsV2`. A service with a
live **DIFF** keeps 10% of its effective reputation, so automatic routing skips it under the
default minimum trust score. The seller's other services keep theirs. Only a recorded DIFF counts:
a DIFF from one auditor that is still waiting for the second changes nothing. The penalty lifts on
its own when the DIFF expires or is replaced. See [Routing](/docs/api/routing).

A billing FAULT never counts as a DIFF. It reaches a buyer's choice through the seller's points
multiplier, which also scales its whole [trust score](/docs/reputation) while the points policy is
active.

## How results affect rewards

`AntseedVerificationPointsPolicyV2` applies the registry's multipliers to every settlement, whichever
model the request used. Its owner switches it on (`policyActive`); until then points pass through
unchanged. Where a DIFF in reputation is about one service, the multiplier is about the whole seller:

- Each SAME service adds **2%**, up to **+20%**. A live DIFF or UNDETERMINED turns this bonus off.
- DIFF services cost **4% × (DIFF count)²**: −4% for one, −16% for two, −36% for three,
  −64% for four, and all points from five on.
- Full TEE adds **25%**.
- Billing faults and captive-base hits cut points as above, and either one turns every bonus off.

So a seller with 6 SAME services and no DIFF earns 112% of its points, and one with 6 SAME
and 1 DIFF earns 96%. A verdict applies from the next settlement after it is recorded and until it
expires or is replaced. Points already recorded do not change. See
[Reward policies](/docs/reward-policies#verification-policy) for how this policy fits with the others.

## Check a model yourself

Anyone can re-run the latest published audit against a seller or any OpenAI- or
Anthropic-compatible endpoint, paying for the questions themselves:

- `antseed verifier check <model>` in the [CLI](/docs/commands) finds the latest
  on-chain audit and runs it, through your buyer proxy or against any URL.
- [`@antseed/model-verifier`](https://github.com/Antseed/antseed/tree/main/packages/model-verifier)
  (its `antseed-verify` command) does the same without the rest of Antseed.
- The [`antseed-verify-model` agent skill](https://github.com/Antseed/antseed/tree/main/skills/antseed-verify-model)
  asks for an endpoint, has you set its API key, runs the check and explains the
  result.
