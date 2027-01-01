---
slug: /reward-policies
title: Reward policies
description: How points policies, including the historical wash-trading filter and the model-verification bonus and penalty, decide which paid usage earns ANTS rewards.
hide_title: true
---

# Reward policies

Payment and rewards answer different questions. USDC settlement pays a seller
for authorized service usage. Reward policies decide how that usage contributes
to ANTS rewards. A paid request can settle successfully and earn no reward points.

See [Recognized usage and ANTS rewards](/docs/recognized-usage) for staking and allocations, and [Contract addresses](/docs/contracts) for the policy contracts.

## Where policies apply

`AntseedUsageAccounting` checks that the seller has a pool with enough epoch
power, then sends the usage's raw points through its configured points policy.
The deployed policy is `AntseedPointsPolicyRegistry`, which runs a list of
modifiers. Accounting records the resulting buyer and seller points and derives
pool-weighted points; separate reward contracts calculate and pay ANTS.

A points modifier receives the channel, buyer, seller, and current point amounts.
It returns the next seller and buyer amounts. It does not receive custody of
USDC or staked ANTS, and changing points does not itself mint tokens, withdraw
stake, or rewrite channel settlement records.

## How policies compose

Both sides start with the raw usage points. Modifiers run in registration order,
and each sees the previous modifier's result. They can reduce or increase either
amount, or set it to zero; they are not limited to multiplying by a percentage.

For example, starting with 100 points, adding 10 and then halving produces 55.
Halving and then adding 10 produces 60. This is why order is part of the policy.

**Zero is final for each side.** Once seller points are zero, a later modifier
cannot restore them; the same holds for buyer points. Processing stops when both
are zero. With no registered modifiers, the raw points pass through unchanged.

The registry owner can register or remove modifiers, up to eight at a time.
Registration appends to the list; removal preserves the remaining order. The
accounting owner can also replace the configured points policy. Inspect
`policyCount()` and `policyAt(index)` for the configured list.

Changes apply when usage is recorded, not retroactively to existing points.
If a points policy reverts, accounting skips that usage record rather than
blocking USDC settlement. Policy code therefore needs review for both its reward
rules and its ability to execute reliably.

## Historical wash-trading policy

Two modifiers are described here, and they run in this order:
`AntseedWashTradingPointsPolicy` and then the
[verification policy](#verification-policy). For each usage record, the wash-trading policy asks
the pinned `AntseedWashTradingRegistry` whether the seller is a proven wash
trader. If yes, it returns zero buyer and seller points. Otherwise, it leaves
both amounts unchanged.

The evidence concerns conserved USDC loops, not high volume alone. Closed-loop
evidence links buyer funding, paid settlements, and value returning toward the
funder, with ordering, amount, and buyer-balance checks. Self-funded and reciprocal
bundles use the corresponding checks in the pinned seller program. The program
also rejects duplicate settlement IDs within the bundle.

The registry flags a seller when:

```text
finalized proven wash volume / authenticated total seller volume >= 25%
```

The denominator is the seller's period-end volume counter from
`AntseedChannels`, authenticated inside the proof. The configured historical
period starts at protocol genesis, so no opening counter is subtracted. Later
trading cannot dilute this fixed historical ratio. A replacement proof must
increase the proven wash volume and keep the same total; volumes from separate
proofs are not simply added together.

The **25% enforcement threshold** is different from the pinned guest's **30%
return-coverage requirement** for transfer-return closed loops. The latter is
part of deciding which evidence proves wash volume. Self-funded and reciprocal
evidence follow their own predicate checks. These proofs establish the configured
predicate, not that every possible form of wash trading has been detected; an
unflagged seller is not a certification of honest activity. The published proof
package also records unresolved funding-completeness and direct-USDC attribution
limitations. Successful verification is not a claim that those limitations have
been resolved.

### What a flag changes

- New usage involving that seller earns no buyer, seller, or pool-weighted points.
- Previously recorded points are not erased.
- USDC service payments can still settle.
- Starter-position eligibility and staked principal are unchanged.
- The flag does not ban the address from earning as a buyer of other sellers or
  as a staker in other pools.

This is a reward filter, not a principal-slashing mechanism. The separate
[legacy claim policy](/docs/legacy-emissions#locked-seller-rewards-m002) controls
releases from the old locked-rewards pool.

Recording evidence and enabling enforcement are separate: accounting must use
the points registry with this modifier installed. Removing the modifier stops
that filter from running, but does not erase finalized evidence in the wash registry.

### What the proof establishes

The seller proof verifies transactions, receipts, and storage values against
supplied block headers and checks the pinned wash-trading predicate. That proves
consistency with those headers; it does not, by itself, establish that the headers
belong to the real Base chain.

The registry checks each committed block reference against Chainlink's public
`BlockhashStore` on Base. A missing or different hash rejects the check. Chainlink
supplies the historical block-hash reference, not a judgment about the seller.

Proof submission has three stages:

1. **Stage:** verify the SP1 proof and save its public journal, including a Merkle
   root committing the required block-reference chunks and their counts.
2. **Authenticate:** check each chunk's block hashes against the store and its
   Merkle path against that root. This binds the checks to the exact evidence
   list in the proof. Chunks cannot be substituted or counted twice.
3. **Finalize:** require every committed chunk and reference to be authenticated,
   then record the seller's result. Only a finalized result affects the flag.

Anyone can submit this evidence, but cannot choose another guest program,
verifier, historical period, or blockhash store: those are pinned by the registry.
Authentication is split into chunks to bound gas, and interrupted submissions
can resume. Backfilling a missing hash into Chainlink's store is a separate step;
neither staging a proof nor backfilling its hashes makes it finalized.

## Verification policy

`AntseedVerificationRegistry` scales points by the seller's verification results. Each
verification method is a module in one of its slots: KBF model audits (`AntseedKbfAuditsV2`), and
billing audits (`AntseedIntegrityAudits`) and TEE attestations (`AntseedTeeAttestationAudits`) where
those contracts are deployed. The registry asks every enabled module for its current
effect on the seller and works out two multipliers, one for the seller's points and one for
the buyer's:

```text
seller multiplier = product of the modules' seller caps × (1 + sum of their seller bonuses)
buyer multiplier  = product of the modules' buyer caps × (1 + sum of their buyer bonuses)
```

The buyer multiplier is never above the seller's. Each slot limits what its module may do: how
far it can cut the seller and the buyer, how much bonus it can give each of them, and whether a
fault it reports turns off the bonuses of every module.

With no live billing FAULT, the result depends on the seller's distinct models with a live SAME and its services with a live DIFF:

- **SAME:** +2% per distinct model with a live SAME, at most +50% in total. Several services of one seller that
  sell the same model count once.
- **DIFF:** a 4% penalty that grows with the square of the DIFF count, applied on top of any SAME
  bonus:

| DIFF services | Penalty |
|---|---|
| 1 | −4% |
| 2 | −16% |
| 3 | −36% |
| 4 | −64% |
| 5 or more | −100% (no points) |

For example, a seller with a live SAME on 6 distinct models gets 112% of its points. With those 6
models and 1 DIFF service it gets 96% of that, about 107.5%. Its buyers get the same multiplier, so they earn more on verified
sellers and less on sellers serving a different model. KBF's slot is deployed without the power to
revoke bonuses; if the owner grants it, a DIFF turns off every module's bonus instead, and the same
seller gets 96%.

Billing audits can only lower points, and at launch they don't: every billing check starts without a
penalty, so its findings are recorded and cut nothing until the owner gives the check one. Only a check
with a penalty makes a billing FAULT. Each service with a live FAULT then cuts the seller's and the
buyers' points by the highest penalty among its confirmed checks. The cuts of several services add up,
to at most 100%, and any live FAULT turns every bonus off, SAME and TEE alike. For example, if the owner set a 50% penalty
for a tokenizer mismatch, a seller with a live SAME on 6 models and one such FAULT would get 50% of its
points instead of 112%. With a DIFF as well, the two cuts multiply: 96% × 50% = 48%.

TEE attestations can only add to that:

- **Full TEE** (`FULL_STACK`), confirmed by two auditors, adds 25% for the seller and its buyers.
- **Partial TEE** (`NODE`) is recorded and adds nothing.
- **Its slot can't cut points.** Both of its lowest caps are 100% and it may not turn off other
  modules' bonuses, so a missing or expired attestation costs nothing.

Bonuses add up, so the seller with 6 verified models gets 137% with Full TEE, and with 1 DIFF 96% of
that, about 131.5%. If the owner lets KBF's slot revoke bonuses, a DIFF turns the TEE bonus off too,
and that seller stays at 96%. A live billing FAULT, possible once a billing check has a penalty, turns the TEE bonus off too. See [TEE attestations](/docs/model-verification#tee-attestations).

A few rules hold for all modules:

- **It counts the whole seller.** The multiplier applies to every settlement with that seller,
  whichever model the request used.
- **Only recorded, live verdicts count.** A DIFF or a billing FAULT reported by one auditor and
  still waiting for a second one counts for nothing, and verdicts stop counting when they expire. UNDETERMINED and
  missing results count as neither SAME nor DIFF. See
  [Model verification](/docs/model-verification#what-goes-on-chain) for how verdicts are recorded.
- **It applies from the next settlement.** A new verdict or setting does not change points
  already recorded.
- **Failure handling.** Points pass through unchanged for a seller without an agent ID. If an
  enabled verification module reverts during settlement, usage accounting catches the policy revert,
  records zero points for that settlement, and lets USDC payment settle normally.
- **It starts in shadow mode.** Points pass through unchanged until the owner switches the
  adjustment on (`policyActive`). Until then `agentMultipliers(agentId)` shows what would apply.

These are the contracts' default settings, and the owner can change them. The policy runs after
the wash-trading policy in the points registry, so a proven wash trader stays at zero whatever
its verification results.

These contracts are not on Base mainnet yet (see
[Contract addresses](/docs/contracts#verification-contracts)). Until they replace it, an earlier
verification policy with its own rates stays registered there.

## Other policy interfaces

Not every contract called a policy belongs to the points list. A pool-weight
policy maps staking power to accounting weight. A legacy seller claim policy
controls how much of an existing locked balance can be released. Routing
preferences choose which seller receives a request. Each has a different input,
owner, and effect; none should be treated as an automatic extension of the
points registry.
