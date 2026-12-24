# M006 — Pool power cap policy (AIP-8)

Deploys `AntseedPoolPowerCapPolicy`, and nothing else. The script is `DeployPoolPowerCap.s.sol`,
named apart from the other migrations' `Deploy.s.sol` so its Foundry receipts never replace theirs.

| Nonce | Contract | Constructor |
|---|---|---|
| N | `AntseedPoolPowerCapPolicy` | `(sellerPools, maxPoolShareBps, owner)` |

N is `POOL_POWER_CAP_DEPLOYMENT_NONCE`, the next nonce of `POOL_POWER_CAP_DEPLOYER`. The owner
(`POOL_POWER_CAP_OWNER`, `Ownable2Step`) is set in the constructor, so it can be the usage
accounting owner (the Safe) directly, and M006 sends no other transaction. The deployer may be the
owner too. `sellerPools` is read from `usageAccounting.sellerPools()` and must match the ledger.

`POOL_POWER_CAP_SHARE_BPS` is the largest share of the network's total pool power that counts toward
one pool's reward weight, 1 to 10,000. **Deploy with 10,000: the cap is off** and `poolWeight`
returns raw power, so the policy can be installed before the share is chosen.

It does **not** call `usageAccounting.setPoolWeightPolicy`. Until the accounting owner sets it, no
reward weight changes, and while the share is 10,000 setting it changes nothing either.

## Manual steps after the broadcast, in order

1. **Install, switched off.** The usage accounting owner (the Safe), at any time:

   ```solidity
   usageAccounting.setPoolWeightPolicy(poolPowerCapPolicy);
   ```

   With a share of 10,000 every pool keeps its raw power. Check:
   `usageAccounting.poolWeightPolicy()` is the policy, and `policy.poolWeight(agentId, epoch, power)`
   equals `power` for any pool.
2. **Announce the share.** AIP-8: the share must be announced publicly, with its reasoning, before
   it is switched on. The same holds for every later change.
3. **Switch on.** The policy owner (the Safe):

   ```solidity
   poolPowerCapPolicy.setMaxPoolShareBps(announcedShareBps);
   ```

   It applies from the next epoch (`sellerPools.currentEpoch() + 1`), so no epoch is weighted by two
   shares. Check: `policy.maxPoolShareBps(currentEpoch)` is still the old share and
   `policy.maxPoolShareBps(currentEpoch + 1)` the new one; from that epoch,
   `policy.poolWeight(agentId, epoch, power)` is below `power` only for a pool above the share
   (`policy.maxPoolPower(epoch, power)` is the ceiling).

## Switching off

- `poolPowerCapPolicy.setMaxPoolShareBps(10000)`: raw power again from the next epoch. Preferred,
  since it never splits an epoch.
- Later, if wanted, `usageAccounting.setPoolWeightPolicy(address(0))` unsets the slot (raw power).
  Unsetting while a share below 10,000 is in effect changes the weight in the middle of an epoch.

## Cost

While the policy is set, every settlement that books pool points calls it. At a share of 10,000 it
returns before reading pool power, which adds about 5,000 gas (the call and one storage slot). With
the cap on it adds about 15,000 to 30,000 gas per settlement, depending on the epoch: the read of
total pool power reads up to one cold storage slot per set bit of the epoch.

## Configuration

- Use the canonical network `current.json` usage accounting and seller pools. Usage accounting's
  `sellerPools()` must be the ledger's seller pools.
- Set `POOL_POWER_CAP_DEPLOYER` to the deploying wallet and supply it with
  `--signer poolPowerCapDeployer=<spec>`. It need not own usage accounting.
- Set `POOL_POWER_CAP_OWNER` to the policy owner, normally the usage accounting owner (the Safe).
- Set `POOL_POWER_CAP_SHARE_BPS=10000`. It is fixed in the checkpoint; change it later on the policy
  (`setMaxPoolShareBps`).
- Set the network RPC environment variable and `BASESCAN_API_KEY` as for the other migrations.

## Rollout

```bash
cd packages/contracts && forge build && cd ../..
pnpm contracts:deploy -- M006 --network base-mainnet --fork-test
pnpm contracts:deploy -- M006 --network base-mainnet --dry-run
pnpm contracts:deploy -- M006 --network base-mainnet --broadcast \
  --signer poolPowerCapDeployer=account:<name>
```

Then the manual steps above. These commands are instructions, not evidence of a completed deployment.

## Resume and records

The checkpoint (`.deployments/m006-pool-power-cap-<network>.json`) saves the deployment nonce, the
predicted address, deployer, owner, usage accounting, seller pools and share before the broadcast.
Resume with the same command: a deployed policy is checked against the local artifact, its seller
pools, its owner with no pending transfer, and the share in the current epoch, and only a missing
deploy is sent. Once the release is recorded, a rerun sends nothing and no longer checks the owner or
the share, which the owner may have changed by then. If the policy is absent but its nonce is used
or pending, the migration stops instead of deploying elsewhere.

Once deployed, the runner appends `history/006-pool-power-cap.json`, adds
`contracts.poolPowerCapPolicy` to `current.json` and records the settings under
`verificationConfiguration.poolPowerCap`. Clients don't read this address, so no package release
depends on it. M006 records neither the accounting slot nor later share changes.
