### Added

- Stake-backed usage policy, second version (contracts): `AntseedStakeBackedUsagePolicyV2` is the stake-backed usage cap with an optional flat buyer weight. With `buyerReferenceWeight` set, a buyer is booked with the same reward weight at every seller pool whose weight is at or above the reference, so the same usage earns a buyer the same wherever it buys; a pool below the reference keeps its own weight. The cap is worked out first, as in the first version, so buyers keep the flat weight in full on usage under a pool's cap and `buyerBpsAboveCap` of it above. Seller and staker points, the cap and pool weight do not depend on the reference.
  - With no reference set it returns what the first version returns for the same settings, and a settlement costs no more gas.
  - A reference applies from the next epoch. Buyer points are lowered to carry the flat weight, so with a reference set they no longer equal a buyer's usage in micro-USDC, and an epoch's total buyer points can fall.
  - Its settings share one storage slot, so `pointsPerAnts` is limited to 64 bits and `commitmentEpochs` to 16; the first version accepts wider values.
  - Nothing is deployed or registered by this change. The policy replaces the first version in the points policy registry only when the registry owner swaps them.
