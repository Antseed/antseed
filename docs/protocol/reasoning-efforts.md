# Reasoning-effort announcements

Sellers may announce `serviceCapabilities[service].reasoningEfforts`: the reasoning
efforts the service accepts, as a list of the seller's own labels. There is no
protocol-wide enum. A list holds at most 32 unique labels. A label is 1 to 64 visible
ASCII characters, `!` to `~`: no spaces, no control characters and no other scripts
(`REASONING_EFFORT_PATTERN` in `packages/protocol/src/reasoning.ts`).

```json
{
  "model-a": {
    "reasoning": true,
    "reasoningEfforts": ["low", "medium", "high", "max"]
  }
}
```

With the CLI, put the list in a service's capabilities in the seller config:
`seller.providers.<provider>.services.<service>.capabilities.reasoningEfforts`. The CLI
passes every service's capabilities to the provider plugin as one map, keyed by service,
in the `ANTSEED_SERVICE_CAPABILITIES_JSON` environment variable; a plugin run without
the CLI reads the map shown above from that variable. Some plugins fill the list from the
upstream by themselves (see [Filled from the upstream](#filled-from-the-upstream)).

## What the list means

A label is a value the service accepts as a request's reasoning effort: `reasoning_effort`
on Chat Completions, `reasoning.effort` on Responses, `output_config.effort` on Anthropic
Messages. List only the levels your upstream documents as its own distinct levels and that
you pass on unchanged in its documented reasoning-effort field. Do not list words the
upstream maps to another level. On Chat Completions and Responses, list `none` if your
upstream turns reasoning off with it. On Messages, thinking is switched on and off with
`thinking.type`, not with an effort, so only `output_config.effort` values belong in the
list there (for example `low`, `medium`, `high`, `xhigh`, `max`), and `none` is not one.
A service that takes no such value lists none.

A service has one list for every API format it offers. When it offers more than one
natively, list only the labels that work in each of them: an upstream whose
OpenAI-compatible endpoint ignores `reasoning_effort` while its Messages endpoint takes
`output_config.effort` lists nothing for a service that offers both. A format the
seller does not speak itself reaches the upstream through Antseed's translation, which
copies the effort word into the upstream's own field unchanged, with three exceptions:
toward Messages, `none` becomes `thinking: {"type": "disabled"}` and `minimal` becomes
`low`; from Messages, an effort sent beside `thinking: {"type": "disabled"}` is dropped.

- **Absent:** unknown. The seller has not said which efforts the service takes.
- **Empty:** the service takes none.
- **Present:** the service takes exactly these labels, as written (comparison is
  exact and case-sensitive).

When `reasoning` is `false`, the list must be empty or absent. Duplicates and
malformed labels are refused when the provider's configuration is read and when the
metadata is validated. No label has a special meaning such as "reasoning off".

## Filled from the upstream

At seller start, these plugins read the upstream's own free, read-only model metadata,
with the base URL, key and headers the relay already sends (after its header filters),
and fill the list. They recognise the upstream by the shape of its answer:

| Plugin | Call | Formats | Levels |
| --- | --- | --- | --- |
| `provider-openai` | `GET {base}/v1/models` (next to a rewritten chat path, for example `/v3/models`, or its own rewrite) | Chat Completions, Responses (Chat Completions only on Venice, whose levels are for `reasoning_effort`) | `capabilities.reasoning_effort`, `effort.supported_levels`, or Venice's `model_spec.capabilities.reasoningEffortOptions` |
| `provider-local-llm` (llama.cpp server) | `GET {base}/props?model=<model>&autoload=false` | Chat Completions | `chat_template_caps.reasoning_effort_levels` minus `reasoning_effort_rejected` |
| `provider-local-llm` (Ollama) | `POST {base}/api/show` | Chat Completions | the named levels in `thinking.values` |
| `provider-anthropic` | `GET https://api.anthropic.com/v1/models`, up to 5 pages, then `GET /v1/models/{model}` for a model the listing does not name (an alias) | Messages | the levels under `capabilities.effort` whose `supported` is true, when `effort.supported` is true |
| `provider-claude-code`, `provider-claude-oauth` (testing only) | as `provider-anthropic`, with the relay's OAuth token and headers | Messages | as `provider-anthropic` |
| `provider-openai-responses` (testing only) | `GET {base}/codex/models?client_version=<version>` with the relay's token and account header | Responses | the `effort` of each `supported_reasoning_levels` item |

A service is filled only when every format it offers is one its source describes, since
one list covers them all: an `openai` service that also offers Messages is not filled from
`/v1/models`. The listing describes the main upstream's model only, so an `openai` service
that a fallback upstream may serve is not filled, and no service is when
`OPENAI_BODY_INJECT_JSON` sets `model`. Nor is a service that offers a format whose effort
field the injection sets (`reasoning_effort`, `reasoning.effort`), Chat Completions when the
injection turns Venice's thinking off (`venice_parameters.disable_thinking: true`), any
service when it turns thinking off with another upstream's switch (`thinking: {"type":
"disabled"}`, `enable_thinking: false`, or `chat_template_kwargs` `enable_thinking` or
`thinking` set to false), or Responses on a path other than the one next to the listing
(`/v3/models` with `/v3/responses`). A chat path rewrite that does not end in `/chat/completions` has no
listing next to it, so nothing is read unless `/v1/models` is rewritten too. A
`/v1/models` path rewrite must be a path on the base URL; otherwise nothing is requested.
A list the seller configured always wins, and nothing is filled for a service with
`reasoning: false`. `reasoning: true` is set only when the upstream lists a level other
than `none` (on Ollama, when it says the model thinks; on Venice, when
`supportsReasoning` is true; on Anthropic, when `capabilities.thinking.supported` is
true). A list with any label that breaks the label rule fills nothing. A filled list is
exactly what the upstream publishes, so it may lack `none` even where the upstream can
turn reasoning off with it.

A failed or oversized (over 4 MiB) answer, or one slower than 10 seconds, leaves the
capabilities of the services it would have filled unchanged, logs one line naming the host
and endpoint (never the configured path, which can hold a key), and the seller starts
normally; services that got a usable answer, for example from an Anthropic listing page
read before a failed one, are still filled. `provider-openai` makes one call per provider;
`provider-anthropic` (and `provider-claude-code` and `provider-claude-oauth`) one per
listing page (at most 5 pages of 1000 models), stopping once every model is found, then
one lookup per model the listing does not name, four at a time (none after a failed
listing), and ends the whole read after 30 seconds; `provider-openai-responses` makes
one call per provider; `provider-local-llm` tries `/props` and then `/api/show` for each
model, four models at a time, and ends the whole read after 30 seconds. When providers
with the same name offer a service and their upstreams fill it differently,
`antseed seller start` puts back only the disagreeing fields to their configured values
(keeping any filled fields all upstreams agreed on) and prints a warning, since buyers
see one entry per provider name. Lists that differ only in order count as the same.

### When the plugins read it

A plugin reads the upstream in `Provider.fillCapabilities()`, not in `init()`, so only a
host that can reconcile same-name providers reads it: `antseed seller start` calls it once
per provider, after a successful `init()` and before it announces anything, and a fill
that throws only prints a warning and keeps the configured capabilities. It runs the
providers' reads at the same time, so the built-in plugins' reads take at most 30 seconds
together; a token refresh by a testing-only OAuth plugin, or a third-party fill, comes on
top. A seller built on the SDK calls `await provider.fillCapabilities?.()` after `init()`
the same way, and, when providers
share a name, makes sure they still announce a shared service the same way (the node
refuses to start otherwise). It also copies `serviceCapabilities` before the fill, which
changes them in place, and passes the copy (`before`) on, so the node can tell filled
fields from configured ones (see below):
`node.registerProvider(provider, { configuredCapabilities: before ?? {} })`. A host that
never calls the fill announces the configured capabilities.

Not read: OpenRouter's catalogue (it lists levels per model in `reasoning.supported_efforts`,
but not per host, and the host that serves a request may accept others), and vLLM or
SGLang (they publish no levels; `provider-local-llm` finds neither of its endpoints there,
404 or 405 on both, and logs nothing).

### When the announcement gets too large

Each metadata version may have at most 131,072 signed bytes, and 262,144 bytes as the JSON a
buyer downloads. The node leaves the filled fields out of a version that is over either limit;
versions that fit keep them. What the seller configured, prices included, is never dropped to
make a version fit. When one provider of a name configured a field, all providers of that name
keep it. A version that is still too large is not served, and buyers get the newest older one
that is. When no version can be signed, buyers keep getting the last valid documents, which they
accept until those are 30 minutes old. The seller log names the affected versions, and what to do,
when one is first cut or first not served since the seller started.

## Wire format

Metadata v19 (`REASONING_EFFORTS_METADATA_VERSION`) carries the list. In the
per-service capability entry, value bit 5 says a list follows the speech options:
a one-byte count, then each label as `[len:1][utf8]`. The signed bytes hold the labels
in code-unit sorted order, so re-encoding decoded metadata gives the same signed bytes;
the JSON a seller serves on `/metadata` keeps the order the seller configured. An empty
list sets the bit with a zero count, which keeps "none" distinct from "unknown". The
list is covered by the seller's metadata signature.

Sellers sign every version they serve. A document older than v19 keeps the service
and its other capabilities and leaves the list out, so buyers on older releases see
the same seller as before. Encoding a list into a v12 to v18 document fails instead
of silently dropping it, and validation refuses the list in any document older than
v19. Documents before v12 carry no capabilities at all.
