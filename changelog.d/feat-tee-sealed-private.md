### Added

- CLI, Node and gateway-console: TEE sellers now earn one of two levels per model, worked out by the buyer from the seller's attested configuration. **Private (TEE)**: the seller node and the model provider behind it both run in verified confidential hardware. **Sealed (TEE)**: the seller node is verified and sends prompts only to approved providers, which receive them in plain text under their own terms. **Private (TEE)** requires the seller node to forward exclusively to that attested provider origin, while **Sealed (TEE)** is evaluated per model. An attested seller that sends prompts anywhere else, such as an unapproved relay, earns neither and shows no TEE badge.
- CLI: `--tee-level sealed|private` for gateway keys, presets and policies, and the `x-antseed-tee-level` request header, set the least level a request accepts. The seller's attestation is checked on the connection before anything is sent. An unknown level is refused with `400 invalid_tee_level`.
- CLI: a request no seller can answer at its TEE level fails with `tee_policy_blocked`, which names the best level available and the hosts behind it. It is marked as not worth retrying, and is never sent to a seller below the level.
- CLI and gateway-console: the network, model and seller views show which hosts a verified TEE seller sends prompts to, what that means for the buyer, and the technical proof. Policies can ask for **Sealed (TEE) only** or **Private (TEE) only**.
- CLI, Node and gateway-console: Venice.ai and OpenRouter count as approved upstreams for **Sealed (TEE)**, shown under their own terms. A seller that adds OpenRouter `plugins`, sends a model on as its web-searching `:online` variant, or turns on Venice web search or scraping earns no level.
- antseed-verifier: approved measurements for the Phala and 0G gateways are built in, each valid only for a quote that a verified seller node fetched from that provider's own address. `ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY` replaces them, and its entries can name such addresses as `origins`.
- antseed-verifier: a check returns typed facts about what it proved (`metadata.teeFacts`), so a buyer no longer reads the wording of a claim. Private (TEE) needs a buyer with this verifier version.
- Desktop: the privacy switch has three settings, **Anonymous**, **Sealed (TEE)** and **Private (TEE)**. A chat's earlier messages are not sent at a lower level than they were written in unless you agree. When a model has only Sealed (TEE) sellers, a chat in Private (TEE) says why and offers to switch or to browse Private (TEE) models; it never switches by itself. A message refused this way can be tried again on another model, files included, and one whose earlier steps may already have gone out says so. A message refused before it was sent stays on screen to be tried again, and is in no other request.
- Desktop: the model and seller menus show the TEE level, the verified hosts a seller sends prompts to, and a card with the technical proof. Under Auto the card describes the seller Auto expects to use, the one that answered last while it still qualifies, and says it isn't pinned.

### Changed

- CLI: `--require-tee`, `requireTee` in a policy and `x-antseed-require-tee` now mean at least Sealed (TEE). Before, any seller with an attested node passed, also one that sent prompts on to an unapproved relay.
- Desktop: a chat or setting kept from the earlier Private mode counts as Sealed (TEE), since that mode did not require the model provider to run in confidential hardware.

### Fixed

- antseed-verifier: attestation documents and measured seller configurations with a repeated JSON key are refused, since two readers could take different values from them. Evidence responses are counted as they arrive and cut off at 4 MB, whatever length they declare. A TDX quote whose debug mode can't be read, a seller signature that is not in canonical form, and a measured-image policy that can't be read now fail the check.
- CLI: a seller that serves a model through several providers is judged, and used, by the one that meets the level asked for. A router's pick, a pinned seller and a seller checked for the first time follow the same rule.
- CLI: a seller whose attestation could not be checked because of an outage is not held to have failed it, and is checked again.
- CLI: a model whose sellers could take a request in another API format, but are ruled out by a price limit, is reported as `model_not_found`, not `unsupported_protocol`.
- CLI: right after start, a request whose TEE checks rule out every seller found so far waits for more to be found, as one those sellers were already ruled out for does. `503 discovery_in_progress` says with `prompt_sent: false` that no part of the request was passed on.
- Desktop: while a privacy switch loads the new model list, prices and Free badges from the old one are hidden and don't choose a model.
