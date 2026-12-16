# M005 — Verification modules (V2)

Deploys the V2 verification contracts and wires what their owner can wire alone. It does not touch
the emissions gate, the points policy registry, the M003 contracts, staking or the protocol registry.

| Nonce | Contract | Constructor |
|---|---|---|
| N | `AntseedAuditorRoster` | `(emissionsGate, owner)` |
| N+1 | `AntseedAuditorRegistry` | `(emissionsGate, auditorRoster, owner)` |
| N+2 | `AntseedVerificationRegistry` | `(emissionsGate, owner)` |
| N+3 | `AntseedVerificationRewards` | `(emissionsGate, V2_MINTER_ID, owner)` |
| N+4 | `AntseedEpochBoundaries` | `(emissionsGate, blockhashStore)` |
| N+5 | `AntseedVerificationPointsPolicyV2` | `(verificationRegistry, sellerPools, owner)` |
| N+6 | `AntseedKbfAuditsV2` | `(auditorRegistry, verificationRegistry, rewards, sellerPools, identityRegistry, owner)` |
| N+7 | `AntseedBillingAudits` | `(auditorRegistry, verificationRegistry, rewards, sellerPools, identityRegistry, owner)` |
| N+8 | `AntseedCaptiveBaseAudits` | `(auditorRegistry, verificationRegistry, usageAccounting, sellerPools, owner)` |
| N+9 | `AntseedTeeAttestationAudits` | `(auditorRegistry, verificationRegistry, identityRegistry, owner)` |

The modules ask `AntseedAuditorRegistry`, a facade that holds no auditors: it forwards every read to
the roster in charge of the epoch asked about. `AntseedAuditorRoster` is that roster for every epoch
until the owner hands later epochs to another one with `auditorRegistry.setBackend` (for example a
roster of enclave-attested auditors) or back. Auditor roles, payouts and profiles are written on the
roster; the node and the CLI find it with `auditorRegistry.backendAt(epoch)`, so it is not one of the
nine addresses they are configured with.

N is `VERIFICATION_V2_DEPLOYMENT_NONCE`: the deployer's next nonce when M005 first runs, and the
same N on every later run, never the nonce the deployer has by then. All ten are deployed from
`VERIFICATION_OWNER`, which owns every one that has an owner (`AntseedEpochBoundaries` has none).
The emissions gate is read from usage accounting's `emissionsGate()`. `V2_MINTER_ID` is
`keccak256("antseed.emissions.verification.v2")`, a new gate minter id: M003's results layer keeps
`keccak256("antseed.emissions.verification.v1")`.

## Running it

Use the deployment runner, not a bare `forge script`:

```bash
pnpm contracts:deploy -- M005 --network base-mainnet --fork-test   # rehearsal on a Base fork after M001
pnpm contracts:deploy -- M005 --network base-mainnet --dry-run     # writes the plan to review
pnpm contracts:deploy -- M005 --network base-mainnet --broadcast --signer verificationOwner=<spec>
```

The runner (`scripts/deployments/m005.mjs`) broadcasts only from a clean tree and after a typed
confirmation. At its first run it pins N (the owner's pending nonce), the owner, the baseline
addresses, the block hash store and the rewards shares in a checkpoint, and every later
run passes that N to the script. It compares each deployed contract's code with the local build,
checks its constructor wiring and owner, and after the broadcast writes the history record
`005-verification-modules`, adds the ten contracts to `current.json` and regenerates the node's
contract addresses (`verificationV2DeployBlock` is the auditor roster's block, the first of the ten).

## Re-runs

A re-run resumes: a contract whose predicted address already has code is not deployed again. Re-run
with the original N. A nonce that lands just after an earlier M005 deployment from the same owner
(an auditor roster of the same gate and owner within the 64 nonces before it) is refused, so a
re-run with the then-current nonce never deploys a second set; if a contract is missing but its nonce
has been used, the script stops instead of deploying at another address.

The wiring only fills what is still unset, so a re-run never undoes what the owner changed after the
deployment. It never touches the billing or KBF checks, so both `configRound`s stay 0:

| Setting | Set only while |
|---|---|
| Module slot | the slot is empty |
| Audit on the rewards | the audit was never listed (a stopped audit stays stopped) |
| Audit share | its share is 0, and the total stays within 100% |
| Rewards start epoch | the audit's rewards are off |
| Timing | the value is still the contract's default (0) |
| Auditor roles | the auditor has no roles |

The script logs every setting as `set`, `in place` or `kept`, with the guardrails, shares
and timing it found. After the broadcast it checks the gate, owners, pending ownership transfers and
every constructor address.

## What the script wires

In the same broadcast, from `VERIFICATION_OWNER`:

1. **Module slots** on the verification registry, `setModule(slot, module, guardrails)`:

   | Slot | Module | enabled | canRevokeBonuses | minSellerCapBps | minBuyerCapBps | maxSellerBonusBps | maxBuyerBonusBps |
   |---|---|---|---|---|---|---|---|
   | 0 | `AntseedKbfAuditsV2` | true | false | 0 | 0 | 2,000 | 2,000 |
   | 1 | `AntseedCaptiveBaseAudits` | true | true | 0 | 0 | 0 | 0 |
   | 2 | `AntseedTeeAttestationAudits` | true | false | 10,000 | 10,000 | 2,500 | 2,500 |
   | 3 | `AntseedBillingAudits` | true | true | 0 | 0 | 0 | 0 |

2. **Rewards:** `rewards.setAudit(kbf, true, PRO_RATA)` and `rewards.setAudit(billing, true,
   PRO_RATA)`, then `setAuditShareBps` for each non-zero share (10,000 for KBF and 0 for billing by
   default, so only KBF earns credits until billing's share is raised). Rewards stay off
   (`REWARDS_OFF`) unless `V2_REWARDS_START_EPOCH` is set; then `setRewardsStartEpoch(kbf, epoch)` and
   `setRewardsStartEpoch(billing, epoch)`. Each audit's `maxAuditorShareBps` (2,000) and
   `maxCreditsPerAuditorPerEpoch` (100) stay at the contract's defaults. The captive-base and TEE
   modules earn no rewards.
3. **Timing, only when set:** `verificationRegistry.setGraceSeconds`, `rewards.setGraceSeconds`,
   `rewards.setClaimDelayEpochs`. Unset, the contracts keep their defaults (no grace, 1-epoch claim delay).
   When the run sets a grace, the rewards grace must be at least the registry grace (each read from
   the contract when unset): the registry takes last epoch's billing reports for its grace, and one
   that arrives after the rewards grace closed records its verdict but earns no credit. The script
   stops otherwise.
4. **Auditors, only when set:** each address in `V2_AUDITORS` gets
   `auditorRoster.setAuditorRoles(auditor, mask)`.

The billing checks keep the contract's defaults: input overbilling cuts 10%, output overbilling, an
impossible cache read, an excessive price and a tokenizer mismatch cut 50% each, and a claim above
usage is observed only. The owner changes a check later with `billing.setCheck(bit, (enabled, penaltyBps))`.

KBF V2's statistical model checks are on from its constructor: the questions (bit 0) and the
randomness check (bit 1). A `DIFF` names the checks that flagged it, and is recorded only when two
auditors flag the same check. The owner turns one off or on later with `kbf.setCheck(bit, enabled)`;
bits 2 to 15 are free for later tests.

## Environment

Required:

| Variable | Meaning |
|---|---|
| `EXPECTED_CHAIN_ID` | Chain the script must run on |
| `ANTSEED_REGISTRY` | Protocol registry; its `emissions()` must be usage accounting and its `identityRegistry()` the identity registry |
| `EXPECTED_IDENTITY_REGISTRY` | ERC-8004 identity registry |
| `SELLER_POOLS` | Seller pools; usage accounting must point at it |
| `USAGE_ACCOUNTING` | Usage accounting; its `emissionsGate()` is the gate every contract is built on |
| `POINTS_POLICY_REGISTRY` | Must be usage accounting's `pointsPolicy()`; only checked, never changed |
| `VERIFICATION_OWNER` | Deployer and owner of the ten contracts (the epoch boundaries have no owner) |
| `VERIFICATION_V2_DEPLOYMENT_NONCE` | The deployer's nonce for the first contract (N) |

Optional:

| Variable | Default | Meaning |
|---|---|---|
| `EPOCH_BOUNDARIES_BLOCKHASH_STORE` | none (see below) | Block hash store of the epoch boundaries; must have code when set |
| `EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE` | `false` | `true` deploys the boundaries without a store, on Base mainnet too |
| `<MODULE>_SLOT_ENABLED` | `true` | Slot guardrail, see the slot table |
| `<MODULE>_SLOT_CAN_REVOKE_BONUSES` | per slot table | |
| `<MODULE>_SLOT_MIN_SELLER_CAP_BPS` | per slot table | 0 to 10,000 |
| `<MODULE>_SLOT_MIN_BUYER_CAP_BPS` | per slot table | 0 to 10,000 |
| `<MODULE>_SLOT_MAX_SELLER_BONUS_BPS` | per slot table | 0 to 10,000 (the registry's cap) |
| `<MODULE>_SLOT_MAX_BUYER_BONUS_BPS` | per slot table | 0 to 10,000 |
| `KBF_V2_SHARE_BPS` | 10,000 | KBF's share of the V2 rewards budget (100% by default) |
| `BILLING_SHARE_BPS` | 0 | Billing's share (0 by default: earns no credits while 0); the two together at most 10,000 |
| `V2_REWARDS_START_EPOCH` | unset (rewards off) | First epoch KBF and billing credits count |
| `VERIFICATION_REGISTRY_GRACE_SECONDS` | unset | Audit window into the next epoch, 0 to one epoch |
| `VERIFICATION_REWARDS_GRACE_SECONDS` | unset | Credit window into the next epoch, 0 to one epoch, at least the registry grace |
| `VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS` | unset (1) | 1 to 8 |
| `V2_AUDITORS` | none | Comma-separated auditor addresses |
| `V2_AUDITOR_ROLE_MASK` | `ROLE_KBF \| ROLE_BILLING \| ROLE_TEE_ATTESTATION` (25) | Role mask for every address in `V2_AUDITORS` |

`<MODULE>` is `KBF` (slot 0), `CAPTIVE` (slot 1), `TEE` (slot 2) or `BILLING` (slot 3), for example
`KBF_SLOT_MAX_SELLER_BONUS_BPS=1500`. A guardrail variable left unset keeps the slot table's value.
The script checks every range above before it sends anything.

**Block hash store.** `AntseedEpochBoundaries` is immutable and has no owner: without a store, a
boundary nobody records within about 27 minutes (the 8,191 blocks of the EIP-2935 history contract)
can never be recorded, and fixing that
means redeploying one of the nine addresses the node treats as a set. On Base mainnet the script
therefore refuses none unless `EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE=true`. The runner defaults
to the store M001's wash-trading registry reads (Chainlink's BlockhashStore on Base,
`BASE_CHAINLINK_BLOCKHASH_STORE` in M001's `Deploy.s.sol`).

**Captive audits from the broadcast on.** `AntseedCaptiveBaseAudits` is permissionless: from the
broadcast on, anyone can record captive hits for the finished epochs inside its window, before any
auditor watches it. For a shadow period, deploy with `CAPTIVE_SLOT_ENABLED=false`; hits are then
recorded but cut nothing, and the owner enables the slot later with `setModuleEnabled(1, true)`.

## Manual owner steps after the broadcast

The script does none of these. Until they are done the V2 rewards contract cannot mint and the V2
points policy changes no points. Do them in this order:

1. **Verification owner, first (when not done by the script):** approve auditors
   (`auditorRoster.setAuditorRoles`) and turn rewards on (`rewards.setRewardsStartEpoch(kbf,
   epoch)` and `(billing, epoch)`, with `epoch` at least `rewards.firstEpoch()` and no later than the
   epoch the gate switch below takes effect). Both must be in place before, or in the same epoch as,
   the gate switch: once the V2 minter has a share, any epoch whose V2 budget has no auditors and no
   started rewards can be settled by anyone (`settleEpochRemainder`) to burn or the reserve, for good.
2. **Emissions gate owner:** give the V2 rewards contract a minter under the new id, and stop the
   V1 verification minter's share. Shares on the gate never sum above 100,000, so lower the V1 share
   first, in the same batch:

   ```solidity
   gate.removeMinter(keccak256("antseed.emissions.verification.v1"));      // share 0, controller kept
   gate.setMinter(keccak256("antseed.emissions.verification.v2"), rewards, v1Share, true);
   ```

   `removeMinter` keeps the V1 controller, so M003's results layer can still claim the epochs it
   earned. Do not call `setMinterController` on the V1 id. Afterwards `rewards.minterIdMatches()`
   returns true. The switch takes effect from the next epoch.
3. **Points policy registry owner and verification owner:** cut the points policy over in one
   batch. Never leave the V1 verification points policy and PolicyV2 registered together, or both
   adjust the same settlement:

   ```solidity
   pointsPolicyRegistry.removePolicy(verificationPointsPolicyV1);  // only if registered
   pointsPolicyRegistry.registerPolicy(verificationPointsPolicyV2);
   verificationPointsPolicyV2.setPolicyActive(true);               // verification owner
   ```

   PolicyV2 starts inactive: registered but inactive, it passes points unchanged.

On a local Anvil chain, `script/DeployLocalFull.s.sol`'s `wireVerificationV2()` does steps 2 and 3.
It also removes any other registered V1 verification points policy (one that answers `results()`),
so the two policies are never active together even when the V1 address is not given, and it resumes
a cutover that stopped part way.

## Timing

- `rewards.firstEpoch` is the epoch after the one the rewards contract was deployed in. Nothing
  earlier is ever credited, awarded or settled by it.
- Live multipliers follow a module slot at once. Verdicts act only on settlements from the
  moment they land: points already recorded, and the usage rewards paid from them, never change.
- The gate's minter shares are checkpointed from the next epoch: the V2 minter has no budget in the
  epoch it is added, and the V1 minter keeps its share for that epoch.

So a local run must advance one epoch after the bootstrap before it can expect credits or a V2
budget.
