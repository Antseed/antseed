### Fixed

- Node, CLI, gateway-console and desktop: **Full TEE** is shown only when the model provider behind a TEE seller is also proven to run its signed public code (`seller-provider-code-proven`), not on a genuine TEE quote alone. A provider's TEE can be a relay that sends prompts on to a model API outside any TEE. By default only Phala can pass, once its seller runs an image that sends the proof. Other sellers that showed **Full TEE** now show **Partial TEE**. Routing and which sellers count as TEE don't change.
