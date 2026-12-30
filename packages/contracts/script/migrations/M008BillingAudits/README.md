# M008 — Billing audits

Adds billing audits to the V2 verification core M006 deployed. It needs an active M006 and changes none
of its contracts or settings: it lists one more audit on the shared rewards pool and fills the empty module slot 2.

| Nonce | Contract | Constructor |
|---|---|---|
| N | `AntseedEpochBoundaries` | `(emissionsGate, blockhashStore)` |
| N+1 | `AntseedBillingAudits` | `(auditorRegistry, rewards, sellerPools, identityRegistry, owner)` |

- **Epoch boundaries:** the first block of each epoch, which anyone proves from two block headers. A
  billing audit picks its sample with the hash of that block, which nobody knew before the epoch began.
  The contract is immutable and has no owner.
- **Billing audits:** whether a seller bills what it served. A FAULT needs reports from two payout
  addresses. While it is live it cuts the seller and the buyer alike and cancels every module's bonus, except
  for an observe-only check, which changes nothing. The cuts of a seller's faulted services add up, to 100% at
  most. Billing never gives a bonus.

| Bit | Check | Cut |
|---|---|---|
| 0 | input overbilling | none, observe only |
| 1 | output overbilling | none, observe only |
| 2 | impossible cache counts | none, observe only |
| 3 | claim overcharge | none, observe only |
| 4 | tokenizer mismatch | 50% |

The owner gives an observe-only check a cut with `setCheck`. Bits 5 to 15 are free: the owner configures one with `setCheck`, without a new contract.

N is `BILLING_DEPLOYMENT_NONCE`: the deployer's next nonce when M008 first runs, and the same N on every
later run, never the nonce the deployer has by then. Both are deployed from `VERIFICATION_OWNER`, which
must own the auditor registry, the verification registry and the rewards.

## Running it

Use the deployment runner, not a bare `forge script`:

```bash
pnpm contracts:deploy -- M008 --network base-mainnet --fork-test   # rehearsal on a Base fork, after M006's
pnpm contracts:deploy -- M008 --network base-mainnet --dry-run     # writes the plan to review
pnpm contracts:deploy -- M008 --network base-mainnet --broadcast --signer verificationOwner=<spec>
```

The runner (`scripts/deployments/m008.mjs`) broadcasts only from a clean tree and after a typed
confirmation. At its first run it pins N, the owner, the M006 addresses, the block hash store, the
auditors below and the auditor registry's `revocationNonce` in a checkpoint, and every later run passes those to the script. A later run that asks for
other values is refused. A first broadcast needs the reviewed dry-run plan: the same commit, inputs and bytecode
of both contracts, or it stops before it saves or sends anything. A resumed broadcast needs the commit and the build
the deployment started with. The runner compares each deployed contract's code with the local build and checks its
constructor wiring and owner. The deployment counts as active only once billing holds slot 2 and every auditor asked for holds the billing role.
The runner then writes the history record `008-billing-audits`, adds the two contracts to `current.json`
and regenerates the node's contract addresses. Once the record exists it checks only what can never
change, and never wires again.

## What the script wires

In the same broadcast, from `VERIFICATION_OWNER`:

1. **Billing as a rewards audit**, `setAudit(billing, true)`: its credits go to the same pool as KBF's, by the
   same rules, from the epoch the rewards contract pays (`rewardsStartEpoch`, M006's setting). There is no
   share to split and no start epoch of its own.
2. **Billing in slot 2**, `setModule(2, billing, guardrails)`: enabled, both cap floors 0, no bonus on
   either side, and `canRevokeBonuses` true. It takes effect at once where the registry's `policyActive`
   is on. This is the commit point: the audit is listed before it, so billing never holds the slot without
   earning credits, and a filled slot means the wiring is done.
3. **Auditors:** `ROLE_BILLING` added to the roles each one already has.

| Variable | Default | Meaning |
|---|---|---|
| `EPOCH_BOUNDARIES_BLOCKHASH_STORE` | the runner: the store M001's wash-trading registry reads | Block hash source for headers older than the chain itself serves |
| `EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE` | `false` | `true` lets Base mainnet deploy without a store |
| `BILLING_AUDITORS` | none | Comma-separated auditor addresses |
| `BILLING_BOOTSTRAP_REVOCATION_NONCE` | 0 | Roles are granted only while the auditor registry's `revocationNonce` is this. The runner sets it to the value it found at the first run |

A run stops before Forge starts when `packages/contracts/.env` gives one of these settings another value than the run
uses, since Forge reads that file itself.

Until the release is recorded, a run also stops before Forge when `kbfAuditsV2.auditorRegistry()` is not the auditor
registry the run plans with, on the first run and on every resume. Bring the ledger or KBF V2 up to date first.

The script checks these before it sends anything:

- **Block hash store.** Base mainnet refuses a zero store unless it is allowed, because the boundaries can
  never be pointed at another one.
- **Core.** The auditor registry and the rewards read the same emissions gate as the verification registry.
- **Slot 2** is empty when billing is first deployed.

After the run, slot 2 must hold the billing module; any other module there fails the script.

A later swap of the auditor registry (`setAuditorRegistry`) moves every module in the same Safe batch: while
KBF V2 and billing name different ones, the CLI refuses to run or submit.

## Re-runs

A re-run resumes: a contract whose predicted address already has code is not deployed again. Re-run with
the original N. A nonce that lands within 64 nonces after an earlier M008 deployment from the same owner is
refused, so a re-run with the then-current nonce never deploys a second set.

The wiring only fills what is still unset:

| Setting | Set only while |
|---|---|
| Billing on the rewards | slot 2 is still empty and billing is not an audit yet |
| Module slot 2 | the slot is empty |
| `ROLE_BILLING` | the auditor lacks it and the auditor registry revoked no role since the first run |

Once billing holds slot 2 the rewards listing is never touched again, so an audit the owner stopped stays
stopped. Once any role has been revoked on the auditor registry after the first run, the script grants none, so it never
re-approves a revoked auditor. A revocation before the first run changes nothing. The owner then grants the role with
`auditorRegistry.setAuditorRoles(auditor, auditorRegistry.roles(auditor) | auditorRegistry.ROLE_BILLING())`.

Every setting is logged as `set`, `in place`, `kept` or `NOT set`, with the values found.

## Local chain

`script/DeployLocalFull.s.sol`'s `deployBillingAudits()` runs M008 on top of a local M006. It needs only
`VERIFICATION_REGISTRY` and reads the rest of the core from the KBF module in its slot 0.
