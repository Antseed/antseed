# M005 — Verification modules (V2)

Deploys the V2 verification core and wires what its owner can wire alone. It does not touch the
emissions gate, the points policy registry, the M003 contracts, staking or the protocol registry.

| Nonce | Contract | Constructor |
|---|---|---|
| N | `AntseedAuditorRoster` | `(emissionsGate, owner)` |
| N+1 | `AntseedVerificationRegistry` | `(emissionsGate, sellerPools, owner)` |
| N+2 | `AntseedVerificationRewards` | `(emissionsGate, verificationRegistry, V2_MINTER_ID, owner)` |
| N+3 | `AntseedKbfAuditsV2` | `(auditorRoster, verificationRegistry, rewards, sellerPools, identityRegistry, owner)` |

- **Roster:** who may audit, in which role, and where their rewards go. A module moves to another
  roster with `setAuditorRegistry`, which also drops the reports still waiting for a quorum. An auditor
  proposes a payout address with `proposeAuditorPayout` and that address accepts it with
  `acceptAuditorPayout`, from the next epoch on. The owner sets one directly with `setAuditorPayout`; on
  a fresh roster, set the payouts before the roles and they apply at once.
- **Registry:** the module slots, the audit window, and the points modifier itself. It starts in shadow
  mode (`policyActive` is false): points pass unchanged. The enabled modules share at most 400,000 gas
  (`MAX_TOTAL_MODULE_GAS`): 8 modules at the default 50,000 each.
- **Rewards:** credits, claims and the claim delay. It follows the registry's audit window.
- **KBF:** the first module. Another module takes a free slot later, without a new core.

N is `VERIFICATION_V2_DEPLOYMENT_NONCE`: the deployer's next nonce when M005 first runs, and the
same N on every later run, never the nonce the deployer has by then. All four are deployed from
`VERIFICATION_OWNER`, which owns them. The emissions gate is read from usage accounting's
`emissionsGate()`. `V2_MINTER_ID` is `keccak256("antseed.emissions.verification.v2")`, a new gate
minter id: M003's results layer keeps `keccak256("antseed.emissions.verification.v1")`.

## Running it

Use the deployment runner, not a bare `forge script`:

```bash
pnpm contracts:deploy -- M005 --network base-mainnet --fork-test   # rehearsal on a Base fork after M001
pnpm contracts:deploy -- M005 --network base-mainnet --dry-run     # writes the plan to review
pnpm contracts:deploy -- M005 --network base-mainnet --broadcast --signer verificationOwner=<spec>
```

The runner (`scripts/deployments/m005.mjs`) broadcasts only from a clean tree and after a typed
confirmation. At its first run it pins N (the owner's pending nonce), the owner, the baseline
addresses, the KBF rewards share and any optional setting, KBF's slot guardrails included, in a
checkpoint, and every later run passes those to the script. A later run that asks for other values is
refused. It compares each deployed contract's code with the local build and checks its
constructor wiring and owner. Once the history record exists it checks only what can never change, so a
new owner, or KBF moved to another roster or registry, never breaks a later run. The deployment counts as active only once KBF has its slot, its share
and a rewards start epoch. The runner then writes the history record `005-verification-modules`, adds
the four contracts to `current.json` and regenerates the node's contract addresses
(`verificationV2DeployBlock` is the roster's block, the first of the four).

## Re-runs

A re-run resumes: a contract whose predicted address already has code is not deployed again. Re-run
with the original N. A nonce that lands just after an earlier M005 deployment from the same owner
(a roster of the same gate and owner within the 64 nonces before it) is refused, so a re-run with the
then-current nonce never deploys a second set. If a contract is missing but its nonce has been used,
the script stops instead of deploying at another address.

The wiring only fills what is still unset:

| Setting | Set only while |
|---|---|
| Module slot 0 | the slot is empty |
| KBF on the rewards | it was never listed (a stopped audit stays stopped) |
| KBF rewards start epoch | its rewards are off and it is not stopped |
| KBF share | its share is 0, and the total stays within 100% |
| Timing | the value is still the contract's default |
| Auditor roles | the auditor has no roles and no auditor was ever revoked |

Once the history record exists, the runner never wires again, so a share the owner set to 0 or rewards
it turned off stay that way. A bare `forge script` has no such record: it reads both as unset and sets
them again.

The script logs every setting as `set`, `in place` or `kept`, with the values it found. After the
broadcast it checks the gate, the owners, pending ownership transfers, every constructor address, and
that KBF's rewards have a start epoch unless the owner stopped it.

## What the script wires

In the same broadcast, from `VERIFICATION_OWNER`:

1. **KBF in slot 0**, `setModule(0, kbf, guardrails)`: enabled, both cap floors 0 (it may cut the seller
   and the buyer to 0), at most +20% (2,000 bps) for each side, and `canRevokeBonuses` false, so a DIFF
   cancels KBF's own bonus but not another module's.
2. **KBF as the rewards audit**: `setAudit(kbf, true)`, then `setRewardsStartEpoch`, then
   `setAuditShareBps`. Rewards start in `rewards.firstEpoch()`, the first epoch a share can apply to.
   The rewards contract takes no start epoch in the past, so a run resumed after that epoch starts them in
   the current one.
3. **Optional settings**, below.

| Variable | Default | Meaning |
|---|---|---|
| `KBF_SLOT_ENABLED`, `KBF_SLOT_CAN_REVOKE_BONUSES` | `true`, `false` | KBF's guardrail flags |
| `KBF_SLOT_MIN_SELLER_CAP_BPS`, `KBF_SLOT_MIN_BUYER_CAP_BPS` | 0 | Floors on its cuts |
| `KBF_SLOT_MAX_SELLER_BONUS_BPS`, `KBF_SLOT_MAX_BUYER_BONUS_BPS` | 2,000 | Ceilings on its bonuses |
| `KBF_V2_SHARE_BPS` | 10,000 | KBF's share of the V2 budget, 1 to 10,000 |
| `V2_REWARDS_START_EPOCH` | `rewards.firstEpoch()` | First epoch KBF credits count; the current epoch if it has passed. Rewards cannot be left off |
| `VERIFICATION_REGISTRY_GRACE_SECONDS` | unset (0) | Audit window into the next epoch, 0 to one epoch |
| `VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS` | unset (1) | Whole epochs of holdback after an epoch is final, 1 to 8 |
| `V2_AUDITORS` | none | Comma-separated auditor addresses |
| `V2_AUDITOR_ROLE_MASK` | `ROLE_KBF` (1) | Role mask for every address in `V2_AUDITORS` |

The script checks every range above before it sends anything.

## Manual owner steps after the broadcast

The script does none of these. Until they are done the V2 rewards contract cannot mint and V2 verdicts
change no points. Do them in this order:

1. **Verification owner, when the script did not:** approve auditors
   (`auditorRoster.setAuditorRoles`). Check that `rewards.auditConfig(kbf).rewardsStartEpoch` is no later
   than the epoch the gate switch below takes effect. While no audit with a share has started its
   rewards, `settleEpochRemainder` settles nothing for that epoch. Once one has, the part of the budget
   nobody earned can be settled by anyone, so an epoch with a V2 share and no working auditor is lost to
   the burn and the reserve.
2. **Emissions gate owner:** give the V2 rewards contract a minter under the new id, and stop the V1
   verification minter's share. Shares on the gate never sum above 100,000, so lower the V1 share first,
   in the same batch:

   ```solidity
   gate.removeMinter(keccak256("antseed.emissions.verification.v1"));      // share 0, controller kept
   gate.setMinter(keccak256("antseed.emissions.verification.v2"), rewards, v1Share, true);
   ```

   `removeMinter` keeps the V1 controller, so M003's results layer can still claim the epochs it earned.
   Do not call `setMinterController` on the V1 id. Afterwards `rewards.minterIdMatches()` returns true.
   The switch takes effect from the next epoch.
3. **Points policy registry owner and verification owner:** cut the points policy over in one batch.
   Never leave the V1 verification points policy and the V2 registry active together, or both adjust the
   same settlement:

   ```solidity
   pointsPolicyRegistry.removePolicy(verificationPointsPolicyV1);  // only if registered
   pointsPolicyRegistry.registerPolicy(verificationRegistry);
   verificationRegistry.setPolicyActive(true);                     // verification owner
   ```

   For a shadow period, register the registry and leave it inactive: `agentMultipliers(agentId)` already
   shows what would apply.

On a local Anvil chain, `script/DeployLocalFull.s.sol`'s `wireVerificationV2()` does steps 2 and 3 from
`EMISSIONS_GATE`, `POINTS_POLICY_REGISTRY` and `VERIFICATION_REWARDS`, with `VERIFICATION_POINTS_POLICY`
(the V1 policy) and `VERIFICATION_V2_MINTER_SHARE` optional. It refuses to move the share while KBF is
stopped, has no share of the rewards, or would start its rewards later than the share does. It also removes any other registered V1 verification
points policy (one that answers `results()`), and it resumes a cutover that stopped part way.

## Timing

- `rewards.firstEpoch` is the epoch after the one the rewards contract was deployed in. Nothing earlier
  is ever credited or settled by it.
- Multipliers follow a module slot at once. Verdicts act only on settlements from the moment they land:
  points already recorded, and the usage rewards paid from them, never change.
- The gate's minter shares are checkpointed from the next epoch: the V2 minter has no budget in the
  epoch it is added, and the V1 minter keeps its share for that epoch.

So a local run must advance one epoch after the bootstrap before it can expect credits or a V2 budget.
