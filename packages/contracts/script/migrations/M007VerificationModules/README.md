# M007 — Verification modules (V2)

Deploys the whole V2 verification system, the core and its three modules (KBF, TEE, integrity), and wires what its owner can wire alone. It does not touch the
emissions gate, the points policy registry, the M003 contracts, staking or the protocol registry.

| Nonce | Contract | Constructor |
|---|---|---|
| N | `AntseedAuditorRegistry` | `(emissionsGate, owner)` |
| N+1 | `AntseedVerificationRegistry` | `(emissionsGate, usageAccounting, owner)` |
| N+2 | `AntseedVerificationRewards` | `(emissionsGate, V2_MINTER_ID, owner)` |
| N+3 | `AntseedKbfAuditsV2` | `(auditorRegistry, rewards, sellerPools, identityRegistry, owner)` |
| N+4 | `AntseedTeeAttestationAudits` | `(auditorRegistry, identityRegistry, owner)` |
| N+5 | `AntseedIntegrityAudits` | `(auditorRegistry, rewards, sellerPools, identityRegistry, owner)` |

- **Auditor registry:** who may audit, in which role, and where their rewards go. A module moves to another
  auditor registry with `setAuditorRegistry`, which also drops the reports still waiting for a quorum. Only
  the owner sets a payout address, with `setAuditorPayout`, from the next epoch on; on a fresh auditor
  registry, set the payouts before the roles and they apply at once. Keys that share a payout are one
  auditor: they count as one vote, and cannot audit a seller owned by any of them.
- **Registry:** the module slots, the epoch clock modules share, and the points modifier itself. It starts in shadow
  mode (`policyActive` is false): points pass unchanged.
- **Rewards:** one shared credit pool per epoch that every approved audit feeds, and the claims.
  Credits for an epoch `e` land only while it is the gate's current epoch; it turns claimable at `e + 1`.
- **KBF (slot 0):** whether a seller serves the model it names.
- **TEE attestation audits (slot 1):** auditors with `ROLE_TEE_ATTESTATION` check a seller's attestation off chain
  and report the level it proves. Once two payout addresses agree on the level and the image, the level is confirmed
  until the next epoch ends. Partial TEE (`NODE`) is a badge without a bonus; Full TEE (`FULL_STACK`) gives the seller
  and its buyers +25% points. The module is bonus-only and earns no auditor credits. An auditor can't attest or revoke
  its own operator's seller: one owned by the auditor, by its payout address or by another address with that payout.
  With exactly two operators, a revocation can lack a second reporter when the seller later becomes one operator's
  own; the attestation then ends when the owner calls `clearAttestation`, or when it expires, at the latest after two
  epochs by default. For now auditors attest only sellers that sell directly with their own wallet, not seller contracts.
- **Integrity audits (slot 2):** the checks that are not statistical: whether a seller bills what it served, and,
  once the owner turns those checks on, whether its reasoning signatures are genuine. One auditor confirms a tokenizer
  mismatch, which compares exact counts; every other check needs reports from two payout addresses. A live FAULT cuts
  the seller and the buyer alike and cancels every module's bonus. An observe-only check makes no FAULT. The cuts of a seller's faulted services add up, to 100% at most. Integrity never gives a bonus.

Another module takes a free slot later, without a new core. The integrity checks start with these settings, so at launch an
integrity audit cuts no points and turns no bonus off:

| Bit | Check | Cut | Auditors |
|---|---|---|---|
| 0 | input overbilling | none, observe only | 2 |
| 1 | output overbilling | none, observe only | 2 |
| 2 | impossible cache counts | none, observe only | 2 |
| 3 | claim overcharge | none, observe only | 2 |
| 4 | tokenizer mismatch | none, observe only | 1 |
| 5 | reasoning signature, Anthropic | off | none |
| 6 | reasoning signature, OpenAI | off | none |
| 7 | reasoning signature, Google | off | none |

The owner changes a check's cut and its number of auditors with `setCheck`, which also turns on a signature check:
start it at penalty 0 with two auditors, since a maker's answer is not signed and one auditor can't prove it. Any
penalty above 0 also cancels the seller's bonuses. Bits 8 to 15 are free and are configured the same way, without a
new contract.

N is `VERIFICATION_V2_DEPLOYMENT_NONCE`: the deployer's next nonce when M007 first runs, and the
same N on every later run, never the nonce the deployer has by then. All six are deployed from
`VERIFICATION_OWNER`, which owns them. The emissions gate is read from usage accounting's
`emissionsGate()`. `V2_MINTER_ID` is `keccak256("antseed.emissions.verification.v2")`, a new gate
minter id: M003's results layer keeps `keccak256("antseed.emissions.verification.v1")`.

## Running it

Use the deployment runner, not a bare `forge script`:

```bash
pnpm contracts:deploy -- M007 --network base-mainnet --fork-test   # rehearsal on a local Base fork (BASE_MAINNET_RPC_URL)
pnpm contracts:deploy -- M007 --network base-mainnet --dry-run     # writes the plan to review
pnpm contracts:deploy -- M007 --network base-mainnet --broadcast --signer verificationOwner=<spec>
```

The runner (`scripts/deployments/m007.mjs`) broadcasts only from a clean tree and after a typed
confirmation. A first broadcast needs the reviewed dry-run plan, and its own build must give the same bytecode
for all six contracts as the dry run's; otherwise it stops before it saves or sends anything. A resumed broadcast
builds again too, and must match the build the deployment started with. A refused resume leaves the wrong build in
`out/`, so restore the original Foundry version and settings and run
`(cd packages/contracts && FOUNDRY_OUT=out forge build --via-ir)` from the repo root before you retry.
At its first run it pins N (the owner's pending nonce), the owner and the baseline addresses in a
checkpoint, and every later run passes those to the script. A later run with another owner or baseline is
refused. Broadcast well before an epoch ends: if the epoch turns between the simulation and the last
transaction, setting the rewards start epoch reverts, and a new `--dry-run` and `--broadcast` resume from
the contracts already deployed. The runner compares each deployed contract's code with the local build and checks its
constructor wiring and owner. Once the history record exists it checks only what can never change, so a
new owner, or a module moved to another auditor registry, never breaks a later run. The deployment counts as active only once
KBF, TEE and integrity hold slots 0, 1 and 2 and the rewards have a start epoch. The runner then writes the history record `007-verification-modules`, adds
the six contracts to `current.json` and regenerates the node's contract addresses
(`verificationV2DeployBlock` is the auditor registry's block, the first of the six).

## Re-runs

A re-run resumes: a contract whose predicted address already has code is not deployed again. Re-run
with the original N. If the RPC cannot read a new contract's owner, the runner saves nothing and stops; run the
same command again. A nonce that lands just after an earlier M007 deployment from the same owner
(an auditor registry of the same gate and owner within the 64 nonces before it) is refused, so a re-run with the
then-current nonce never deploys a second set. If a contract is missing but its nonce has been used,
the script stops instead of deploying at another address.

The wiring only fills what is still unset:

| Setting | Set only while |
|---|---|
| Module slots 0, 1 and 2 | the slot is empty |
| KBF and integrity on the rewards | the audit is not allowed and the rewards are off (a stopped audit stays stopped) |
| Rewards start epoch | the rewards are off |

Once the history record exists, the runner never wires again, so an audit the owner stopped or rewards
it turned off stay that way. A bare `forge script` has no such record: it reads both as unset and sets
them again.

The script logs every setting as `set`, `in place` or `kept`, with the values it found. After the
broadcast it checks the gate, the owners, pending ownership transfers, every constructor address, and
that the rewards have a start epoch.

## What the script wires

In the same broadcast, from `VERIFICATION_OWNER`:

1. **KBF in slot 0**, `setModule(0, kbf, guardrails)`: enabled, both cap floors 0 (it may cut the seller
   and the buyer to 0), at most +50% (5,000 bps) for each side, and `canRevokeBonuses` false, so a DIFF
   cuts the seller but cancels no bonus, neither KBF's own SAME bonus nor another module's.
2. **TEE in slot 1**: enabled, both cap floors 10,000 and `canRevokeBonuses` false, so a TEE report never cuts anybody's
   points, and at most +25% (2,500 bps) for each side.
3. **Integrity in slot 2**: enabled, both cap floors 0, no bonus on either side, and `canRevokeBonuses` true.
4. **KBF and integrity as rewards audits**: `setAudit(kbf, true)` and `setAudit(integrity, true)`, then
   `setRewardsStartEpoch(epoch)`. Every allowed audit credits into one pool per epoch, split by credits alone.
   Rewards start in `rewards.firstEpoch()`. The rewards contract takes no start epoch in the past, so a run resumed
   after that epoch starts them in the current one. The epoch is read at the broadcast: if a new epoch began since the
   dry run, the rewards start one epoch later than the dry run showed.

The guardrails of all three slots are fixed in the script; the owner changes them later with `setModule`.

## Manual owner steps after the broadcast

The script does none of these. Until they are done the V2 rewards contract cannot mint and V2 verdicts
change no points. Do them in this order:

1. **Verification owner:** approve the auditors, each in this order: first `auditorRegistry.setAuditorPayout` for an
   auditor with a separate payout address, then `auditorRegistry.setAuditorRoles`. For an address that never held a
   role the payout applies at once only in that order; set after the roles, it applies from the next epoch.
   Only the payout address can claim its rewards, so it must be able to call `rewards.claimAuditorReward` itself: a
   wallet, a Safe, or a contract made for it.
   `setAuditorRoles` sets the whole mask, so include the roles an auditor already has: KBF is 1, TEE 2 and integrity 4,
   so 7 for all three. Check that `rewards.rewardsStartEpoch()` is no later than the epoch
   the gate switch below takes effect. Budget of an epoch nobody earned credits in simply stays unminted.
2. **Emissions gate owner:** give the V2 rewards contract a minter under the new id, and stop the V1
   verification minter's share. Shares on the gate never sum above 100,000, so lower the V1 share first,
   in the same batch:

   ```solidity
   gate.removeMinter(keccak256("antseed.emissions.verification.v1"));      // share 0, controller kept
   gate.setMinter(keccak256("antseed.emissions.verification.v2"), rewards, v1Share, true);
   ```

   `removeMinter` keeps the V1 controller, so whoever holds it can still mint the budgets of earlier epochs. On Base
   mainnet that is `VERIFICATION_WALLET`: the minter was never moved to M003's results layer, whose rewards are off.
   Do not call `setMinterController` on the V1 id. Afterwards `rewards.minterIdMatches()` returns true.
   The switch takes effect from the next epoch. Note that the V2 CLI's `antseed verifier rewards` reads
   only `AntseedVerificationRewards` and does not display pre-cutover V1 earnings; auditors with unclaimed
   V1 epochs can claim them with a pinned pre-V2 CLI or by calling `claimAuditorReward(kbfAuditAddress, epoch)`
   directly on the V1 `AntseedVerificationResults` contract from the M003 deployment record (using the M003
   KBF audit address and signing from the auditor account that earned the credits).
3. **Shadow period (keep V1 points active while V2 collects verdicts):** before touching the points
   policy registry, leave `verificationPointsPolicyV1` registered and `verificationRegistry.policyActive`
   set to `false`. Wait for V2 auditors to re-audit every service with a still-live V1 verdict
   (including enough distinct reports to confirm any live V1 `DIFF`s), and check each of these services with
   `kbf.liveModelVerdict(agentId, serviceHash)` on the V2 KBF module. `verificationRegistry.agentMultipliers(agentId)`
   shows only the combined effect: it can look complete while a service has no V2 verdict. Removing V1 before V2 has replacement verdicts
   drops live V1 penalties and bonuses on new settlements until V2 audits land.

   **Before step 4, buyers must be able to follow the swap:**
   - A CLI and Node release with the generated V2 addresses is published, and a desktop release that runs that CLI.
   - A buyer on that release with its default configuration reads V1 before the swap. Its debug log says
     `Verification signals initialized (v1=true v2=true)`, and there is no warning that the switch cannot be checked.
   - Buyers have had time to update. **A buyer on an older version keeps reading V1 after the swap:** it never checks
     whether the V1 policy is still registered, so it applies V1 verdicts and the V1 multiplier until those verdicts
     expire, sees no V2 verdict, and has no verdicts at all after that.
4. **Points policy registry owner and verification owner (final cutover):** once V2 has replacement
   verdicts for live services, switch the points policy over without a gap or overlap, **and preserve
   modifier order** so any trailing last-only modifier (such as `AntseedStakeBackedUsagePolicy`, which
   enforces its cap only while it is the last entry in `AntseedPointsPolicyRegistry` and otherwise passes
   points through unchanged) remains last. Never leave the V1 verification points policy and the V2
   registry active together, or both adjust the same settlement:

   - **Distinct owners (recommended default):** keep `verificationRegistry` unregistered on
     `pointsPolicyRegistry` during step 3. Once V2 coverage is verified:
     1. The **verification owner** calls `verificationRegistry.setPolicyActive(true)`. Because
        `verificationRegistry` is not yet registered, settlements still apply only V1 until step 2.
     2. The **points policy registry owner** executes an atomic batch on `pointsPolicyRegistry` that
        replaces V1 in its slot and re-registers every modifier that followed V1 (in particular
        `stakeBackedUsagePolicy`) in its original order:

        ```solidity
        // Example when current order is [washTrading, verificationPointsPolicyV1, stakeBackedUsagePolicy]:
        pointsPolicyRegistry.removePolicy(verificationPointsPolicyV1);  // only if registered
        pointsPolicyRegistry.removePolicy(stakeBackedUsagePolicy);      // any modifiers after V1, in order
        pointsPolicyRegistry.registerPolicy(verificationRegistry);      // takes V1's slot
        pointsPolicyRegistry.registerPolicy(stakeBackedUsagePolicy);    // stays last!
        ```

     If `verificationRegistry` was registered early in shadow mode (`policyActive == false`) and the
     two contracts have distinct owners, first unregister `verificationRegistry` from
     `pointsPolicyRegistry` before following steps 1 and 2 above so activating it never overlaps with V1.
     Whenever registering `verificationRegistry` early in shadow mode on a stack that already has
     `stakeBackedUsagePolicy` registered, remove and re-register `stakeBackedUsagePolicy` after
     `verificationRegistry` in the same atomic batch so the stake-backed cap never leaves the last slot.
   - **Shared owner (or single multisig/timelock owning both contracts):** you may execute the
     order-preserving registry swap and `verificationRegistry.setPolicyActive(true)` in a single atomic
     batch (`removePolicy(v1)`, remove any trailing modifiers, `registerPolicy(v2)`, re-register trailing
     modifiers in order, `setPolicyActive(true)`), or register `verificationRegistry` ahead of any
     trailing last-only modifier in shadow mode and batch `removePolicy(v1)` + `setPolicyActive(true)`
     together.

On a local Anvil chain, `script/DeployLocalFull.s.sol`'s `wireVerificationV2()` does steps 2 and 4 at once, without the shadow period, from
`EMISSIONS_GATE`, `POINTS_POLICY_REGISTRY`, `VERIFICATION_REGISTRY` and `VERIFICATION_REWARDS`, with `VERIFICATION_POINTS_POLICY`
(the V1 policy) and `VERIFICATION_V2_MINTER_SHARE` optional. It verifies `POINTS_POLICY_REGISTRY` is the live
policy attached to `usageAccounting`, refuses to move the share while KBF is stopped or the rewards would start
later than the share does, rejects a stale `VERIFICATION_POINTS_POLICY` when another V1 policy bound to the gate's
V1 verification controller and usage accounting is still registered, and preserves modifier order (keeping trailing
last-only policies such as `AntseedStakeBackedUsagePolicy` last). Start a local chain again if its policy swap
stopped part way.

## Timing

- `rewards.firstEpoch` is the epoch after the one the rewards contract was deployed in. Nothing earlier
  is ever credited by it.
- Multipliers follow a module slot at once. Verdicts act only on settlements from the moment they land:
  points already recorded, and the usage rewards paid from them, never change.
- The gate's minter shares are checkpointed from the next epoch: the V2 minter has no budget in the
  epoch it is added, and the V1 minter keeps its share for that epoch.

Limits around the points policy swap:

- Do not replace or detach `usageAccounting.pointsPolicy()` during the swap: buyers and the staking dashboard
  choose V1 or V2 by whether the V1 policy is registered.
- A V1 bonus can stay in a buyer's trust score for up to 15 minutes after the swap, and an RPC node that lags
  behind can show the old multiplier for a moment.
- An RPC node still before the swap can show a buyer V1 again for one refresh.
- A read of many sellers goes out as several multicalls, so for one refresh around the swap it can span two blocks.
- Keep `kbf.requiredReports(SAME)` at 1: the CLI does not send a second `SAME`.
- After an owner clears a verdict, auditors audit that service again from the next epoch.
- A KBF or integrity report signed before an owner clears a verdict still counts when it is sent in the same epoch, so
  no auditor may send a colleague's older signed reports after a clear.
- When an agent goes back to an earlier owner within one epoch and another owner was TEE-confirmed in between, the same
  attestation counts again from the next epoch, or at once after the owner calls `clearAttestation`.

So a local run must advance one epoch after the bootstrap before it can expect credits or a V2 budget.

## Running the modules

- **TEE releases, before the first attestations and in this order:** `@antseed/antseed-verifier` with the image digest in
  its node claim, then Node and CLI releases that pin that version and carry the generated module address. Until an
  auditor and its running buyer use them, `tee attest` can't report NODE or FULL_STACK; a check that clearly fails can
  still report NONE. Buyers need no release for TEE beyond the one step 4 above asks for: they read the registry's
  combined multiplier.
- **Pausing a module:** `verificationRegistry.setModuleEnabled(slot, false)`. Live results count again when it is re-enabled.
- **Another auditor registry:** move every module (`setAuditorRegistry`) in the same Safe batch. While KBF and integrity name
  different ones, the CLI refuses to run or submit.
