### Fixed

- Node, CLI, gateway-console and desktop: **Full TEE** is shown only when the model provider behind a TEE seller also runs an image on the buyer's list of approved measurements (`seller-provider-measured-image`), not on a genuine TEE quote alone. A provider's TEE can be a relay that sends prompts on to a model API outside any TEE. The list is empty unless `ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY` is set, so sellers that showed **Full TEE** now show **Partial TEE**. Routing and which sellers count as TEE don't change.
