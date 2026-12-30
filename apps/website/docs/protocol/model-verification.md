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
| **DIFF** | Significantly more misses than the genuine model makes. The seller very likely serves a different model. How a seller counts and bills tokens is judged separately, as a billing `FAULT`, and never makes a model DIFF. See [Billing audits](#billing-audits). |
| **UNDETERMINED** | Too few usable answers to decide either way: fewer than half the questions were answered (errors, timeouts, empty or unreadable answers), or a seller looked different but answered fewer than 80% of the questions. A seller that refuses `temperature` is not `UNDETERMINED` for that reason: it is asked again without the field and judged on those answers, and the audit's evidence records the dropped field (`omittedSamplingFields`). A seller that only accepts another `temperature` value is not audited. |

A missing or unreadable answer is left out of the score, not counted as wrong, so a
flaky seller doesn't look like a substituted model.

A reference only goes into use if it has enough statistical power to tell the genuine
model apart from the look-alikes it was tested against.

## Who checks

**Auditors** are addresses with a role on `AntseedAuditorRegistry`, granted by its owner: the KBF
role to submit model results, the billing role to submit billing results. An auditor can hold one
of them or both.
An auditor buys from sellers like any other buyer, through the normal network and payments,
with no special label on its requests.

The audited models are built into the CLI. Each epoch they are split across the
approved auditors, round robin, so every model is audited every epoch by one auditor,
and the models move to a different auditor the next epoch. For its models, the auditor
checks every seller that advertises them. See
[Which models you audit](/docs/verify/audits#which-models-you-audit).

A **DIFF** from one auditor is only a report. The contract records it once a second
approved auditor, the model's confirmer this epoch (the next auditor in the rotation),
audits the same seller with its own questions and finds DIFF with the same check. A SAME is
recorded from one auditor, and one SAME also replaces a DIFF that still counts, so the auditors'
CLI holds a recorded DIFF: the seller isn't audited again in the next epoch, and no third auditor
reports on it in the epoch it was recorded. So a seller is only marked DIFF when two independent
auditors agree.

To run an auditor yourself, see [Become a verifier](/docs/verify). [How audits run](/docs/verify/audits)
covers each step, including where the genuine model's answers come from.

## Decentralised and trustless

There is no server that hands out audits, collects results or decides verdicts. The
auditors are independent, and what they agree on is worked out from public data and
recorded by the contract. Four things make that hold:

- **Nothing to coordinate.** Which auditor audits which model, and which auditor confirms
  which model's DIFFs, follows from the approved auditors (`auditorsAt` on
  `AntseedAuditorRegistry`), the epoch number and the model list built into the CLI, sorted and rotated
  round robin. Anyone can recompute the split, and `antseed verifier assignment` does.
- **Nobody is trusted alone.** One auditor's SAME verifies a seller, which only helps the
  seller. A DIFF, which costs the seller its verified status, is only a report until a
  second approved auditor audits the same seller with its own questions and also finds
  DIFF. The contract counts payout addresses, not auditor keys, so one operator with
  several keys paid to one address is a single vote. The second auditor is the model's
  confirmer, the next in the rotation, so the confirmer changes every epoch and no two
  auditors can pair up for long. Reports count only in the epoch they were made in and only
  since the service's last change into or out of DIFF or UNDETERMINED, a repeated report adds
  nothing, and when an auditor loses a role every waiting report starts over. Every audit's evidence is on IPFS, so anyone can check what an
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
report counts (one for SAME and UNDETERMINED, two for DIFF, one SAME to replace a live DIFF),
the bonus and the penalty. Those settings are public on-chain, and changing them is visible to
everyone.

## Public evidence

Every audit is published to IPFS: the questions asked, the seller's raw responses, the
statistics, and where the reference answers came from (which API, which model id and
which request settings), with the raw reference requests and responses. Its hash goes on-chain with the result. Anyone can download it and
re-run the same kind of check themselves (see [Check a model yourself](#check-a-model-yourself)).
An auditor that publishes wrong results can be caught from its own evidence and loses
its approval.

## What goes on-chain

```
seller audit ──► evidence on IPFS ──► AntseedKbfAuditsV2   ◄── second auditor's audit (for a DIFF)
                                      AntseedBillingAudits ◄── second auditor's audit (for most FAULTs)
                                         │            │
                          live verdicts  │            │  credits
                                         ▼            ▼
      buyers, points ◄── AntseedVerificationRegistry  AntseedVerificationRewards ──► auditors
                                         ▲
                       live attestations │
                                         │
        TEE checks ──► AntseedTeeAttestationAudits
```

Seven contracts share the work. The first four are the core, and the last three are optional modules
of the same deployment:

| Contract | What it does |
|---|---|
| `AntseedAuditorRegistry` | Who may audit, in which role, and where each auditor's rewards go |
| `AntseedVerificationRegistry` | Combines the verification methods into one multiplier for the seller's points and one for its buyers', and applies them |
| `AntseedVerificationRewards` | Pays auditors from the verification share of ANTS emissions |
| `AntseedKbfAuditsV2` | Takes the KBF audits, counts the reports and holds the verdicts |
| `AntseedBillingAudits` | Takes the billing audits: whether a service bills what was sent and delivered |
| `AntseedEpochBoundaries` | Records each epoch's first block, proven from the block headers |
| `AntseedTeeAttestationAudits` | Takes the TEE reports and holds each seller's confirmed level. Optional |

A verification method is a *module*: its own contract, which holds its own verdicts. KBF is the
first, billing the second and TEE attestations the third. The registry has 16 slots for modules, so a
later method takes a free slot without replacing the others.

:::note Not on Base mainnet yet
The built-in configuration lists no Base mainnet addresses for these contracts yet. Until
they replace the current ones there, buyers keep using the current contracts' results. The rates on
this page are the defaults the new contracts are deployed with. See [Contract addresses](/docs/contracts#verification-contracts).
:::

### Model audits

`AntseedKbfAuditsV2` keeps one result per seller service (one model offer of one seller):

- **Two checks.** A DIFF names the check that flagged the seller: the questions, the
  [randomness check](/docs/verify/audits#randomness-check-flips), or both. The auditors' CLI only
  records the randomness check for now, so it decides no verdict.
- **Reports.** A SAME or UNDETERMINED needs one report. A DIFF needs two that flag the **same check**.
  Only reports from the current epoch count.
- **One vote per payout address.** Auditors that share a payout address count as one, and the
  later report of any of them replaces the earlier one.
- **Only a SAME replaces a DIFF.** While a DIFF counts, a SAME report replaces it
  (`diffReplacementReports`, 1 by default, as in the first KBF contract). An UNDETERMINED never
  clears it, whatever the count, and leaves a DIFF that waits for its second auditor waiting. The
  auditors' CLI adds a hold the contract doesn't enforce: a seller isn't audited in the epoch
  after its DIFF was recorded, so the DIFF stands through that epoch. See
  [After a DIFF](/docs/verify/audits#after-a-diff).
- **UNDETERMINED replaces a SAME.** The service then earns no bonus, and no penalty either.
- **Results expire on their own.** A verdict counts for the epoch it was given in and the next
  one, about two weeks (`validityEpochs`, 2 by default, at most 4), so sellers must keep being
  checked.
- **For reputation, a DIFF only affects that one service.** A seller's other services keep
  their reputation. Rewards work per seller instead: see
  [How results affect rewards](#how-results-affect-rewards).
- **No self-audits.** An audit skips sellers owned by the auditor's own address, by its payout
  address, or by any other address with the same payout address in that epoch. So several keys of
  one operator can't audit each other's sellers, and `antseed verifier run` doesn't pay for such an
  audit.

The owner can clear a wrong result. Reports made before the clear stop counting.

### Billing audits

`AntseedBillingAudits` judges how a service bills, whatever model it serves. The results are
`CLEAN`, `FAULT` and `UNDETERMINED`. They can only lower points, never raise them:

| Check | Cut while a fault is live | Auditors needed |
|---|---|---|
| Input overbilling: more input tokens than the buyer sent | none, observed only | 2 |
| Output overbilling: more output tokens than the model wrote | none, observed only | 2 |
| Impossible cache use: cache reads no cache can produce | none, observed only | 2 |
| Charged above the signed usage | none, observed only | 2 |
| Tokenizer mismatch: input counted with another tokenizer | 50% | 1 |

- **Reports.** A CLEAN and an UNDETERMINED need one report each. A FAULT needs as many
  auditors that flag the **same check** as the table says: a tokenizer mismatch compares exact
  counts, so one is enough. Replacing a live FAULT takes CLEAN reports from two auditors, and an UNDETERMINED
  never clears it.
- **One vote per payout address,** as for model audits: auditors that share a payout address can't
  confirm each other's FAULT.
- **Cuts add up across services.** A service's cut is the highest of its confirmed checks. The cuts
  of a seller's faulted services add up, to at most 100%, and its buyers take the same cut. Any live
  FAULT also turns off the seller's bonuses, those from model audits included.
- **Results expire on their own.** They count for the epoch they were given in and the next one.
- **Observed only.** A check without a penalty is recorded with the result and cuts nothing: it makes
  no FAULT and turns no bonus off. The overbilling and cache checks start this way. The owner can
  give a check a penalty, change it or turn the check off.

[How audits run](/docs/verify/audits) describes the tests behind each check. The auditors' CLI
records payments above the signed usage in its evidence only and never reports that check.

### Epoch boundaries

`AntseedEpochBoundaries` records the first block of each epoch, so anything that reads an epoch's
blocks can read the same range. It has no owner. Anyone can record a boundary by sending the headers
of the epoch's first block and of the block before it. The contract checks both against the chain's
own block hashes, so a wrong block is refused. Those hashes are available for about 27 minutes on
Base, so the auditors take turns recording each boundary right after the epoch starts
(`antseed verifier epoch record`). Nothing on-chain reads the boundaries yet.

### TEE attestations

`AntseedTeeAttestationAudits` records which sellers proved that they run in a
[TEE](/docs/provide/tee). An auditor with the TEE role checks the seller's attestation through its
own buyer and reports the level it proves:

| Level | On-chain | Bonus for the seller's and its buyers' points |
|---|---|---|
| Partial TEE | `NODE` | none, it is only recorded |
| Full TEE | `FULL_STACK` | +25% |

- **Two auditors confirm it.** A level counts once reports from two payout addresses name the same
  level and the same image in the same epoch (`quorum`, 2 by default).
- **A new report replaces the old one.** When a seller's level or image changes, an auditor's next report in
  the same epoch takes the place of its earlier one, so an upgrade doesn't wait for the next epoch.
- **It can only add points.** The registry lets this module give a bonus and nothing else. A missing,
  failed or expired attestation costs nothing.
- **It expires on its own.** An attestation counts for the epoch it was confirmed in and the next one,
  so it has to be confirmed again. It also stops counting when the seller's agent changes owner.
- **Auditors can take it back.** When two of them report that the seller no longer proves a TEE
  (`NONE`), the attestation ends at once. A `NONE` is a vote of its own and replaces no other report.
- **No self-reports, no credits.** Auditors can't attest or revoke a seller owned by their own address,
  by their payout address or by another address with the same payout address in that epoch, and TEE
  reports earn no auditor credits.

The migration `M007` deploys the contract together with the core contracts. A deployment without it works
the same, without this bonus.

### Epochs

Every audit counts in the epoch it is made in. An epoch closes as soon as the next one starts:
no module records anything about it after that, and model and billing audits are only taken during
the epoch itself.

### Auditors and payouts

The owner of `AntseedAuditorRegistry` grants and removes roles. A change applies at once. Rewards go
to the auditor's own address unless the owner names another payout address with `setAuditorPayout`.
Only the owner can, so a stolen auditor key can't redirect the rewards.

Rewards follow the change from the next epoch. For an auditor that never held a role on the auditor
registry, the payout applies at once, so the owner sets the payouts before granting the first roles.

Auditors can publish a display name, icon and link on the auditor registry with `antseed verifier profile`.

### Auditor rewards

Auditors earn credits for their audits. Every verification method, billing audits included,
credits one shared pool per epoch, and `AntseedVerificationRewards` splits the whole verification
budget of the epoch by those credits.

- An audit earns one credit by default, when at least one seller in it has a staked pool. A
  payout address is credited once per model and epoch by each verification method, so a model audit
  and a billing audit of the same model earn one credit each. The owner can set another amount, for all
  models or for one. A payout address collects at most 100 credits per epoch across all methods.
- One payout address gets at most 20% of an epoch's budget. The part above goes to the
  emissions reserve in the same claim.
- By default an epoch is claimable as soon as it ends, so epoch 40 from the start of epoch 41,
  and each epoch is claimed on its own. The owner can set a delay of up to 8 epochs, in which it
  can take back credits for misconduct; until an epoch is claimable, the owner can do so.
- Budget of an epoch in which nobody earned credits simply stays unminted.
- Rewards stay off until the owner sets a first epoch for them, which can't be in the past.

Auditors claim with `antseed verifier rewards --epochs <list> --claim` (see the [audits guide](/docs/verify/audits) for examples).

## How buyers use results

Buyers read each seller service's live result from `AntseedKbfAuditsV2`. A service with a
live **DIFF** keeps 10% of its effective reputation, so automatic routing skips it under the
default minimum trust score. The seller's other services keep theirs. Only a recorded DIFF
counts: a DIFF from one auditor that is still waiting for the second changes nothing, and the
service keeps its earlier result until then. SAME, UNDETERMINED, expired and missing results
don't change a service's reputation. The penalty lifts on its own when the DIFF expires or is
replaced. See [Routing](/docs/api/routing).

A billing FAULT never counts as a DIFF and doesn't change the service's own reputation. It reaches a
buyer's choice through the seller's points multiplier only.

While the registry adjusts points (below), the seller's points multiplier also scales its whole
[trust score](/docs/reputation).

## How results affect rewards

`AntseedVerificationRegistry` is also a points policy: it scales the points of every settlement
with a seller, whichever model the request used. Its owner switches that on (`policyActive`).
Until then it runs in shadow mode: points pass through unchanged, and `agentMultipliers(agentId)`
already shows what would apply.

Where a DIFF in reputation is about one service, the multiplier is about the whole seller. It
counts the distinct models with a live SAME and the services with a live DIFF:

- Each distinct model with a live SAME adds **2%**, up to **+50%** in total. Several services of one seller that
  sell the same model count once.
- DIFF services cost **4% × (DIFF count)²** of the points after that bonus: −4% for one, −16%
  for two, −36% for three, −64% for four, and all points from five on.
- UNDETERMINED services count for neither.
- Live billing FAULTs cut the points by their penalties (see [Billing audits](#billing-audits)) and
  turn every bonus off. The cut multiplies with the one for DIFFs.
- A confirmed Full TEE adds **25%**, on top of the SAME bonus.

So a seller with a live SAME on 6 distinct models and no DIFF earns 112% of its points, and one
with those 6 models and 1 DIFF service earns 96% of that, about 107.5%. With Full TEE as well, the
first earns 137% and the second 96% of that, about 131.5%. If the owner lets KBF's slot revoke
bonuses (`canRevokeBonuses`, off by default), a DIFF turns off every module's bonus instead, the TEE
bonus too, and that seller earns 96%. Its buyers' points get the same multiplier. A verdict applies from the next
settlement after it is recorded and until it expires or is replaced. Points already recorded do
not change. See [Reward policies](/docs/reward-policies#verification-policy) for how this policy
fits with the others.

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
