### Added

- antseed-verifier: a built-in list of approved TEE providers, with Phala as its only entry, so `seller-provider-measured-image` can pass without a policy of your own. It needs a quote bound to the current check that a verified seller node fetched from the provider's own address, the provider's base system, and proof that the software it runs is its public GitHub code. New releases pass by themselves while the base system stays the same. `ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY` replaces the list, and a buyer that requires the claim still has to set it. Its limits:
  - The check covers the copy of the provider's gateway that answered it. Prompts are tied to the provider's address, not to that copy.
  - The exact match with public GitHub code covers Phala's gateway, not the software on the model servers behind it.
  - Settings the provider's operator passes in at runtime are not measured.
- antseed-verifier: sellers send that proof (the provider's boot log, deployment file and GitHub's signed record) for Phala. Sellers need to update for the claim to pass.
