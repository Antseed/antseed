### Added

- antseed-verifier: a built-in list of approved TEE providers, Phala and 0G, so `seller-provider-measured-image` can pass without a policy of your own. It needs a quote bound to the current check that a verified seller node fetched from the provider's own address, and the provider's base system must match. It doesn't check which app the provider runs. `ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY` replaces the list.

### Changed

- Gateway console and desktop: the **Full TEE** tooltip says that Antseed trusts the provider to protect your prompt and that the exact software it runs isn't checked.
