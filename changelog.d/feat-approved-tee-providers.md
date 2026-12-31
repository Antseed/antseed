### Added

- antseed-verifier: a built-in list of approved TEE providers, Phala and 0G, so `seller-provider-measured-image` can pass without a policy of your own. It needs a quote bound to the current check that a verified seller node fetched from the provider's own address, the provider's base system, and proof that the software it runs is from its public GitHub release. New releases pass by themselves while the base system, and for 0G the start scripts and settings, stay the same. `ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY` replaces the list, and a buyer that requires the claim still has to set it.
- antseed-verifier: sellers send that proof (the provider's boot log, deployment file and GitHub's signed record) for these providers. Sellers need to update for the claim to pass.
