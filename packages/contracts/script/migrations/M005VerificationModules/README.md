# M005 — Verification modules (V2)

Deploys the V2 verification contracts and wires what their owner can wire alone. It does not touch
the emissions gate, the points policy registry, the M003 contracts, staking or the protocol registry.

| Nonce | Contract | Constructor |
|---|---|---|
| N | `AntseedAuditorRegistry` | `(emissionsGate, owner)` |
| N+1 | `AntseedVerificationRegistry` | `(emissionsGate, owner)` |
| N+2 | `AntseedVerificationRewards` | `(emissionsGate, V2_MINTER_ID, owner)` |
| N+3 | `AntseedEpochBoundaries` | `(emissionsGate, blockhashStore)` |
| N+4 | `AntseedVerificationPointsPolicyV2` | `(verificationRegistry, sellerPools, owner)` |
| N+5 | `AntseedKbfAuditsV2` | `(auditorRegistry, verificationRegistry, rewards, sellerPools, identityRegistry, owner)` |
| N+6 | `AntseedBillingAudits` | `(auditorRegistry, verificationRegistry, rewards, sellerPools, identityRegistry, owner)` |
| N+7 | `AntseedCaptiveBaseAudits` | `(auditorRegistry, verificationRegistry, usageAccounting, sellerPools, owner)` |
| N+8 | `AntseedTeeAttestationAudits` | `(auditorRegistry, verificationRegistry, identityRegistry, owner)` |

N is `VERIFICATION_V2_DEPLOYMENT_NONCE`, the deployer's next nonce. All nine are deployed from
`VERIFICATION_OWNER`, which owns every one that has an owner (`AntseedEpochBoundaries` has none).
The emissions gate is read from usage accounting's `emissionsGate()`. `V2_MINTER_ID` is
`keccak256("antseed.emissions.verification.v2")`, a new gate minter id: M003's results layer keeps
`keccak256("antseed.emissions.verification.v1")`.

The script is re-runnable: a contract whose predicted address already has code is not deployed
again, and wiring already in place is not sent again. If a contract is missing but its nonce has
been used, the script stops instead of deploying at another address. After the broadcast it checks
the gate, owners, pending ownership transfers, every constructor address and every setting below.

## What the script wires

In the same broadcast, from `VERIFICATION_OWNER`:

1. **Module slots** on the verification registry, `setModule(slot, module, guardrails)`:

   | Slot | Module | enabled | canSetFault | minSellerCapBps | minBuyerCapBps | maxSellerBonusBps | maxBuyerBonusBps | canDisqualifyStanding |
   |---|---|---|---|---|---|---|---|---|
   | 0 | `AntseedKbfAuditsV2` | true | true | 0 | 0 | 2,000 | 2,000 | false |
   | 1 | `AntseedCaptiveBaseAudits` | true | true | 0 | 0 | 0 | 0 | false |
   | 2 | `AntseedTeeAttestationAudits` | true | false | 10,000 | 10,000 | 1,000 | 0 | false |
   | 3 | `AntseedBillingAudits` | true | true | 0 | 0 | 0 | 0 | false |

2. **Rewards:** `rewards.setAudit(kbf, true, PRO_RATA)` and `rewards.setAudit(billing, true,
   PRO_RATA)`, then `setAuditShareBps` for each (5,000 and 5,000 by default; a re-run lowers a share
   before it raises the other). Rewards stay off (`REWARDS_OFF`) unless `V2_REWARDS_START_EPOCH` is
   set; then `setRewardsStartEpoch(kbf, epoch)` and `setRewardsStartEpoch(billing, epoch)`. The
   captive-base and TEE modules earn no rewards.
3. **Billing excessive-price check:** `billing.setCheckSeverity(4, severity)` for check bit 4
   (`CHECK_EXCESSIVE_PRICE`). The contract's constructor sets it to `CRITICAL`; M005 sets `OBSERVE`
   unless `BILLING_EXCESSIVE_PRICE_SEVERITY=CRITICAL`. `OBSERVE` records findings with no penalty.
4. **Timing, only when set:** `verificationRegistry.setGraceSeconds`,
   `verificationRegistry.setClaimDelayEpochs`, `rewards.setGraceSeconds`,
   `rewards.setClaimDelayEpochs`. Unset, the contracts keep their defaults (no grace, no delay).
5. **Auditors, only when set:** each address in `V2_AUDITORS` gets
   `auditorRegistry.setAuditorRoles(auditor, mask)`.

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
| `VERIFICATION_OWNER` | Deployer and owner of the nine contracts |
| `VERIFICATION_V2_DEPLOYMENT_NONCE` | The deployer's nonce for the first contract (N) |

Optional:

| Variable | Default | Meaning |
|---|---|---|
| `EPOCH_BOUNDARIES_BLOCKHASH_STORE` | `0x0` (none) | Block hash store of the epoch boundaries; must have code when set |
| `<MODULE>_SLOT_ENABLED` | `true` | Slot guardrail, see the slot table |
| `<MODULE>_SLOT_CAN_SET_FAULT` | per slot table | |
| `<MODULE>_SLOT_MIN_SELLER_CAP_BPS` | per slot table | 0 to 10,000 |
| `<MODULE>_SLOT_MIN_BUYER_CAP_BPS` | per slot table | 0 to 10,000 |
| `<MODULE>_SLOT_MAX_SELLER_BONUS_BPS` | per slot table | 0 to 5,000 (the registry's cap) |
| `<MODULE>_SLOT_MAX_BUYER_BONUS_BPS` | per slot table | 0 to 5,000 |
| `<MODULE>_SLOT_CAN_DISQUALIFY_STANDING` | `false` | |
| `KBF_V2_SHARE_BPS` | 5,000 | KBF's share of the V2 rewards budget |
| `BILLING_SHARE_BPS` | 5,000 | Billing's share; the two together at most 10,000 |
| `V2_REWARDS_START_EPOCH` | unset (rewards off) | First epoch KBF and billing credits count |
| `BILLING_EXCESSIVE_PRICE_SEVERITY` | `OBSERVE` | `OBSERVE` or `CRITICAL`; anything else stops the script |
| `VERIFICATION_REGISTRY_GRACE_SECONDS` | unset | Audit window into the next epoch, 0 to one epoch |
| `VERIFICATION_REGISTRY_CLAIM_DELAY_EPOCHS` | unset | 0 to 8 |
| `VERIFICATION_REWARDS_GRACE_SECONDS` | unset | Credit window into the next epoch, 0 to one epoch |
| `VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS` | unset | 0 to 8 |
| `V2_AUDITORS` | none | Comma-separated auditor addresses |
| `V2_AUDITOR_ROLE_MASK` | `ROLE_KBF \| ROLE_BILLING \| ROLE_TEE_ATTESTATION` (25) | Role mask for every address in `V2_AUDITORS` |

`<MODULE>` is `KBF` (slot 0), `CAPTIVE` (slot 1), `TEE` (slot 2) or `BILLING` (slot 3), for example
`KBF_SLOT_MAX_SELLER_BONUS_BPS=1500`. A guardrail variable left unset keeps the slot table's value.

```bash
cd packages/contracts
forge script script/migrations/M005VerificationModules/Deploy.s.sol --rpc-url "$RPC_URL" \
  --sender "$VERIFICATION_OWNER"
# then add: --broadcast --verify --account <name>
```

## Manual owner steps after the broadcast

The script does none of these. Until they are done the V2 rewards contract cannot mint and the V2
points policy changes no points.

1. **Emissions gate owner:** give the V2 rewards contract a minter under the new id, and stop the
   V1 verification minter's share. Shares on the gate never sum above 100,000, so lower the V1 share
   first, in the same batch:

   ```solidity
   gate.removeMinter(keccak256("antseed.emissions.verification.v1"));      // share 0, controller kept
   gate.setMinter(keccak256("antseed.emissions.verification.v2"), rewards, v1Share, true);
   ```

   `removeMinter` keeps the V1 controller, so M003's results layer can still claim the epochs it
   earned. Do not call `setMinterController` on the V1 id. Afterwards `rewards.minterIdMatches()`
   returns true.
2. **Points policy registry owner and verification owner:** cut the points policy over in one
   batch. Never leave the V1 verification points policy and PolicyV2 registered together, or both
   adjust the same settlement:

   ```solidity
   pointsPolicyRegistry.removePolicy(verificationPointsPolicyV1);  // only if registered
   pointsPolicyRegistry.registerPolicy(verificationPointsPolicyV2);
   verificationPointsPolicyV2.setPolicyActive(true);               // verification owner
   ```

   PolicyV2 starts inactive: registered but inactive, it passes points unchanged.
3. **Verification owner, when not done by the script:** approve auditors
   (`auditorRegistry.setAuditorRoles`) and turn rewards on (`rewards.setRewardsStartEpoch(audit,
   epoch)`, at least `rewards.firstEpoch()`).

On a local Anvil chain, `script/DeployLocalFull.s.sol`'s `wireVerificationV2()` does steps 1 and 2.

## Timing

- `rewards.firstEpoch` is the epoch after the one the rewards contract was deployed in. Nothing
  earlier is ever credited, awarded or settled by it.
- A module slot set now cuts claims (`agentClaimBps`) only from the next epoch. Live multipliers
  follow the slot at once.
- The gate's minter shares are checkpointed from the next epoch: the V2 minter has no budget in the
  epoch it is added, and the V1 minter keeps its share for that epoch.

So a local run must advance one epoch after the bootstrap before it can expect credits, a V2 budget
or claim cuts.
