# Data services (`http-402`)

A data service is an HTTP API that already charges per request with HTTP 402 Payment Required,
under x402 v2 (scheme `exact`) or MPP (intent `charge`), offered on the network by a seller. The
buyer calls the API's own method, path and body through the buyer proxy and pays the seller a
fixed price for each completed request, through the same payment channel as any other service.
The seller pays the API.

The protocol id names that existing standard. The network defines no API format, reads no
payment challenge and stores no description: x402 or MPP is only between the seller and the API.

## Requests

The service is named in the path. Everything after it is the API's own path, query string and
body, passed on as sent, so `/v1/data/<service>` works as the API's base URL.

| Request | What it does | Cost |
|---|---|---|
| `<METHOD> /v1/data/<service>/<path>` | Calls the API at `<path>`. The path, the query string and the body are passed on as sent; the proxy and the seller add their own `x-antseed-*` headers | One completed request for a 2xx answer with a body |

No path under the service is reserved: `GET /v1/data/<service>` is the API's own `GET /`, and
`GET /v1/data/<service>/openapi.json` is its own `GET /openapi.json`. Both are calls like any
other.

The path is the API's own, so the seller passes it on with its percent escapes
(`/v1/data/flights/airports/New%20York`, an encoded service name) and a trailing slash
(`/v1/data/flights/search/`). It refuses, with `400 invalid_request_path` and before any payment
step, a path that could reach another operation than the one billed: a dot segment (`.` or `..`),
one that is encoded (`%2e%2e`), an encoded slash or backslash (`%2F`, `%5C`), any of these encoded
twice (`%252F`), an encoded control character, a malformed escape, a `;` (`%3B` too), or an empty segment
anywhere but at the end. The query string is not checked. Paths of every other service keep the
strict rule: no percent escapes, empty segments or dot segments at all.

A buyer chooses a seller with the `x-antseed-pin-peer` header, with `<peerId>@<service>` as the
service in the path (`/v1/data/<peerId>@<service>/<path>`), or with a session pin. The proxy sends
the bare service to the seller.

A data call is one request and one buffered response. A `stream` field in the body or an
`Accept: text/event-stream` header is the API's own and does not switch the proxy to streaming.

A call other than a `GET`, `HEAD` or `OPTIONS` goes to one seller. If its answer fails or does not
arrive, the proxy does not send it to another seller, since the call may already have run and a
write must not run twice, and it is not sent again to the same seller either. It moves on only
after a refusal that comes before the call runs: a seller that does not serve the service, or a
payment the buyer could not make. The failure still counts against the seller. Reads fail over
like any other request, so a second seller may pay the API for a read again; the buyer pays only
the seller that delivers.

The API's answers, errors included, come back as sent: the seller and the proxy do not rewrite its
`401`, `403`, `413` or `429`, and do not judge a `2xx` by the shape of its body. A `402` from the
API (a seller that could not pay it may pass it on) is the API's own error: it reaches the buyer as
sent and costs nothing. It does not count against the seller's health: it may mean the seller could
not pay, or that the buyer called an operation the API prices above the listed price, which any
buyer can do for free. A provider plugin that cannot pay the API says so through its account check
(`checkUpstreamAccount`).
Only the seller's `payment_required` answer starts a payment step. The seller node marks every
answer the API gave with `x-antseed-data-response: provider`, so the buyer never reads one as a
payment step or a service refusal. The seller's own refusals of a data call (a path it does not
serve, a free allowance used up) carry no mark and are adapted like any other seller error.

The seller never rewrites an answer's body: a `usage` or `cost` field in it is the API's own data,
so it is not replaced with the seller's price as an inference answer's is. Its headers pass the
filter every answer passes (`content-type`, `content-disposition`, `content-language`,
`cache-control` and `retry-after`) plus `content-encoding`, `content-range` and `location` (below),
and the buyer passes the same ones on, but for `cache-control`: the proxy answers every data call,
a refusal too, with `Cache-Control: no-store`, since each call is paid for and answered by the
seller routing chose, and the API's `Vary` does not cross the network. An `x-antseed-*` header the
API sent is dropped, by Antseed's HTTP relay and again by the seller: those are the network's own.

A provider hands its answer over as its `Content-Encoding` says it is: a provider whose HTTP client
decoded the body drops the header. Antseed's HTTP relay calls a data API with a client that decodes
nothing and asks for no content coding, so the body, a range included, reaches the seller as the API
sent it, with its `Content-Encoding`; that client also sends the buyer's body with any method, a
`GET`'s too, and never follows a redirect. A body labelled gzip, deflate or
br is decoded and goes on without the header; one that does not decode, or decodes from only part
of its bytes, is corrupt, and answered with `502 data_response_undecodable`. A body in an encoding
the seller cannot undo (`zstd`, for example), a range of an encoded body (`206` with
`Content-Range`), which does not decode alone, an answer the API marked `Cache-Control:
no-transform`, and an answer with no body (a `HEAD`'s describes the `GET`'s) are passed on as sent
with their headers. An answer
whose body and kept headers are larger than one answer carries (16 MiB less 64 KiB, as sent or
decoded; on a WebRTC data channel, whose messages are smaller, the channel's largest message less
64 KiB) is answered with `502 data_response_too_large`. Both refusals cost nothing, carry no
`x-antseed-data-response` mark, and do not count against the seller's health, on either side.

A provider hands over a `Location` as a path relative to the API's base URL, starting with `/`:
Antseed's HTTP relay resolves the API's value against the URL it called, keeps it only when it is
on the base URL's origin and under its base path, and strips that path (with base
`https://api.example.com/v2`, both `/v2/orders/1` and `https://api.example.com/v2/orders/1` are
`/orders/1`; `/v1/x`, another origin and `/v2` itself, which no relative path reads back as, are
dropped). The seller relays the value only when it
passes the same checks as a data call's path (no `..`, no encoded slash or semicolon, no scheme or
authority) and drops any other, never passing it on as received. A Location is returned only
when it leads back to the same seller and provider; otherwise it is omitted. The buyer proxy gives
it as `/v1/data/<peerId>@<service><path>`, pinned to the seller that answered, and omits it when
the call named a provider or that seller announces more than one provider for the service, since
nothing in the URL could bring the next call back to the same upstream (`x-antseed-provider` still
says which provider answered). Following it is a new call to the data service, billed on its own.

The provider receives the call at `/v1/data/<service>/<path>`, with the service it is billed as
written in one form whatever escapes or case the buyer used, and the API's path as sent.

## Billing

Data services bill `completed_requests`, the unit model routing uses (see
[unit-billing-services.md](unit-billing-services.md)). One price per service.

```ts
serviceApiProtocols: { flights: ['http-402'] },
serviceUnitBillingModels: {
  flights: {
    'http-402': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.005 }] },
  },
},
```

- A call that returns a 2xx status with a body is one completed request. That includes an
  empty result set such as `{"rows":[]}`.
- A refusal, an error (the API's own `402` among them) and a 2xx with no body are free, and so are
  a `HEAD`'s answer, a `204` and a `205`, whatever bytes the seller sent with them, since HTTP
  delivers none. A seller that wants an empty result to be free answers it with `204` or with no
  body.
- An answer is charged only once the seller's connection has sent it on. One it could not send,
  because the buyer's connection closed or never drained, is free, and its provider is told it was
  not delivered.
- The seller charges the price its metadata carries, as buyers read it. Metadata writes a price
  as a 32-bit float, so a price with more digits than that holds is charged as rounded there.
- A data call is admitted only when its exact price fits the channel's locked reserve, less what
  the data calls still running on that channel hold, with no overdraft. One the reserve could
  cover once a running call ends is answered `503 seller_busy`, to retry; one it cannot cover is
  refused as for any call whose channel is spent.
- A free data call (a free service, or a call from a free allowance) is signed as one request and
  no tokens: the buyer refuses to sign a free-usage claim of any token for it. The buyer prices a
  data call only by its per-call price, never by tokens: one whose price it no longer holds is not
  priced, so no charge for it is signed. A data call still waiting for its answer keeps its price
  however many other calls pass it.
- Buyer and seller run the same function on the same request and response bytes
  (`@antseed/buyer-core/unit-billing`), so they always agree on the charge.
- A billing model with no components is a free service.
- A service on `http-402` must list its billing model, with at most one component and no `match`,
  so the price it lists is the price every call pays. A data call to a service without one is
  refused before any payment step (`503 billing_configuration_error`), never served free or billed
  by tokens.

Payment uses the existing flow (channel opening, top-ups, `402` retries, NeedAuth, settlement); data
adds no payment message. The price is in the service's listing, so the buyer knows it before the
call.

## Serving a data service

This repository ships no provider for the protocol. A provider plugin written to this page serves
it (start from [templates/provider-plugin/](templates/provider-plugin/)). For each data service,
backed by one API, it:

- reads the API's per-request price from the API's own 402 challenge: an x402 v2 `accepts[]`
  entry with scheme `exact` (`amount`, in the asset's base units), or an MPP challenge with intent
  `charge` (`request.amount`);
- lists the service with `serviceApiProtocols: { <service>: ['http-402'] }` and that price, plus
  its own margin, as a `completed_requests` price under `serviceUnitBillingModels`. A data service
  announces `http-402` and no other protocol: a seller that also sells chat does it under another
  service name;
- names it so a buyer can call it: printable ASCII, with no `/`, `\`, `;`, control character or
  surrounding space, not `.` or `..`, and not starting like a seller pin (a 40-hex peer id, then
  `@`). The name, escaped, is a segment of the call's path, so the path rules above apply to it too. A buyer matches the name exactly, letter case included. One provider name offers it from
  one upstream: each upstream keeps its own state, so two of them under one name are refused;
- answers every request under `/v1/data/<service>/` by calling the API at the rest of the path,
  paying the API's 402 with its own wallet or a payment service it uses, and returns the API's
  answer as is, whole. The node takes the answer only once `handleRequest` returns it, so the
  provider bounds its own read: an answer larger than `MAX_DATA_RESPONSE_BYTES` (`@antseed/node`)
  is refused as too large, and nothing past one byte beyond that limit need be read. Antseed's HTTP relay (`HttpRelay` in `@antseed/provider-core`) does this for a data
  call: it calls `<baseUrl><path>` with the query and body as sent (no `pathRewrite`, alias,
  `model` or `service` handling), reads the answer whole up to the frame limit even when it is an
  event stream, returns a redirect as the answer instead of following it, sends every data call to
  the first upstream that serves it and never to a fallback upstream (another account, without the
  records earlier calls made), and sends a call other than a `GET`, `HEAD` or `OPTIONS` once, with
  no retry, since it may already have run. It refuses a data call with `CONNECT`, `TRACE` or
  `TRACK` with `405` before any credential is added, as `fetch` does: a `TRACE` answer echoes the
  request, its credentials included. An answer that switches protocols (`101`), or a connection
  that closes before any answer, ends the call as an upstream error;
- may refuse a request it would not serve with `Provider.checkRequest`. A refused request opens no
  channel and costs nothing.

Only an API with a fixed price per request fits: x402 `exact` or MPP `charge`. An API whose price
is known only after the call (x402 `upto`, an MPP `session`) has no price to list.

`dataServiceRoute` in `@antseed/api-adapter` (also exported from `@antseed/node`) reads the
service and the API path of a request.

## Discovery

Peer metadata v21 adds the `http-402` protocol. Sellers still serve v12 to v20 to older buyers
with data services left out, so those buyers keep seeing the seller's other services.

Data services are listed with type `data` (`GET /v1/models?type=data`), priced per request, and
only there: the untyped `GET /v1/models` and `GET /v1/models/<name>` leave them out, since a client
that knows only models would take one for a model.

A service that announces `http-402` announces nothing else, and lists one per-request price; an
`http-402` price listed for a service that does not announce `http-402`, and either one in a
document older than v21, are refused too. A seller node refuses to start a provider whose data
service breaks this, with an error naming the
service and the protocols it announced; a buyer refuses the same metadata from a peer.

Health probes are off for data services: a call costs the seller money.

## Limits

- The buyer's price caps in `router-local` are per million tokens, so they do not apply to a data
  service: a data route is never refused for its price, and its per-request price is the one
  shown before the call. `router-local` sends a data call only to a provider serving the service
  on `http-402` (in automatic routing, not to one whose health check reports it failing, named or
  not), ranks data sellers by their price per call, and never prices another call at a provider
  that offers its name only as a data service. It reads a provider's protocols for a service only
  from an entry the seller's metadata holds itself, so a service named like an object's own
  property (`constructor`) routes like any other.
- The proxy never checks a data call's body against a service's announced `supportedParameters`,
  and never logs its keys; a required parameter (`x-antseed-required-parameters`) is checked
  against the capabilities of the service by its exact name, letter case included.
- Streaming answers are not supported: every data call is buffered.

## Not covered yet

- A description of a service (what its API offers and how to call it). Where one lives, if
  anywhere, is open; no path under `/v1/data/<service>/` is reserved for it.
- Data services through the gateway (`/v1/data/` with an API key), and gateway console and desktop
  screens for them. Until then the gateway's `/v1/models` never lists a data service, and
  `/v1/models/<name>` answers `404 model_not_found` for one.
- A price per operation, and the operation in the SpendingAuth metadata.
- An API priced per session or after the call (x402 `upto`, MPP `session`).
