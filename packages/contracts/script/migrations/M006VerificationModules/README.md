# M006 — Verification modules (V2)

Deploys the V2 verification core and wires what its owner can wire alone. It does not touch the
emissions gate, the points policy registry, the M003 contracts, staking or the protocol registry.

| Nonce | Contract | Constructor |
|---|---|---|
| N | `AntseedAuditorRegistry` | `(emissionsGate, owner)` |
| N+1 | `AntseedVerificationRegistry` | `(emissionsGate, usageAccounting, owner)` |
| N+2 | `AntseedVerificationRewards` | `(emissionsGate, V2_MINTER_ID, owner)` |
| N+3 | `AntseedKbfAuditsV2` | `(auditorRegistry, rewards, sellerPools, identityRegistry, owner)` |

- **Auditor registry:** who may audit, in which role, and where their rewards go. A module moves to another
  auditor registry with `setAuditorRegistry`, which also drops the reports still waiting for a quorum. Only
  the owner sets a payout address, with `setAuditorPayout`, from the next epoch on; on a fresh auditor
  registry, set the payouts before the roles and they apply at once. Keys that share a payout are one
  auditor: they count as one vote, and cannot audit a seller owned by any of them.
- **Registry:** the module slots, the epoch clock modules share, and the points modifier itself. It starts in shadow
  mode (`policyActive` is false): points pass unchanged.
- **Rewards:** one shared credit pool per epoch that every approved audit feeds, the claims and the
  claim delay. Credits for an epoch land only while it is the gate's current epoch; it turns claimable
  `claimDelayEpochs` whole epochs after it ends (by default 0, so at `e + 1`).
- **KBF:** the first module. Another module takes a free slot later, without a new core.

N is `VERIFICATION_V2_DEPLOYMENT_NONCE`: the deployer's next nonce when M006 first runs, and the
same N on every later run, never the nonce the deployer has by then. All four are deployed from
`VERIFICATION_OWNER`, which owns them. The emissions gate is read from usage accounting's
`emissionsGate()`. `V2_MINTER_ID` is `keccak256("antseed.emissions.verification.v2")`, a new gate
minter id: M003's results layer keeps `keccak256("antseed.emissions.verification.v1")`.

## Running it

Use the deployment runner, not a bare `forge script`:

```bash
pnpm contracts:deploy -- M006 --network base-mainnet --fork-test   # rehearsal on a local Base fork (BASE_MAINNET_RPC_URL)
pnpm contracts:deploy -- M006 --network base-mainnet --dry-run     # writes the plan to review
pnpm contracts:deploy -- M006 --network base-mainnet --broadcast --signer verificationOwner=<spec>
```

The runner (`scripts/deployments/m006.mjs`) broadcasts only from a clean tree and after a typed
confirmation. A first broadcast needs the reviewed dry-run plan, and its own build must give the same bytecode
for all four contracts as the dry run's; otherwise it stops before it saves or sends anything. A resumed broadcast
builds again too, and must match the build the deployment started with. A refused resume leaves the wrong build in
`out/`, so restore the original Foundry version and settings and run
`(cd packages/contracts && FOUNDRY_OUT=out forge build --via-ir)` from the repo root before you retry.
At its first run it pins N (the owner's pending nonce), the owner, the baseline addresses and any optional setting, KBF's slot guardrails included, in a
checkpoint, and every later run passes those to the script. A later run that asks for other values is
refused. Broadcast well before an epoch ends: if the epoch turns between the simulation and the last
transaction, setting the rewards start epoch reverts, and a new `--dry-run` and `--broadcast` resume from
the contracts already deployed. The runner compares each deployed contract's code with the local build and checks its
constructor wiring and owner. Once the history record exists it checks only what can never change, so a
new owner, or KBF moved to another auditor registry, never breaks a later run. The deployment counts as active only once KBF has its slot, it is
an audit on the rewards and the rewards have a start epoch. The runner then writes the history record `006-verification-modules`, adds
the four contracts to `current.json` and regenerates the node's contract addresses
(`verificationV2DeployBlock` is the auditor registry's block, the first of the four).

## Re-runs

A re-run resumes: a contract whose predicted address already has code is not deployed again. Re-run
with the original N. If the RPC cannot read a new contract's owner, the runner saves nothing and stops; run the
same command again. A nonce that lands just after an earlier M006 deployment from the same owner
(an auditor registry of the same gate and owner within the 64 nonces before it) is refused, so a re-run with the
then-current nonce never deploys a second set. If a contract is missing but its nonce has been used,
the script stops instead of deploying at another address.

The wiring only fills what is still unset:

| Setting | Set only while |
|---|---|
| Module slot 0 | the slot is empty |
| KBF on the rewards | it is not allowed and the rewards are off (a stopped audit stays stopped) |
| Rewards start epoch | the rewards are off |
| Timing | the value is still the contract's default |
| Auditor roles | the auditor has no roles and no auditor was ever revoked |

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
2. **KBF as a rewards audit**: `setAudit(kbf, true)`, then `setRewardsStartEpoch(epoch)`. Every allowed
   audit credits into one pool per epoch, split by credits alone. Rewards start in `rewards.firstEpoch()`.
   The rewards contract takes no start epoch in the past, so a run resumed after that epoch starts them in
   the current one.
3. **Optional settings**, below.

| Variable | Default | Meaning |
|---|---|---|
| `KBF_SLOT_ENABLED`, `KBF_SLOT_CAN_REVOKE_BONUSES` | `true`, `false` | KBF's guardrail flags |
| `KBF_SLOT_MIN_SELLER_CAP_BPS`, `KBF_SLOT_MIN_BUYER_CAP_BPS` | 0 | Floors on its cuts |
| `KBF_SLOT_MAX_SELLER_BONUS_BPS`, `KBF_SLOT_MAX_BUYER_BONUS_BPS` | 5,000 | Ceilings on its bonuses |
| `V2_REWARDS_START_EPOCH` | `rewards.firstEpoch()` | First epoch credits count; the current epoch if it has passed. Rewards cannot be left off |
| `VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS` | unset (0) | Whole epochs of holdback after an epoch ends, 0 to 8 |
| `V2_AUDITORS` | none | Comma-separated auditor addresses |
| `V2_AUDITOR_ROLE_MASK` | `ROLE_KBF` (1) | Role mask for every address in `V2_AUDITORS` |

The script checks every range above before it sends anything. A run stops before Forge starts when `packages/contracts/.env`
gives one of these settings another value than the run uses, since Forge reads that file itself; write a list there on one line.

## Manual owner steps after the broadcast

The script does none of these. Until they are done the V2 rewards contract cannot mint and V2 verdicts
change no points. Do them in this order:

1. **Verification owner, when the script did not:** approve auditors
   (`auditorRegistry.setAuditorRoles`). Check that `rewards.rewardsStartEpoch()` is no later than the epoch
   the gate switch below takes effect. Budget of an epoch nobody earned credits in simply stays unminted.
2. **Emissions gate owner:** give the V2 rewards contract a minter under the new id, and stop the V1
   verification minter's share. Shares on the gate never sum above 100,000, so lower the V1 share first,
   in the same batch:

   ```solidity
   gate.removeMinter(keccak256("antseed.emissions.verification.v1"));      // share 0, controller kept
   gate.setMinter(keccak256("antseed.emissions.verification.v2"), rewards, v1Share, true);
   ```

   `removeMinter` keeps the V1 controller, so M003's results layer can still claim the epochs it earned.
   Do not call `setMinterController` on the V1 id. Afterwards `rewards.minterIdMatches()` returns true.
   The switch takes effect from the next epoch. Note that the V2 CLI's `antseed verifier rewards` reads
   only `AntseedVerificationRewards` and does not display pre-cutover V1 earnings; auditors with unclaimed
   V1 epochs can claim them with a pinned pre-V2 CLI or by calling `claimAuditorReward(kbfAuditAddress, epoch)`
   directly on the V1 `AntseedVerificationResults` contract from the M003 deployment record (using the M003
   KBF audit address and signing from the auditor account that earned the credits).
3. **Shadow period (keep V1 points active while V2 collects verdicts):** before touching the points
   policy registry, leave `verificationPointsPolicyV1` registered and `verificationRegistry.policyActive`
   set to `false`. Wait for V2 auditors to re-audit every service with a still-live V1 verdict
   (including enough distinct reports to confirm any live V1 `DIFF`s), and verify coverage on
   `verificationRegistry.agentMultipliers(agentId)`. Removing V1 before V2 has replacement verdicts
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

On a local Anvil chain, `script/DeployLocalFull.s.sol`'s `wireVerificationV2()` does steps 2 and 3 from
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

So a local run must advance one epoch after the bootstrap before it can expect credits or a V2 budget.
