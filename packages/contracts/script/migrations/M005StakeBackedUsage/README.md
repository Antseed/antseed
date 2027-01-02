# M005 — Stake-backed usage policy (AIP-7)

Deploys `AntseedStakeBackedUsagePolicy` and sets it up, and nothing else. The script is
`DeployStakeBackedUsage.s.sol`, named apart from the other migrations' `Deploy.s.sol` so its Foundry
receipts never replace theirs.

| Nonce | Contract | Constructor |
|---|---|---|
| N | `AntseedStakeBackedUsagePolicy` | `(usageAccounting, owner)` |

N is `STAKE_BACKED_DEPLOYMENT_NONCE`, the deployer's next nonce. The contract is deployed from
`STAKE_BACKED_OWNER`, which owns it (`Ownable2Step`). In the same broadcast the owner sets:

- `setPointsPerAnts(STAKE_BACKED_POINTS_PER_ANTS)`: seller points a pool may earn per committed ANTS
  per epoch (1 point = 1 micro-USDC of usage, so 45,000 is $0.045 of usage per ANTS). Required and
  above 0: a policy deployed at 0 would pass every point through.
- `setBuyerBpsAboveCap(STAKE_BACKED_BUYER_BPS_ABOVE_CAP)`: the share of buyer points kept on usage
  above the cap, 0 to 10,000.
- `setCommitmentEpochs(STAKE_BACKED_COMMITMENT_EPOCHS)`: stake counts only with more than this many
  epochs of lock left. Below the seller pools' `MAX_STAKE_EPOCHS`; the policy deploys with 10, and no
  call is sent when the value is 10.

It does **not** register the policy in the `AntseedPointsPolicyRegistry` and transfers no
ownership. Until the policy is registered, no points change.

## Manual steps after the broadcast, in order

1. **Policy owner:** if the registry owner (a Safe) should own the policy, `policy.transferOwnership(safe)`,
   then the Safe calls `policy.acceptOwnership()`. Re-running M005 afterwards stops at the owner check;
   the history record keeps the deploying owner.
2. **Points policy registry owner:** append the policy:

   ```solidity
   pointsPolicyRegistry.registerPolicy(stakeBackedUsagePolicy);
   ```

   It must end up the **last** modifier; see [It must be the last policy](#it-must-be-the-last-policy).
3. Check: `registry.policyAt(registry.policyCount() - 1)` is the policy, and `policy.pointsCap(seller)`
   returns a finite cap for a staked seller.

The cap counts the seller points the pool already booked in the current epoch, including those booked
before the policy was registered.

## It must be the last policy

> **The stake-backed usage policy must be the last modifier in the `AntseedPointsPolicyRegistry`.
> Anywhere else it silently passes every point through: no cap, no error, no event.**

It caps the points that come out of the modifiers before it (it reads their factor first), so it has
to run after all of them. It checks this on every settlement (`policyAt(policyCount() - 1) == this`)
and turns itself off when it is not last, rather than cap the wrong amount.

How the registry orders policies:

- `registerPolicy` always **appends** to the end.
- `removePolicy` deletes one entry and **keeps the order** of the rest.
- There is no insert or reorder call, and at most 8 policies.

So any change to the registry while the policy is registered follows one of these, sent by the
registry owner (the Safe) **as one batched Safe transaction** (MultiSend), so no settlement runs
between the steps with the cap off or in the wrong place:

| Change | Calls, in order, in one batch |
|---|---|
| Add a new modifier `P` | `removePolicy(stakeBacked)`, `registerPolicy(P)`, `registerPolicy(stakeBacked)` |
| Replace modifier `old` with `new` | `removePolicy(old)`, `removePolicy(stakeBacked)`, `registerPolicy(new)`, `registerPolicy(stakeBacked)` |
| Remove a modifier `old` | `removePolicy(old)` (order of the rest is kept, so it stays last) |
| Replace the stake-backed policy itself | `removePolicy(stakeBacked)`, `registerPolicy(newStakeBacked)` |
| Turn the cap off | `removePolicy(stakeBacked)`, or the policy owner sets `setPointsPerAnts(0)` |

A modifier added after it would never be capped by it, and while it is not last the cap is simply
off; points booked in that time still count against the epoch's cap once it is back, since the cap
reads the pool's booked points for the epoch.

**After every registry change, check it is still last:**

```bash
REG=<current.json pointsPolicyRegistry>; N=$(cast call $REG 'policyCount()(uint256)' --rpc-url "$RPC_URL")
cast call $REG 'policyAt(uint256)(address)' $((N - 1)) --rpc-url "$RPC_URL"   # must be the stake-backed policy
cast call <policy> 'pointsCap(address)(uint256,uint256)' <a staked seller> --rpc-url "$RPC_URL"
# a cap of 2^256-1 means the policy is off or not last
```

Anyone writing a migration or runbook that calls `registerPolicy` (for example a new wash-trading or
verification policy, as in M003's *Replacing only the points policy*) must use the batches above.

## Configuration

- Use the canonical network `current.json` usage accounting and points policy registry. Usage
  accounting's `pointsPolicy()` must be the registry.
- Set `STAKE_BACKED_OWNER` to the deploying wallet and supply it with
  `--signer stakeBackedOwner=<spec>`. It need not own the registry.
- Set `STAKE_BACKED_POINTS_PER_ANTS`, `STAKE_BACKED_BUYER_BPS_ABOVE_CAP` and
  `STAKE_BACKED_COMMITMENT_EPOCHS`. All are fixed in the checkpoint; change them later on the policy
  (`setPointsPerAnts`, `setBuyerBpsAboveCap`, `setCommitmentEpochs`).
- Set the network RPC environment variable and `BASESCAN_API_KEY` as for the other migrations.

## Rollout

```bash
cd packages/contracts && forge build && cd ../..
pnpm contracts:deploy -- M005 --network base-mainnet --fork-test
pnpm contracts:deploy -- M005 --network base-mainnet --dry-run
pnpm contracts:deploy -- M005 --network base-mainnet --broadcast \
  --signer stakeBackedOwner=account:<name>
```

Then the manual steps above. These commands are instructions, not evidence of a completed deployment.

## Resume and records

The checkpoint (`.deployments/m005-stake-backed-usage-<network>.json`) saves the deployment nonce,
the predicted address, owner, usage accounting, points policy registry and both settings before the
broadcast. Resume with the same command: a deployed policy is checked against the local artifact and
its owner and usage accounting, and only the missing deploy or settings are sent. Once the release is
recorded, a rerun sends nothing: settings that differ from the record are a later owner change (for
example `setPointsPerAnts(0)`), so M005 never restores them, and it no longer checks the owner, which
may be the Safe by then. If the policy is
absent but its nonce is used or pending, the migration stops instead of deploying elsewhere.

Once deployed and set, the runner appends `history/005-stake-backed-usage.json`, adds
`contracts.stakeBackedUsagePolicy` to `current.json` and records the settings under
`verificationConfiguration.stakeBackedUsage`. Clients don't read this address, so no package release
depends on it. M005 records neither the registration nor later setting changes.
