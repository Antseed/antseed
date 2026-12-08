# Proposal: advertise a per-service prompt-size limit (`maxPromptTokens`)

**Status:** implemented in this change · **Target:** metadata v20 · **Area:** discovery / `serviceCapabilities`

## Problem

A seller's **context window** (`serviceCapabilities.contextWindow`) describes what the
*model* can handle. It is not the same as the largest prompt a *seller* will actually
accept for a service. Sellers that run a free or otherwise size-limited tier cap the
prompt they will serve as a matter of **policy** — typically far below the model's
context window — so that one oversized request cannot consume a shared budget.

Today that policy cap is invisible on the network. A buyer only discovers it by sending
a large prompt and getting it rejected (`400`) after the round-trip. On a free or
size-limited tier this wastes the transfer and the buyer's time whenever a prompt is
larger than the tier accepts, which happens often when a buyer sends long agent or
coding sessions to a small free service. The buyer cannot tell "this seller is down"
from "this prompt is too big for this tier," and cannot route or truncate ahead of time.

## Proposal

Add an optional field to `ServiceCapabilities`:

```ts
/** Largest prompt (input tokens) this seller will accept for the service.
 *  A seller policy, independent of and usually smaller than `contextWindow`. */
maxPromptTokens?: number;
```

Semantics:

- **Hint, not contract.** Buyers SHOULD treat it as advisory and MAY pre-validate or
  truncate before sending; the seller or upstream remains the authority.
- **Distinct from `contextWindow`.** `contextWindow` is a model capability;
  `maxPromptTokens` is a per-service seller policy that may be lower. A seller may set
  one, both, or neither.
- Absent means "unknown" (buyers fall back to their own defaults), exactly like the
  other optional capability fields.

## Wire encoding

The per-service capability **presence byte is full** (all 8 bits are assigned:
`contextWindow`, `maxOutputTokens`, `inputs`, `reasoning`, `toolUse`,
`structuredOutput`, `outputs`, `supportedParameters`). So a new field follows the
precedent set by `speech` at v15: a spare **value bit**, gated by the new version, with
a payload appended at the end of the entry.

- Add `CAP_VAL_MAX_PROMPT_TOKENS = 1 << 6` to the entry's value-bits byte, admitted only
  when the negotiated version is ≥ 20 (mirroring `CAP_VAL_SPEECH_OPTIONS` at v15 and
  `CAP_VAL_REASONING_EFFORTS` at v19).
- When set, append a `u32` (the token count) after the reasoning-efforts block, bounded
  by the existing `MAX_CAPABILITY_TOKEN_COUNT`.
- Metadata v20 also allocates bit 7 (`CAP_VAL_EXT_FLAGS = 1 << 7`) as an extensible
  flags byte following `maxPromptTokens`, starting with bit 0 (`CAP_EXT_QUANTIZATION`)
  for `capabilities.quantization`.
- Older versions never set bit 6 or bit 7, so **their signed bytes are unchanged**:
  buyers re-encoding v10–v19 documents still get identical hashes.

## Version & rollout

Follows the documented "add a version" recipe (`node/src/discovery/metadata/`):

1. `PROMPT_LIMIT_METADATA_VERSION = 20` (alongside `QUANTIZATION_METADATA_VERSION = 20`);
   bump `METADATA_VERSION` to 20.
2. `versions/v20.ts` extends the v19 layout, adding `maxPromptTokens` and `quantization`
   to `capabilityOptions`; register it in `index.ts`.
3. `MIN_SUPPORTED_METADATA_VERSION` and `LEGACY_METADATA_VERSION` are unchanged. Buyers
   below v20 negotiate down and simply never see the fields, as with every prior additive
   version. The seller keeps the service in older documents and drops only the fields.

## Validation

`maxPromptTokens` joins the existing `contextWindow` / `maxOutputTokens` check in
`validateServiceCapabilityFields`: a positive integer ≤ `MAX_CAPABILITY_TOKEN_COUNT`.
Shared by announce-time validation and provider config parsing so the two cannot drift.

## Seller config

Accept `maxPromptTokens` in the per-service capability config block alongside
`contextWindow` (`capabilities` / `ANTSEED_SERVICE_CAPABILITIES_JSON`) and in the
`antseed seller setup` wizard, so a seller can declare it without hand-editing metadata.

## Non-goals

- Not mandatory client-side enforcement — buyers may ignore it.
- Not a rate limit, a billing change, or a max-output limit (`maxOutputTokens` already
  covers output).

## Implementation

The implementation accompanies this proposal:

- `packages/protocol/src/peer-metadata.ts` adds `ServiceCapabilities.maxPromptTokens`,
  `ServiceCapabilities.quantization`, `PROMPT_LIMIT_METADATA_VERSION`, and
  `QUANTIZATION_METADATA_VERSION` (all exported from `@antseed/node` too) plus shared
  validation, and sets `METADATA_VERSION` to 20.
- `packages/node/src/discovery/metadata/versions/v20.ts` extends the v19 vocabulary, and
  `packages/node/src/discovery/metadata/fields/service-capabilities.ts` encodes and decodes
  `maxPromptTokens` and the extensible capability flags byte (`quantization`).
- `packages/provider-core/src/config-utils.ts` and the seller wizard
  (`apps/cli/src/cli/commands/seller/capability-prompts.ts`) accept `maxPromptTokens`
  and `quantization`.
- `packages/node/tests/metadata-golden.test.ts` adds a v20 golden hash and checks that older
  documents omit the fields (the v10–v19 golden hashes are unchanged), and
  `packages/node/tests/metadata-prompt-limit.test.ts` covers the round trips, the
  older-version projection, the version check, the extension-bit checks, and the value bounds.
