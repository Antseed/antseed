# M007 — TEE attestation audits

Adds one module to the V2 verification core that M006 deployed. It needs M006 and changes nothing M006
set up: KBF, the rewards, the points policy and the emissions gate stay as they are.

| Nonce | Contract | Constructor |
|---|---|---|
| N | `AntseedTeeAttestationAudits` | `(auditorRegistry, identityRegistry, owner)` |

Auditors with `ROLE_TEE_ATTESTATION` check a seller's attestation off chain and report the level it
proves. Once two payout addresses agree on the level and the image, the level is confirmed until the
next epoch ends:

- **Partial TEE (`NODE`):** a badge, no bonus.
- **Full TEE (`FULL_STACK`):** +25% points for the seller and its buyers.

The module is bonus-only. Its slot has both cap floors at 10,000 and may not revoke bonuses, so a TEE
report never cuts anybody's points. It earns no auditor credits.

An auditor can't attest or revoke its own operator's seller: one owned by the auditor, by its payout address or by
another address with that payout. With exactly two operators, a revocation can lack a second reporter when the seller
later becomes one operator's own; the attestation then ends when the owner calls `clearAttestation`, or when it expires,
at the latest after two epochs by default.

For now auditors attest only sellers that sell directly with their own wallet, not seller contracts. The rule
can be lifted once there is a design for attestations per peer.

N is `TEE_DEPLOYMENT_NONCE`: the next nonce of `VERIFICATION_OWNER` when M007 first runs, and the same N
on every later run. That wallet must own the verification registry, and the auditor registry too when
`TEE_AUDITORS` is set.

## Running it

Use the deployment runner, not a bare `forge script`:

```bash
pnpm contracts:deploy -- M007 --network base-mainnet --fork-test   # rehearsal on a Base fork after M006
pnpm contracts:deploy -- M007 --network base-mainnet --dry-run     # writes the plan to review
pnpm contracts:deploy -- M007 --network base-mainnet --broadcast --signer verificationOwner=<spec>
```

The runner (`scripts/deployments/m007.mjs`) reads the auditor registry and the verification registry from `current.json`, so it
refuses to start before M006 is recorded. At its first run it pins N, the owner, the baseline addresses,
the settings below and the auditor registry's `revocationNonce` in a checkpoint. A later run that asks for other
values is refused. A first broadcast needs the reviewed dry-run plan: the same commit, inputs and module
bytecode, or it stops before it saves or sends anything. A resumed broadcast needs the commit and the build the
deployment started with. The runner compares the deployed code with the local build and checks the wiring and the owner.
The deployment counts as active once the module holds slot 1 and every `TEE_AUDITORS` address has the TEE
role, or, when any role was revoked since the first run, once the module holds slot 1: grant the missing
roles yourself then. The runner then writes the history record `007-tee-attestation`, adds `teeAttestationAudits` to
`current.json` and regenerates the node's contract addresses.

Once the history record exists, the runner never wires again and checks only what can never change.

## What the script wires

In the same broadcast, from `VERIFICATION_OWNER`:

1. **The module in slot 1**, when the slot is empty.
2. **The TEE role** for each address in `TEE_AUDITORS` that does not have it. The role is added to the
   roles the auditor has, so a KBF auditor stays one.

| Variable | Default | Meaning |
|---|---|---|
| `TEE_SLOT_ENABLED` | `true` | `false` records attestations without a bonus |
| `TEE_SLOT_MAX_SELLER_BONUS_BPS`, `TEE_SLOT_MAX_BUYER_BONUS_BPS` | 2,500 | Ceilings on the bonus |
| `TEE_SLOT_MIN_SELLER_CAP_BPS`, `TEE_SLOT_MIN_BUYER_CAP_BPS` | 10,000 | Only 10,000 is accepted: the slot never cuts |
| `TEE_SLOT_CAN_REVOKE_BONUSES` | `false` | Only `false` is accepted |
| `TEE_AUDITORS` | none | Comma-separated auditor addresses |
| `TEE_BOOTSTRAP_REVOCATION_NONCE` | 0 | Roles are granted only while the auditor registry's `revocationNonce` is this. The runner sets it to the value it found at the first run |

A run stops before Forge starts when `packages/contracts/.env` gives one of these settings another value than the run
uses, since Forge reads that file itself; write the auditor list there on one line.

Until the release is recorded, a run also stops before Forge when `kbfAuditsV2.auditorRegistry()` is not the auditor
registry the run plans with, on the first run and on every resume. Bring the ledger or KBF V2 up to date first.

## Re-runs

A re-run resumes with the original N: a module that is already deployed is not deployed again, a slot the
owner changed is kept, and after any role was revoked no role is granted, so a revoked auditor stays
revoked. Refused before anything is sent:

- a nonce within the 64 after an earlier M007 deployment from the same owner;
- a new deployment while slot 1 already holds a module;
- a nonce the owner has already used for something else.

## Manual owner steps

- **Auditors:** `auditorRegistry.setAuditorRoles(auditor, roles | ROLE_TEE_ATTESTATION)` for anybody not in
  `TEE_AUDITORS`. It sets the whole mask, so include the roles the auditor already has.
- **Releases, before the first attestations and in this order:** `@antseed/antseed-verifier` with the image digest in its
  node claim, then Node and CLI releases that pin that version and carry the generated module address. Until an auditor
  and its running buyer use them, `tee attest` can't report NODE or FULL_STACK; a check that clearly fails can still
  report NONE. Buyers need no release for M007 beyond the one M006's manual step 4 asks for: they read the registry's
  combined multiplier.
- **Points:** the bonus applies to settlements once the V2 points policy is active (M006's manual step 4).
- **Pause:** `verificationRegistry.setModuleEnabled(1, false)`. Live attestations give their bonus again
  when it is re-enabled.

On a local Anvil chain, `script/DeployLocalFull.s.sol`'s `deployTeeAttestation()` adds the module to
M006's contracts from `AUDITOR_REGISTRY`, `VERIFICATION_REGISTRY` and `IDENTITY_REGISTRY`.
