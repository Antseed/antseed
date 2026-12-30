# Routing services

A routing service ranks which inference destination should serve a request. The
router only ranks; the buyer still sends the inference to the chosen seller and
pays that seller normally.

Routing is a service category, not one API. Each routing API is its own service
API protocol, served by its own provider plugin, the same way `venice-video` and
`fal-video` are separate video protocols. No routing protocol and no router is a
default: buyers pick a router like any other service.

| Protocol | API | Provider plugins |
| --- | --- | --- |
| `irp-suggest` | [Inference Routing Protocol](https://github.com/inference-routing/spec/blob/main/SPEC.md) suggest-only mode | `irp-router` (any IRP router), `free-model-router` |

Every routing protocol shares:

- **Billing.** One `completed_requests` unit per well-formed ranking that names at
  least one candidate the buyer sent (see
  [unit-billing-services.md](unit-billing-services.md)). Errors and malformed
  rankings are not billed.
- **Candidates.** The buyer sends only the destinations its own trust, price,
  allow/block and pin filters allow, and maps the answer back through the
  candidates it sent, so a router can never name a seller the buyer filtered out.
- **Catalog.** A free request lists the models the router can rank; the buyer
  caches it for 60 seconds.
- **Options.** Router settings travel in the protocol's own terms. Buyers keep them
  opaque (`router.options` in `POST /_antseed/route`, `routing` in a request
  body) and check them against the option specs of the router's protocol before
  a ranking is bought. `GET /v1/models?type=router` lists each router's
  `protocol` and `options`.

### Adding a routing protocol

1. Add the protocol in `@antseed/protocol/service-api` without moving any existing id.
   Billing metadata writes each protocol's position in `WELL_KNOWN_SERVICE_API_PROTOCOLS`,
   and that list spreads `ROUTING_PROTOCOLS` before `AUDIO_SPEECH_PROTOCOLS`, so appending
   to `ROUTING_PROTOCOLS` alone shifts the speech id. The new id must land at the very end
   of the combined list. Also update the copy in `packages/api-adapter/src/types.ts`.
2. Add its wire binding (`RoutingWireProtocol`: which requests are the free catalog
   and the billed ranking, how to read candidate IDs and judge a ranking billable,
   and its error format) to `ROUTING_WIRES` in `@antseed/protocol/routing`.
3. Add a buyer adapter (`RoutingClientAdapter`: catalog, rank, option specs) to
   `@antseed/router-core`'s routing adapters.
4. Ship a provider plugin that advertises the protocol.

The rest of this page specifies `irp-suggest`.

## `irp-suggest`: IRP suggest-only mode

The wire format is IRP **suggest-only mode**: plain IRP paths and bodies, with no
Antseed headers. The one Antseed addition is the optional `max_pricing` member on
model-list entries (see [Models](#models)); IRP clients ignore unknown members, so
the wire format stays compatible. Seller identity stays on the buyer.

A routing seller advertises a service with API protocol `irp-suggest` and a
completed-request unit billing model. IRP paths name no service, so a seller
offers **at most one** `irp-suggest` service and the request path alone says
what is being bought: the node refuses to start with two, and buyers send no
request to a peer whose signed listing has two, or none in a service list. The
service and its price are fixed when the seller starts. If either changes, a second
one is added, or the listing has to leave its provider out while it runs, the seller
leaves routing out of its listing and refuses these requests, since a buyer could
still price them by the earlier listing. They resume once the original service and
price are back, or after a restart with the new ones. Run a second seller node to offer another IRP router.

## Endpoints

| Endpoint | Cost | Purpose |
| --- | --- | --- |
| `GET /v1/routing/models` | Free; the router limits its own list | IRP §4: models the router can score |
| `POST /v1/routing/rank` | One completed request | IRP §5: candidates ranked best first, for one user turn |

The seller node answers `GET /v1/routing/models` with a 404 problem when it offers
no routing service.

## Models

```json
{
  "object": "list",
  "data": [
    { "id": "gpt-5.5", "object": "model" },
    { "id": "claude-sonnet-4-6", "object": "model" }
  ]
}
```

Buyers only send candidates whose model is listed, cache the list for 60
seconds and ignore members they do not recognise. Sellers and routers often spell
the same model differently (`claude-opus-5` and `anthropic/claude-opus-5`), so a
seller's service ID matches a listed model exactly or, failing that, by its
canonical model key, the same matching the savings baselines use. If several listed
models share a key, the first one listed wins. Antseed routers run in
suggest-only mode, so entries carry no `candidates`.

A router that scores whatever it is sent lists the wildcard `*`:

```json
{ "object": "list", "data": [{ "id": "*", "object": "model" }] }
```

Buyers then send every allowed candidate, each named by its seller's service ID.
`*` can sit next to named models; a service ID that matches a named model
(exactly or by canonical key) is still sent under that name. A wildcard router
must still answer `422` (`urn:irp:problem:no-scorable-candidate`) when it cannot rank anything it
was sent. The model list then comes from the buyer's own catalog, so the router
does not need any network-wide view of which models exist.

Any entry, `*` included, can carry `max_pricing` (USD per 1M tokens, same fields as a
candidate's `pricing`). Buyers do not send a candidate through that entry when any
price is above the limit; an omitted field means no limit. A router that only ranks
free models lists:

```json
{ "object": "list", "data": [
  { "id": "*", "object": "model", "max_pricing": { "input": 0, "cache_read": 0, "output": 0 } }
] }
```

## Rank

Request:

```json
{
  "request": {
    "messages": [
      { "role": "system", "content": "You are a coding agent." },
      { "role": "user", "content": "Refactor this function" }
    ],
    "tools": [{ "type": "function", "function": { "name": "read_file", "parameters": { "type": "object" } } }],
    "max_tokens": 4096
  },
  "routing": {
    "cost_quality_tradeoff": 3,
    "candidates": [
      {
        "id": "openai:gpt-5.5@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "model": "gpt-5.5",
        "pricing": { "input": 1.25, "cache_read": 0.125, "output": 10 },
        "expected_usage": { "cache_read_tokens": 900 }
      },
      {
        "id": "openai:gpt-5.5@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "model": "gpt-5.5",
        "pricing": { "input": 1.1, "cache_read": 1.1, "output": 9 }
      }
    ]
  }
}
```

- `request` is the inference request as an
  [OpenAI Chat Completions](https://platform.openai.com/docs/api-reference/chat/create)
  body (system prompt, history, tool calls and results, tools, images). Anthropic
  Messages and OpenAI Responses requests are converted with the `@antseed/api-adapter`
  request adapters; the buyer still sends the original request to the chosen seller.
  `model`, `stream` and `stream_options` are omitted. Content with no Chat Completions
  equivalent (Anthropic thinking and document blocks, cache markers) is dropped. A
  reasoning effort the request names is carried as `reasoning_effort`, whichever
  protocol the request came in.
- `cost_quality_tradeoff` is the `irp-suggest` router option: an integer from `0`
  (best quality regardless of price) to `10` (cheapest acceptable candidate). It is
  omitted when the buyer has not chosen one, and the router uses IRP's default, `5`.
- `candidates` are the exact destinations the buyer allows, after its own trust, price
  and pin filters. The same model from two sellers is two candidates.
  - `id` is `provider:model@peer`. If that is longer than 128 characters, it is
    `sha256:` followed by the hex SHA-256 of the same string. Routers may use the ID to
    tell sellers apart and to learn per seller.
  - `model` is the router's own name for the model, taken from its model list. The
    buyer still sends the seller's service ID with the inference request.
  - `pricing` is the seller's price in USD per 1M tokens. Sellers that publish no
    cached-input price bill cache reads at the input price, so `cache_read` equals `input`.
  - `expected_usage.cache_read_tokens` is the buyer's estimate of prompt tokens this
    destination can serve from its cache, observed on earlier turns of the conversation.
    It is omitted when nothing was observed.

Response:

```json
{
  "id": "rank_01J9",
  "object": "routing.ranking",
  "created": 1790000000,
  "router": { "id": "alpha", "version": "2026-10-01" },
  "ranked": [
    { "candidate_id": "openai:gpt-5.5@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "expected_cost_usd": 0.0041, "reasoning_effort": "low" },
    { "candidate_id": "openai:gpt-5.5@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
  ]
}
```

The buyer maps each `candidate_id` back through the candidates it sent and never
parses it, so a router cannot name a destination the buyer filtered out. Unknown and
duplicate IDs are dropped. If none remain, the response is rejected and not paid.
Optional predictions (`expected_quality`, `expected_cost_usd`, `expected_usage`,
`reasoning_effort`) are kept when well-formed. `reasoning_effort` is carried with the
recommendation but not yet applied to the inference request.

## Errors

Routers answer errors with IRP problem details (`application/problem+json`, RFC 9457).
The seller node uses the same format for the free models endpoint.

| Status | `type` | Buyer action |
| --- | --- | --- |
| 400 | `urn:irp:problem:invalid-request` | Fail the turn |
| 402 | `urn:irp:problem:payment-required` | Existing payment negotiation |
| 422 | `urn:irp:problem:no-scorable-candidate` | Refresh the model list and retry once, then fail the turn |
| 503 | `urn:irp:problem:unavailable` | Fail the turn; `Retry-After` may be set |

Non-success responses are not charged, so the 422 retry is free.

## Buyer flow

1. List the selected routing service's models (cached for 60 seconds).
2. Build candidates from eligible sellers whose model is listed (or matched by `*`)
   within the entry's `max_pricing`, named the way the router lists it.
3. Call rank with the buyer's router options (`cost_quality_tradeoff`), if set.
4. Validate the response (a well-formed ranking is billed as one completed request) and
   send the inference to the first ranked candidate. Later candidates are fallbacks for
   retryable inference errors. Tool-loop continuations of the same user turn reuse the
   ranking instead of paying again (IRP §7).

The router receives the whole conversation, so buyers should only select routers
they would trust with that content.

The buyer-side implementation is the protocol-neutral `ModelRoutingClient` in
`@antseed/router-core`, which picks the `irp-suggest` adapter from the router's
advertised service API protocol. IRP types and validators are in
`@antseed/protocol/irp`; the protocol-neutral pieces are in `@antseed/protocol/routing`.
