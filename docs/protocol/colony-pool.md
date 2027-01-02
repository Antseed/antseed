# Colony pools

A colony pool is one Antseed seller that serves buyers from many worker
machines. Workers dial the pool; the pool stakes, holds the payment channels
and settles. Only a worker that passes [the proof gate](#proof-of-a-locked-machine)
joins a pool, and a buyer encrypts nothing to a worker until it has verified
that proof itself. Two kinds of machine can pass: a
[sealed DGX Spark](#sealed-dgx-spark-workers), and a [Mac](#macs) that Apple
attests and whose app reports itself hardened. The two proofs are not equally
strong. Three mechanisms keep the split honest without trusting the pool
operator:

1. **End-to-end encryption.** The buyer encrypts each request to the worker's
   key, and the worker encrypts its response to the buyer. The pool routes
   ciphertext and cannot read prompts in transit or forge which worker
   answered.
2. **Buyer-signed attribution.** The buyer appends each worker's cumulative
   amount to the metadata it already signs in every SpendingAuth.
3. **On-chain split.** `AntseedColonyPool` settles through the same
   `settle`/`close`/`topUp` calls as any seller façade, reads the attribution
   from the buyer-signed metadata, and credits each worker its share of the
   USDC payout and of the pool's ANTS emissions. Workers (or the payout
   wallets they link) claim directly.

The contract enforces the split for the authorizations the operator submits.
Only the operator can submit one (`settle`, `close`, `topUp` and
`attributeHeld` are operator-only), so workers claim directly only what the
contract has already credited them.

What still requires trust: the operator submits payments (if it settles an
older authorization, or never submits the latest, a worker cannot submit the
newer buyer-signed one itself; see
[AntseedColonyPool contract](#antseedcolonypool-contract)), the operator
decides routing (it can starve a worker, which then leaves), an operator
colluding with a buyer is wash trading, handled like any other seller, and
the worker's machine decrypts the prompt. What keeps that machine's owner out
of it depends on the proof: see [Macs](#macs) and
[Sealed DGX Spark workers](#sealed-dgx-spark-workers). The operator also
chooses which workers a buyer encrypts for, and may run workers itself: one it
runs passes only with the same proof. A buyer that must keep prompts from the
operator restricts which workers it encrypts for (see
[Assignment](#assignment)).

## Keys

Each worker has:

- a **secp256k1 identity** — its address, used to sign and to receive payouts;
- a **P-256 encryption key**: a Mac keeps it in the Secure Enclave, a sealed
  DGX Spark makes a new one each boot;
- on a Mac, a **P-256 attestation key** that signs its
  [attestations](#macs).

Public keys travel as uncompressed SEC1 points (`04 ‖ x ‖ y`, 65 bytes,
lowercase hex). The worker binds them to its identity with a **key
certificate**, an EIP-191 signature by its identity over:

```
antseed-worker-key/v2
pool:<pool seller address, lowercase hex>
key:<encryption public key>
expires:<unix seconds>
attestation-key:<attestation public key, or empty>
```

## Assignment

Pools advertise the peer capability `colony-pool-e2e.v2`, and
`colony-pool-e2e.v2.<provider>` for the provider that serves through workers,
named as buyers see it: its provider ID when the seller announces providers by
ID (`announceProviderIds`). Control routes such as the assignment accept the
provider's ID or its own name, as requests do.
A pool that relays a buyer's challenge to its workers (below) also advertises
`colony-pool-proof.v1`. A buyer asks nothing of a pool without it, since it
could not show that a worker's key is on a locked machine: the request fails
as the seller's fault, with a message telling its operator to upgrade the
pool, so a request the buyer did not pin to that seller goes to another.
Whether a request is encrypted to a worker follows the provider it names
first: a request naming a colony-pool provider is always encrypted, even when
the buyer's view of the pool's models is out of date. A request naming an
ordinary provider stays plaintext only when that provider offers the model,
since otherwise the seller would serve it through another provider, possibly
its pool. Without a named provider, the provider the buyer routes it to
decides, and a model no provider offers is encrypted. The assignment request
names the pool the request is for, and buyers cache one assignment per
seller, provider and service. One case only the seller can see remains: if a
seller stops offering a model on an ordinary provider while the buyer's
metadata still lists it there, the seller could route that plaintext request
to its pool (which refuses it with `428`, after the seller has seen it). Before its first request for a pool service, the buyer
asks the pool for its top-ranked workers:

```
POST /_antseed/provider/colony-pool/assign
x-antseed-provider: <pool provider>
{ "model": "<service>", "recipients": 3,
  "policy": { "workers": ["0x…"], "proofs": ["apple-mda", "sealed-spark"],
              "chips": ["<sha-256 of a TPM endorsement certificate>"] } }

200 { "workers": [
  { "worker": "0x…", "key": "04…", "expires": <unix>, "certificate": "0x<sig>", "pool": "0x…",
    "proof": { "type": "sealed-spark", "identity": { "ekCertificate": "…", "akPublic": "…" } } },
  …
] }
```

`x-antseed-provider` names the pool: a seller with several pools serving the
same service otherwise hands the call to the first one that offers it.
`recipients` is the number of workers (certificates) asked for, 1 to 3. The
Node buyer always asks for 3 and holds them; its own option
`colonyPoolRecipients` (1 to 3, default 1) is separate: the most workers it
encrypts any one request for (see [Request envelope](#request-envelope)).
The pool returns up to `recipients` distinct workers, best-ranked first (see
[Routing and failover](#routing-and-failover)). For each one the buyer checks
that the certificate recovers to `worker`, that `pool` is the seller it is
paying, and that it has not expired. It then challenges the worker itself,
through the same route (its `model` names the service as before):

```
{ "model": "<service>", "prove": { "worker": "0x…", "challenge": { "nonce": "…", "credential": "…" } } }

200 { "evidence": { … } }
503 the worker is gone, not serving the model, or has too many challenges waiting
```

It encrypts to the worker's key only after the evidence passes
[the proof gate](#proof-of-a-locked-machine) against its own reference values.
The `proof` in the assignment only says which challenge to make, and that the
pool admitted the worker counts for nothing. A verified proof lasts 10 minutes.
The buyer challenges the worker again on a refresh in its last 4 minutes, and
keeps using the proof it holds, until it runs out, when that renewal fails. A buyer can also restrict which workers it encrypts for,
by worker address, which it sends as `policy` so the pool leaves the others out
before it cuts its ranked list to `recipients`. The pool's filter only
shortlists: the buyer still checks every worker it is sent. A worker that fails
any check is left out of the set, and the buyer refuses the assignment only
when no worker is left. It keeps the set
per (seller, payee, provider, service) while its certificates and proofs are
usable (a seller that announces another pool contract gets a new set, never
the workers certified for the one before, even when a refresh fails), and asks again every 2 minutes, so workers that joined since get work
from buyers that already had one. Concurrent requests that need the same
set share one assign call; a request that is cancelled stops waiting for it,
and the call itself stops only once no request waits for it. A refresh that fails, or that names only
workers its channel can't credit, keeps the set it has. When the pool answers
`421` with `{"error":{"code":"worker_unavailable"}}` it replaces the set, at
most 10 assign calls a minute per service (past that it keeps using a set
that is still valid), so a struggling pool can't use up the seller's rate
limit and lock it out; with 2 or 3
recipients it reassigns and retries once, and with 1 it returns the `421`,
so a request is never shown to a second Mac.
Paths under `/_antseed/provider/` are free control routes: the seller hands
them to the provider serving the body's `model` (`Provider.handleControlRequest`)
without payment or metering, rate limited per buyer. A pool refuses plaintext
buyer requests with `428` `{"error":{"code":"e2e_required"}}`; it seals the
seller's own health probes to a worker itself. A probe it has no free worker
for, because every worker for the model is serving buyers, is answered `503`
with `x-antseed-provider-busy: 1`, which the seller's health checker takes as
inconclusive rather than as the model failing.
A buyer's policy also says which workers it could verify, so one it would
refuse never takes a place in the shortlist ahead of one it can use. It always
sends `policy.proofs`, the proof types it can check by challenging a worker:
`["apple-mda"]` with no sealed Spark reference, and `"sealed-spark"` too with
one. With references it also sends `policy.chips`, the TPM chips they name (at
most 1024; a buyer with more sends none and relies on its own checks), and
the pool leaves out a Spark with any other chip. A request that names no
proof type comes from a buyer that cannot challenge a worker: it is assigned
Macs only, never a machine it would encrypt to unchecked.

A challenge has a `nonce` (64 hex digits) and, for a sealed Spark, a
`credential` (base64, at most 4096 characters). The pool relays those two
fields and refuses (`400`) a challenge with any other.

A buyer of a release before `colony-pool-proof.v1` cannot challenge a worker.
It is still served, by Macs only the pool has already proven: the pool honors
the policy fields such a buyer sends (`teamIds`, `appleVerifiedBoundMacs`),
and each Mac in an assignment carries the app's `attestation` and Apple's
`deviceAttestation` from the pool's latest proof round, which that buyer
verifies as before. A buyer that can challenge ignores both fields.

The seller allows each buyer 120 control calls a minute: an assignment is one
call and then one challenge for each worker in it.

## Request envelope

The buyer encrypts the body once, for the workers it selected for that
request (by default one, at most `colonyPoolRecipients`, out of the up to 3 it
holds; see below), and replaces the request body with:

```json
{
  "model": "<service>",
  "stream": true,
  "max_tokens": 1024,
  "antseed_e2e": {
    "v": 3,
    "recipients": [
      { "worker": "0x…", "epk": "<base64 uncompressed P-256 ephemeral public key>", "wk": "<base64 wrapped content key>" },
      { "worker": "0x…", "epk": "…", "wk": "…" }
    ],
    "ct": "<base64 AES-256-GCM ciphertext of the JSON body, its model name trimmed>",
    "buyer": "0x…",
    "channel": "0x…",
    "exp": <unix seconds>,
    "sig": "0x…",
    "pay": { "cumulativeAmount": "<decimal>", "metadata": "0x…", "signature": "0x…" }
  }
}
```

`model`, `stream` and the output limits `max_tokens` and
`max_completion_tokens` (each only when the original body sets it to a number)
stay in the clear for routing, streaming and the seller's budget estimate; the
limits stay in `ct` too. Everything else is in `ct`. `recipients` lists 1 to 3
distinct workers: only the ones selected for this request, never the rest of
the assignment, in the order the buyer chose. That order (the order of the
`recipients` array) is the one the AADs and `sig` below authenticate, not the
pool's assignment order.

**What the pool sees.** The pool (the seller and its operator) never reads the
prompt or the answer, but it sees each request's metadata:

- the clear fields above: `model`, `stream`, and `max_tokens` or
  `max_completion_tokens` when set;
- the recipients (worker addresses, ephemeral keys and wrapped keys), and from
  the sealed answer, which of them answered;
- for a signed request, `buyer`, `channel`, `exp` and `sig`, so it can link
  requests to a buyer and its payment channel, and `pay`, the buyer's latest
  SpendingAuth on that channel (its cumulative amount, and the metadata with
  each worker's attributed amount). As the seller it also receives every
  payment message the buyer sends, as any seller does, and knows the buyer's
  peer ID from the connection;
- the request ID, method, path and headers the buyer sends;
- the sizes of the sealed request and answer, the answer's HTTP status and
  `content-type`, when each part of the answer arrives, and the `usage` token
  counts the worker reports in the clear for metering (see
  [Response envelope](#response-envelope)).

Key schedule, per request (a fresh content key and a fresh ephemeral key per
recipient every time). `list` is the recipients' addresses, lowercase, joined
by commas, in envelope order. `route` is the request's method and path as the
buyer sends it, joined by one space: `POST /v1/chat/completions`, the only
route workers serve. `model` is the body's `model` with leading and trailing
whitespace removed, as the seller routes it; the outer `model` is exactly
this string. `body` is the UTF-8 bytes of the request's JSON body: the bytes
the buyer would have sent unencrypted, unchanged when their `model` needs no
trimming, else the body re-serialized with `model` set to the trimmed name,
so the inner and outer names are the same string. All strings in the AADs
and labels are UTF-8:

```
contentKey = 32 random bytes
ct         = AES-256-GCM(contentKey, nonce = 12 zero bytes, aad = "antseed-worker-e2e/v3|req|" ‖ route ‖ "|" ‖ list ‖ "|" ‖ model, plaintext = body)

for each recipient i (worker key Wᵢ, fresh ephemeral key eᵢ):
  sharedᵢ  = ECDH-P256(eᵢ, Wᵢ)   (the x-coordinate, 32 bytes)
  okmᵢ     = HKDF-SHA256(ikm = sharedᵢ, salt = epkᵢ ‖ Wᵢ, info = "antseed-worker-e2e/v3", length = 64)
  wrapKeyᵢ = okmᵢ[0:32]
  respKeyᵢ = okmᵢ[32:64]
  wkᵢ      = AES-256-GCM(wrapKeyᵢ, nonce = 12 zero bytes, aad = "antseed-worker-e2e/v3|wrap|" ‖ list ‖ "|" ‖ model, plaintext = contentKey)
```

Encodings: `AES-256-GCM(…)` above is the ciphertext followed by its 16-byte
tag (`ct = ciphertext ‖ tag`, `wkᵢ = wrapped key ‖ tag`, so `wkᵢ` is 48
bytes), and `ct`, `wk` and `epk` are standard base64 of those bytes. There is
no separate tag field. `keccak256(ct)` in the signature below hashes the same
decoded bytes, tag included.

A worker finds its own entry, unwraps `contentKey` with its own ECDH secret,
and opens `ct`. It rejects the request unless it is named in `recipients`
(exactly once), and unless the decrypted body is a JSON object whose `model`
is exactly the outer `model` string (the worker trims or normalizes nothing;
the AADs already bind it and the recipient list: reordering, dropping or
adding a recipient makes the request fail to open). It opens `ct` with its own
route, never the one in the pool's `request` frame, and refuses a frame that
names any other method or path before decrypting anything: a request the
buyer sealed for another route fails to open. A sealed service runs a
request it opened only on that route.

`sig` is the buyer's EIP-191 signature over the 32-byte binding digest

```
digest = keccak256("antseed-worker-e2e/v3" ‖ worker₁ ‖ … ‖ workerₙ ‖ channel ‖ exp ‖ keccak256(ct))
sig    = secp256k1-sign(keccak256("\x19Ethereum Signed Message:\n32" ‖ digest))
```

(the label as its 21 UTF-8 bytes, addresses as 20 bytes in envelope order,
`channel` as 32 bytes, `exp` as a big-endian uint64; buyers set it 10 minutes
ahead). The signed message is the raw 32 digest bytes, so its length prefix
is `32`: not the digest's `0x…` hex text, which would make it `66`. `sig` is
the 65-byte `r ‖ s ‖ v` signature as `0x` hex, as `personal_sign` or ethers'
`signMessage(getBytes(digest))` returns it. It proves the
request came from a buyer of this pool, for exactly this set of workers, so an
operator cannot feed a worker requests of its own and relay the results to a
buyer under a different key. A worker that checks the chain verifies that
`channel` belongs to `buyer` and to the pool seller. `pay` is the buyer's
latest SpendingAuth on `channel`, absent before its first one: workers check
it pays for their earlier answers there ([Paid before served](#paid-before-served)).

**Privacy with several recipients.** Any of the N recipient Macs could
decrypt the request if the pool forwards it to them. The pool forwards to one
at a time, in rank order, and only within the set the buyer signed (see
[Routing and failover](#routing-and-failover)). With the default of 1, only
one Mac can ever read a request: unless the buyer opts into reassignment
(below), it never encrypts a request again for another worker on the pool's
word that the first did not get it. 2 or 3 trade that for availability. Which Mac that is remains the operator's choice, among the
workers the buyer accepts.

The buyer asks the assign route for up to 3 workers whatever `recipients` is,
holds them, and encrypts each request for the next `recipients` of them in
turn, so one buyer's concurrent requests (a gateway's) spread over several
workers. A buyer may opt into reassignment. On the wire, an opted-in buyer
sends `x-antseed-colony-reassign: 1` with each sealed request: when that
request's worker is busy and another worker has a free slot, the pool answers
`421` with code `worker_reassign` at once instead of waiting, without sending
the request to any worker, and the buyer encrypts it for another of its held
workers (at most twice). In the Node buyer the opt-in is the node option
`colonyPoolReassign: true`; the header alone does nothing there, since the
buyer strips it from requests it was not configured to reassign, and it is
sent only when each request goes to one worker and more than one is held.
Only the pool's word says no worker read the request, so the
Node buyer leaves this off by default and never sends the header: the pool
waits for that worker's slot, and when the wait runs out (or too many requests
already wait) answers `503` `{"error":{"code":"worker_busy"}}` with
`retry-after` (see [Routing and failover](#routing-and-failover)). `421` is
only ever `worker_reassign`, a hand-back the buyer opted into, or
`worker_unavailable`, when no recipient can take the request at all. A request the buyer sends again for any other reason (after paying the
seller's `402`, say) is encrypted for the same workers, under the same
encryption keys, as before, even when the pool has assigned others since; when
none of those keys is still assigned (another Mac took a worker's wallet over
under a key of its own, say), the retry fails instead of being encrypted to a
new key. Only a hand-back the buyer opted into, or a failover with 2 or 3
recipients, shows a request to new workers or keys.

## Response envelope

Each recipient answers under its own key. The worker picks a random 16-byte
`salt` and seals with

```
responseKey = HKDF-SHA256(ikm = respKeyᵢ, salt = salt, info = "antseed-worker-e2e/v3|resp-key", length = 32)
```

so a replayed request (same `epkᵢ`, same `respKeyᵢ`) never reuses a key and
nonce pair for a different answer, and no recipient can produce an answer
under another recipient's key.

Non-streaming: the worker answers

```json
{ "antseed_e2e": { "v": 3, "worker": "0x…", "salt": "<base64>", "ct": "<base64>" }, "usage": { … } }
```

where `worker` is the answering worker and `ct` is the upstream body sealed
with `responseKey`, nonce 0, AAD `"antseed-worker-e2e/v3|resp|<status>|0|end"`.
`<status>` is the HTTP status the worker answers with (its `response-start`
frame's `status`), in decimal: `200`, or `400` for a sealed refusal, say.

Streaming: each upstream SSE event becomes

```
data: {"antseed_e2e":{"seq":n,"ct":"<base64>"}}
```

where the plaintext of `ct` is the whole event as UTF-8 text, all its lines
(`data: X`, and any `event:` or `id:` lines) with CRLF line endings
normalized to `\n` and without the blank line that ends it. The buyer emits each opened
plaintext followed by `\n\n`. Each record is sealed with `responseKey`,
nonce = `seq` as a 96-bit big-endian counter starting at 0, AAD
`"antseed-worker-e2e/v3|resp|<status>|<seq>"` (`<status>` the stream's
`response-start` status), and like the request `ct` is
ciphertext ‖ 16-byte tag in base64. The `seq` 0 event also carries
`"worker"` and `"salt"`. After the last upstream event the worker sends one
more record that sets `"end":true`, seals an empty plaintext, and uses AAD
`"antseed-worker-e2e/v3|resp|<status>|<seq>|end"`, so a truncated successful
stream fails (see the end-of-answer checks below); the buyer emits nothing for
it. The stream's `response-start`
carries no body: every byte of a sealed stream arrives in these records, and
the buyer fails a successful sealed stream whose start carries one.

The buyer opens an answer with the HTTP status it arrived with, so a pool that
relabels a worker's sealed answer (a sealed `400` sent as `200`, or the
reverse) makes it fail to open, and the buyer fails it as a protocol violation.
Only the pool's own errors arrive unsealed, and only with an error status: a
JSON body without `antseed_e2e` passes through, unverified, as the pool's
error, and an unsealed success is refused.

The buyer opens the answer with the response key of the worker it names, and
only of a worker the request was encrypted for. A label naming another
recipient fails to open (only the named worker holds that key), and a label
naming any other worker is refused.

In both cases the worker also emits the upstream `usage` in the clear (as the
`usage` field, or as a plain `data: {"choices":[],"usage":{…}}` event right
after the sealed event that carries it, before the end record) so the seller
can meter.

The buyer checks a sealed answer in two steps. Each sealed record, at any
status, must open under the named worker's key: one that does not fails the
answer. The end-of-answer checks then depend on the status:

- A buffered answer fails at any status when its clear usage differs from the
  usage inside the ciphertext, and below 400 when it is unsealed (above).
- A stream whose `response-start` status is below 400 must end with the
  authenticated end record, and its clear usage must match the sealed usage.
  One that ends without the end record, whose usage differs, or whose start
  is not SSE fails as a protocol violation: the client gets a stream error
  instead of a clean end, even though earlier events already reached it.
- A stream that starts with a status of 400 or more is an error answer. The
  buyer does not forward it as it arrives: it opens each record, and passes
  the answer on whole once the transport ends, without requiring the end
  record or comparing usage.

Everyone reads usage by one rule, the one the seller bills by
(`parseResponseUsage` in `@antseed/buyer-core`): the seller's bill, the
worker's record of what it is owed, the buyer's check of the clear usage
against the sealed one, and the buyer's attribution. Input counts include
cache hits, however the usage reports them: as a subset of the input
(`prompt_tokens_details.cached_tokens`, `input_tokens_details.cached_tokens`,
`prompt_cache_hit_tokens` beside `prompt_tokens`) or beside a fresh-only
`input_tokens` (`cache_read_input_tokens`, with any `cache_creation_input_tokens`
counted as fresh input). A cache hit reported in two fields counts once. Of a
stream's usage events, the input and its cache hits come from the one with the
most input, and the output is the largest any reports. Cached input is priced
at the service's cached price (`computeUsageCostUsdc`); the Mac app passes on
the cache hits its engine reports the same way.

The buyer attributes a request to the recipient whose sealed answer verified:
only a recipient can decrypt the request, and only the one that answered can
seal under its response key.

### Usage receipts

A sealed DGX Spark's worker relays an answer it cannot read, so the sealed
service signs what each answer used. The receipt travels in the clear as
`antseed_usage_receipt`, in a buffered answer's JSON and on a stream's end
record:

```json
{ "v": 1, "inputTokens": 1000, "cachedInputTokens": 0, "outputTokens": 500, "signature": "<base64>" }
```

`signature` is DER ECDSA-P256-SHA256, by the signing key the machine's proof
covers, over:

```
antseed-usage-receipt/v1
worker:<worker address, lowercase>
channel:<request's channel, lowercase; the zero channel when it has none>
request:<sha256 hex of the request's decoded ct>
answer:<sha256 hex of the answer's salt, then every ct of the answer in order, the end record included>
status:<HTTP status the answer is sealed under>
input:<inputTokens>
cached-input:<cachedInputTokens>
output:<outputTokens>
```

The counts follow the usage rule above; input includes cache hits, and all are 0
when the engine reported no usage. Neither the
pool nor the relaying worker holds the key, and the receipt names the request
and the answer, so it can't be made, edited or moved.
The receipt's counts are the most such an answer is owed: the buyer judges the
seller's charge by them alone, never by another reading of the same usage (the
one it keeps for pool sellers on an older release applies to other workers only).

- **The buyer** pays for an answer from a `sealed-spark` worker only when its
  receipt verifies under the signing key it proved, for the worker that
  answered, its own channel and request, that answer and that status, with the
  counts its sealed usage reports. Otherwise the answer fails verification like
  one whose clear usage was edited. An error answer is owed nothing and needs
  none.
- **The worker** counts what it is owed from a receipt that verifies under the
  signing key of the service it certified. An answer without one, or whose
  receipt reports no input and no output, is not owed and counts against the
  channel like a cut-off answer.

A Mac reads its own answers and signs no receipt.

## Workers

- A worker serves only sealed requests addressed to it.
- The pool marks its own requests (the seller's health probe and its join
  checks) with `"check": true` in the `request` frame, sealed without a buyer
  binding; nothing else sets it, and the seller's provider refuses a buyer
  request that carries no signed binding to a nonzero channel, or, for a
  [free service](#free-pools), to the zero channel (`428`
  `{"error":{"code":"channel_binding_required"}}`) before any worker sees it.
  A check is served capped: a worker or its sealed service limits its decrypted
  body to 8 KiB (and 2,048 prompt tokens in the Mac app) and `max_tokens` to 16,
  and checks are rate limited per hour, so a
  pool cannot buy real work with them. The worker refuses a check that carries a
  buyer binding, and a request without `check` that lacks a valid buyer binding
  (see [Free pools](#free-pools)), so buyer traffic never reaches the check path
  or spends its allowance.
- Workers connect to the pool over `wss://`; they accept `ws://` only to a
  pool on their own machine (the reference worker: `localhost`,
  `127.0.0.0/8`, `[::1]`; the Mac app: `localhost`, `127.0.0.1`, `::1`). Sealing protects prompts and answers, not the
  control frames (`delivered`, `cancel`, prices, earnings) a worker records
  what it is owed by.
- A worker serves each signed buyer request once: it remembers the binding
  hash until `exp` and refuses a repeat ("Request was already served"), so a
  pool cannot replay a buyer's request under another dispatch ID. It refuses an
  expired request, and one whose `exp` is more than 11 minutes ahead.
- A worker admits a buyer's request on its clear binding before decrypting
  it: the buyer's signature over the recipients, channel, expiry and
  ciphertext hash, the on-chain channel check and the replay check. So a
  request it refuses is never read.
- The pool checks each service a worker offers by sending "Reply with the
  single word: ready" and routes it only if the reply's `message.content` is
  "ready" (ignoring case, surrounding quotes, emphasis, punctuation and a
  `<think>` block).
- Workers may report the model each service runs (`models` in `hello` and
  `services`, `service → repo@revision`; `antseed-pool-worker --models`). With
  `COLONY_POOL_MODELS=service=repo@revision,…` the pool routes a pinned
  service only from workers reporting exactly that model.
- A pin may add the digest of the checkpoint's files,
  `service=repo@revision#<sha256>`. The pool then routes that service only
  from workers whose latest valid attestation names that checkpoint with that
  digest (`models` in the attestation), so a worker that stops attesting it,
  or attests other files, stops getting the service at its next attestation.
  The digest is SHA-256 over the lines `shasum -a 256` prints for every file
  in the snapshot directory, sorted bytewise (`modelFilesDigest`):

  ```sh
  cd ~/.cache/huggingface/hub/models--ORG--REPO/snapshots/REVISION
  find -L . -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 | shasum -a 256
  ```

  The pool also logs each digest a worker attests, so an operator can pin the
  one a known-good Mac reports.
- The pool's `challenge` and `welcome` list its pins as `models` (service →
  `repo@revision`, with `#<sha256>` when pinned), empty when it pins none.
  Antseed Colony with no model running takes them from the `challenge` and
  leaves without a `hello`, which the pool would refuse. It offers the pins
  pinned to a full commit to its owner (with each checkpoint's download size
  from the Hugging Face API, and refusing ones whose weights exceed half the
  Mac's memory, or all of it but 24 GB when that is more), downloads the one
  picked and joins with it; it keeps the choice in `model.json` in its
  data directory. A pool without pins gets the app's built-in model.
- Both the report and the attestation are the worker's own, so they catch
  misconfiguration, a wrong revision and upstream drift, not a modified
  worker; only a test whose answers depend on the weights catches that. The
  Mac app serves only a pinned model (`org/repo@<commit>`): it starts the
  engine on that revision's snapshot directory, not the cache's current
  revision, hashes the snapshot's files at every launch, and attests the
  digest. A sealed Spark attests no files: a pin with a digest never routes to
  it, and what it runs is what its reference values describe.
- The Mac app starts its engine with `--execution-witness` (TensorFold's
  execution witness) and waits for the engine to read every weight byte it
  loaded. When the engine attests its path (native Qwen3.5-2B on Metal so
  far), each service's `models` entry adds `witness`: the engine's `path`,
  `engine` (the weights as loaded, the checkpoint's structure, the Metal
  kernels and the OS build and chip that compile them), `binary` (the
  engine executable's SHA-256) and `text` (the tokenizer and template files
  it loaded). The signed message adds a line after `models`,
  `witness:<service>=<path>#<engine>#<binary>#<text>`, comma-separated and
  sorted by service, for the services that have one; none signs no line. A
  model the engine reports changed under it (`files_changed`) doesn't load,
  each request asks the engine to bind its reply to the witness, and a
  reply bound to another witness (the engine restarted) makes the app read
  and attest the new one. The pool logs each witness a worker attests; it
  doesn't route on it yet. The witness is the engine's report, signed by
  the app, so it is only as trustworthy as the attestation.
- The Mac app serves OpenAI chat completions with tools: `tools`,
  `tool_choice`, `parallel_tool_calls`, assistant `tool_calls` and `tool`
  messages reach the engine, and tool-call deltas and the engine's
  `finish_reason` come back. `stop`, `response_format` (`text`, `json_object`
  or `json_schema`) and the sampling fields (`seed`, `top_p`, `top_k`,
  `min_p`, `presence_penalty`, `frequency_penalty`) reach the engine too.
  Input it can't read (image, audio or file parts, other roles) and options it
  can't honor (`logit_bias`, `logprobs`, `n` above 1, audio output, guided
  decoding fields) get a sealed `400` before inference, so the buyer is never
  billed for an answer to a different request than the one they sent.
- A worker runs at most the `maxConcurrency` it announces, counting requests
  still waiting on a channel check, and refuses extras ("Worker is at
  capacity"). A request cancelled or disconnected while it waits never starts.
  The pool runs its join checks one at a time, each in a free slot.
- The pool sends each request to a worker under its own dispatch ID, so two
  buyers using the same request ID never collide, in delivery or in the
  worker's earnings. It pings workers every 15
  seconds (`heartbeatIntervalMs`) and disconnects one that misses two pings in
  a row; a worker reconnects when it hears nothing from the pool for 45
  seconds (`poolSilenceMs`).
- A started response that sends nothing for 60 seconds
  (`responseIdleTimeoutMs`) is cancelled and the worker frees its slot. A
  worker may send at most 64 MiB per response, and 1 MiB answering the pool's
  own checks. A buffered (not streamed) answer may be at most 15 MiB sealed,
  since the seller sends it to the buyer in one frame: the pool answers a
  larger one `502` `{"error":{"code":"response_too_large"}}` and discards it,
  and the worker counts it as not owed. The reference worker gives its sealed
  service 5 minutes to start answering and 60 seconds per chunk after that.
  Workers send an answer in `response-chunk` frames of at most 4 MiB of
  sealed bytes each, so a base64-encoded frame stays under the pool's 16 MiB
  WebSocket message limit; a buffered answer is split the same way.
- When a buyer's connection falls behind, the pool queues that response's
  next chunks (up to 16 MiB, past which it cancels the request) and keeps
  reading the worker's other responses: one slow buyer never holds up another
  request on the same worker. It stops reading the worker's connection only
  while every request on it waits on its buyer. A buyer that takes nothing
  for 60 seconds has its request cancelled, which never counts against the
  worker.
- Once the seller has sent the answer's end to the buyer, the pool tells the
  worker with `{"t":"delivered","id":…}`: the seller's write of that end on the
  buyer's connection succeeded, and the connection then handed it, with
  everything before it, to the network. When the buyer goes away first (while
  the pool still held the answer's tail, or after the pool took the whole
  answer but before the seller wrote its end) the worker gets `cancel`, as it
  does when the seller gives no word within 2 minutes. A worker counts an
  answer as owed only on `delivered`
  ([Paid before served](#paid-before-served)).
- Workers check channels only on the AntseedChannels contract of their own
  chain config, never one the pool names: `antseed-pool-worker --chain-id`
  (default base-mainnet) or `--channels-address`; the Mac app uses the
  deployment for its RPC's chain (Base mainnet and Base Sepolia built in) or
  `--channels`, generated from the deployment records by
  `scripts/generate-contract-chain-config.mjs`), and with an RPC but no
  trusted contract refuses buyers' requests.
- With an RPC endpoint, a worker serves a bound request in full only on a
  verified channel: an **Active** channel (status 1 in AntseedChannels
  `channels(bytes32)`; a settled or timed-out channel keeps its buyer and
  seller but is refused) whose buyer has not requested a timeout close
  (`closeRequestedAt` 0: such a channel stays Active, but its buyer can
  withdraw the deposit once the grace period ends) and that the chain shows
  belongs to the signing buyer and to the pool seller. Every full request reads the channel again, so one
  closed since its last request gets no more work. That is one RPC read a
  request at most: requests that arrive while a read runs share it, refusals
  are final, and verdicts are kept per pool seller. A channel that belongs to
  someone else is refused (cached for that buyer), and once a channel is
  verified for one buyer every other signer naming it is refused without a
  read. A channel not on-chain
  yet is looked up every second for up to 5 seconds (a fresh reserve can lag
  the RPC; requests waiting on it share one lookup, each read with a short
  deadline), then refused with a retryable error. So a pool cannot buy real
  work by signing bindings to channels that don't exist. There is no
  signature-only mode: a worker without a channel verifier or an RPC refuses
  buyer requests and runs only the pool's checks. `antseed-pool-worker`
  reads the `--chain-id` chain's public RPC unless `--rpc-url` names another;
  the Mac app uses Base mainnet's RPCs from chain-config (a default and its
  fallbacks) unless `--rpc` names another.

## Routing and failover

The pool assigns each buyer the best-ranked workers for the model that have a
free slot, or the busy ones when none has (as many as it asks for, up to 3). A worker's score is its operator weight × its reliability (the
smoothed share of buyer requests it answered) × its decode speed relative to
the fastest worker for that model, divided by 1 + its load. A worker with no
record yet gets the others' average reliability and speed, so it is neither
punished nor favored.

A worker that fails a request it is responsible for (it never answered in
time, or dropped its connection before answering) is **benched**: no
assignments or dispatches for 30 seconds, doubling with each failure in a row
up to 10 minutes, and cleared by its next answered request. A response that
goes silent midway, or exceeds its byte limit, lowers its reliability without
benching it. A worker's error counts against it only after it sent
`accepted` (its model failed or timed out); refusals before that (channel,
binding, capacity, check limits) never do, so buyers can't lower a Mac's rank
with bad requests. A complete answer counts by its HTTP status: a `5xx` or
`429` is the worker's failure and benches it (its headers already reached the
buyer, so it is not failed over), any other `4xx` is the buyer's request at
fault and counts for no one. Ranks, including each worker's smoothed decode speed (learned only
from streamed answers: a buffered answer arrives in one burst after
generation, so it adds no speed sample, and neither does one under 32 tokens or 100 ms), survive reconnects and pool restarts (the ledger keeps them
in `worker_rank`, and each outcome in `dispatches` for 30 days), so a flaky
Mac can't reset its record by reconnecting.

The pool sends a buyer's request to the best-ranked of its recipients that can
take it now, whatever its place in the set: the rank counts each worker's
current load, so a buyer's concurrent requests spread over its recipients.
The assign route counts a new assignment toward the load of every worker in
it for 10 minutes, so the next buyer's set starts with other workers. While
the recipients are only busy, the request waits for a slot, first come
first served, up to 15 seconds and 64 waiting requests; past either the pool
answers `503` `{"error":{"code":"worker_busy"}}` with `retry-after`, and the
buyer keeps its set. A request whose `request` frame would exceed the
workers' 16 MiB WebSocket frame limit (the sealed body goes base64, so about
12 MiB of body) is answered `413` `{"error":{"code":"request_too_large"}}`
before any worker receives it, and counts against no worker. When that worker fails before any byte reached the buyer (it
never picked the request up, did not answer in time, disconnected, refused it,
or is benched), the pool sends the same envelope to the next recipient, with
no round trip to the buyer. It never sends it to a worker outside the set the
buyer signed, and never to two workers at once; each attempt counts toward its
own worker's rank. Once every recipient has failed, the pool answers
`421 worker_unavailable`. With 2 or 3 recipients the buyer then takes new
workers once, re-encrypting the request for them; with the default of 1 it
drops the assignment and returns the `421` without retrying that request.

A worker's key certificate is renewed an hour before it expires without
cutting its requests: the pool stops sending it new ones (they go to another
recipient, or wait for it as for a busy worker), lets the ones it has finish
(at most 10 minutes, and never past a minute before the certificate
expires), sends the `delivered` or `cancel` of each answer it finished, then
closes the connection with code `4006`. The worker reconnects
at once with a fresh certificate for the same encryption key, and requests
sealed for it go to the new connection (they wait up to 30 seconds for it).
That close is the pool's doing: it never counts against the worker, and a
request the worker had not started answering moves to the next recipient. A
failed attempt is never paid for.

Every worker sends `{"t":"accepted","id":…}` once it has admitted a request
and its channel check passed, before inference, and must do so within
20 seconds (`acceptTimeoutMs`); it then has 120 seconds to start answering
(`firstByteTimeoutMs`). So a stuck worker is failed over quickly, while a slow
non-streamed answer still gets the full 120 seconds. A failure after the
response started reaches the client as a stream error.

`COLONY_POOL_WORKER_PRIORITY` (`0xaddress=weight,…`, default 1) multiplies a
worker's score: 2 doubles it, 0 means the pool never routes to it (its models
are not announced through it). The seller dashboard's **Workers** panel lists
workers in this order (Rank, from the same score inputs the pool routes by), with each one's share of requests answered over
24 hours and 7 days, median time to first byte, and how long a benched worker
has left.

## Payment for pool requests

Buyers pay for a pool request only after the worker's sealed answer verifies,
and only up to what the worker's sealed usage costs: every billed count
(input, fresh input, cached input, output) must be within the sealed one, and
the token cost may not exceed the cost of the sealed usage, with no estimate
tolerance. A NeedAuth for a request whose answer is tampered with, truncated
or missing is refused. Per-request authorizations are priced from the sealed
usage. A buyer never forgets that a request went to a worker: a request still
awaiting its answer is never dropped from its cache (its answer may still come
and must be judged and credited), so with 512 of them outstanding a new worker
request fails locally until some finish. A failed one may be dropped, its ID
kept, and a later payment request naming it is refused (past 16,384 such IDs
for one seller, the buyer sends that seller no more worker requests), and a
payment request from a different seller naming a worker request is refused.
A worker request whose record was dropped is never paid through another
request's authorization either.

A buyer pays a colony-pool seller only for requests it sent that seller: a
delivered-cost NeedAuth that names no request, or one the buyer never sent it,
is refused, so a pool can't turn a failed worker answer into an ordinary
claim. Requests to the same seller's ordinary providers are tracked and paid
as usual. A pool seller's own headroom prompts never reopen the buyer's
overdraft window; beyond the one prepaid request, it is paid only for answers
whose worker seal verified. A worker request whose answer verified but whose
cost was only partly signed (capped at the reserve ceiling) is kept, with its
worker and sealed usage, until the remainder is signed; past 4,096 such
requests to one seller the buyer sends that seller no more worker requests
until its reserve grows.

The pool's seller settles the auth it holds last, while each worker serves on
the `pay` its request carries, so the seller makes sure the first always pays
at least what the second showed:

- **It reads each request's `pay`** (in the clear in the envelope) before the
  worker gets the request. A `pay` for another channel than the one the
  request is billed on is refused. One ahead of the seller's latest auth is
  taken as the buyer's SpendingAuth (it is one). Then the seller's latest auth
  must credit every worker at least what the `pay` does; otherwise the request
  is answered `409` `{"error":{"code":"worker_payment_refused"}}` and no worker
  sees it.
- **It keeps an auth only if it pays no worker less.** A new auth (higher, or
  re-signed at the same amount) replaces the latest only when its tail credits
  every worker at least what the latest's did, adds up to no more than it
  signs, and names only workers whose sealed answers on that channel reached
  the buyer (the seller reads the answering worker from each answer). A
  buyer's close authorization is held to the same rules. An auth that fails is
  refused, so the buyer stays behind on what it owes and gets no more work
  until it signs one that pays. Honest buyers never trip this: a worker's
  entry only grows. A buyer can't show a worker one attribution and have the
  pool settle another that pays someone else.
- **Signatures in the contract's form.** The seller refuses a SpendingAuth
  whose recovery byte is not 27 or 28, or whose `s` is in the upper half of
  the curve order: AntseedChannels reverts on those, so the seller could never
  settle it.

A request routed to a colony-pool provider is encrypted to its workers or not
sent at all: a client without worker encryption, such as the web SDK, fails
it locally before any bytes go to the seller.

A request to a worker sent free (a free service) is never charged: the buyer
refuses any cost for it, from a NeedAuth or its own per-request signing, even
on a channel with paid pricing.

### Paid before served

Workers are paid through the buyer's signed attribution, so a worker checks
that a channel's buyer is paying for its answers before it serves more of
them. Otherwise a pool operator could open a real channel as a buyer and have
workers serve requests it never pays for.

- **Confirmed credit counts.** What a verified pool contract has credited the
  worker on a channel counts as paid whatever payment a request carries (the
  buyer signs before the pool picks a worker, so a request can carry an older
  payment).
- **The payment travels with the request.** A buyer's request envelope carries
  its latest SpendingAuth on the request's channel as `pay`:
  `{ cumulativeAmount, metadata, signature }` (the decimal amount, the signed
  metadata bytes with the [attribution tail](#attribution-in-spendingauth-metadata),
  the EIP-712 signature). It has its own signature, so it is outside the
  request binding, and only the buyer can make one.
- **The pool declares its prices.** The `welcome` frame lists the token
  prices buyers pay for every service the pool sells (`prices`, USD per
  million input, output and cached input tokens), including ones the worker
  doesn't offer yet, so a worker that joined paused can resume. They are the
  prices the seller announces and bills by: peer metadata carries prices as
  float32, so the pool takes each configured price at the decimal buyers read
  back from that (`announcedPrice`: 0.70000001 becomes 0.7), and seller, worker
  and buyer price every answer the same, to the base unit. A worker
  serves no paid request for a service without a price, or at all-zero
  prices, under which no answer would ever be owed; at all-zero prices it
  serves only [free requests](#free-pools).
- **The worker checks the payment** before decrypting the request: the
  channel's buyer must have signed it for the worker's trusted Channels
  contract and chain, and its amount must be within the channel's on-chain
  reserve (the deposit the channel check reads; a payment on a channel whose
  reserve is unknown counts as none, since only the reserve bounds it). Its
  signature must be in the form AntseedChannels accepts: recovery byte 27 or
  28, and `s` in the lower half of the curve order. A payment that fails these
  checks counts as none, and so does one whose attribution tail adds up to
  more than it authorizes (the contract pays workers only out of what
  settles). What it attributes to this worker is the amount paid for its
  answers on that channel; the highest amount a worker has seen on a channel
  stands, so an older one the pool replays changes nothing.
- **At most one answer behind.** The worker prices each answer it delivered
  on the channel at the declared prices, by the rule its seller bills by
  (above), cached input at the cached price. A sealed Spark's worker takes the
  counts from the [usage receipt](#usage-receipts). An answer
  is delivered once the pool sends `delivered` for it (the seller sent its end
  to the buyer); until then it counts as a request still running, and one
  the pool cancels first, or whose pool connection closes first, counts as
  cut off (below), never as owed. It serves
  a request only while the answers not covered by the payment, plus the
  requests still running there, number fewer than 2. An answer whose price
  rounds to nothing is owed nothing and never waits in the unpaid queue. A buyer
  that never pays gets two answers per channel, and every channel is an
  on-chain reserve. An answer none of which reached the pool is not owed. One
  cut off after some of it was sent (the buyer cancelled, the model failed,
  the pool connection dropped) is not owed either, since the buyer can't
  verify, so never pays for, an answer without its end, but the buyer may hold
  most of it. So it counts against the channel instead: a worker serves a
  channel at most 2 such answers in 30 minutes, and serves it again once they
  are older, so cancelling each answer before it completes gets only a few,
  and an honest buyer whose answers broke off is never stuck. An answer the
  worker's own compute window drain cuts off is neither owed nor counted.
- **No free allowance.** A seller's free allowance on a priced service never
  covers a colony pool's requests: the buyer never signs a payment for an
  answer an allowance covered, so its worker would wait for one forever. Each
  such request is paid as usual.
- **Headroom pays workers too.** A buyer may sign ahead of what it has
  counted (a seller prompt, a top-up). A verified worker answer that this
  signed headroom covers is credited from it: the buyer signs the auth again,
  one base unit higher, with the worker in its tail (that unit is reported as
  spend like any other). When the reserve is full and the auth can't rise,
  the buyer re-signs it at the same amount with the worker in its tail, and
  puts the credit still owed in its close authorization too: the seller keeps
  that auth (and keeps it across a restart, even once the channel settled up
  to it) and closes or tops up with it, and the contract pays the tail from
  what the channel holds. A pool that closed without it can still pay it:
  the pool's seller submits the auth with `attributeHeld` while the channel
  still holds funds, which an ended channel does until someone releases them
  once its claim window has passed (see the contract section). What it can credit is the signed amount less
  every cost counted before, so a tail never adds up to more than the auth
  signs. If the pool already settled the headroom, the contract pays the
  worker from what that settlement held for a later tail (see the contract
  section).
- **Eight workers per channel.** A channel's attribution names at most eight
  workers. The buyer encrypts a request only for workers the channel can
  credit: the ones it credits, the recipients of its requests still awaiting
  payment, and new ones while slots are left. It reserves them as it chooses,
  so concurrent requests can't credit more than eight. When the pool assigned
  none it can credit, the request fails before anything is sent, and the next
  one asks the pool for a fresh assignment. Once a channel credits eight
  workers and nothing on it is outstanding, the buyer closes it (its workers
  are settled with it) and takes the newly assigned workers on a new channel.

- **Kept across restarts.** A worker saves each channel's account (the
  TypeScript worker next to its key as `<key-file>.payments.json`, the Mac
  app in its data directory as `payments.json`, both owner-only), so a
  restart never lets a payment that already paid for answers pay for new
  ones. Answers a payment covers stay listed one by one until the pool
  contract credits them, so a settlement that credits less owes each again
  on its own and the limit above still holds. A worker forgets a channel once
  the chain shows it ended (it never serves it again). One whose buyer
  requested a timeout close serves nothing more at once, but its account is
  kept, and the channel read again every minute (for up to a day) until it
  ends, so the final credit check below still runs. The reference worker
  also reads, once an hour, each open channel whose buyer signed it more
  than the pool contract has credited it there, so a channel the pool closes
  after its last request gets the same check. Past 10,000 channels a
  worker forgets the least recently used one with no request running and no
  close pending (its last answer may still be owed: forgiving it costs no
  more than a fresh channel's allowance); when such a channel returns, what
  its payment already attributes counts as paying for answers served before,
  never for new ones.
- **Checked against settlement.** A signed attribution is trusted until the
  channel settles past it. Settlement is the operator's: the pool contract
  settles only for its operators and credits workers from the auth the pool
  settles, which may not be the one the buyer showed the worker, so a worker
  holds the buyer's payment but cannot redeem it itself. With each buyer
  request the worker reads the pool contract's `workerCredit(channel, worker)`
  (what the pool settled on the channel, and what it paid this worker there)
  and `heldUnattributed(channel)`, both at one block. The contract pays a
  worker's attribution from a settlement's new delta first, then from what
  earlier settlements on the channel left unattributed (the held value), so
  the worker counts a payment's attribution only up to what the pool already
  paid it, plus what the payment adds beyond the settlement, plus the held
  value. That is the worker's admission rule, and it is cautious: a payment
  at exactly the settled amount (signed at the reserve ceiling) can't advance
  settlement, so the worker counts only the held value beyond what was
  credited, and one below the settled amount counts only as far as the pool
  already credited it. Recovery is wider than that. The pool's operator can
  still submit either payment's tail with `attributeHeld`, which checks the
  buyer's signature and pays from the held value whatever the signed amount,
  so a worker credit the settlement left unpaid is recoverable while the
  channel holds funds; the worker counts it once the contract credits it. The
  held value is shared by the channel's workers, so one may draw it first. On each request
  the worker rechecks every payment it was shown since the last settlement it
  saw: once one can no longer be paid in full (the channel settled past it
  crediting less, or another worker drew the held value it counted on while it
  is still ahead of the settlement), it counts only as far as the contract can
  still pay it, and the answers it no longer covers are owed again, each
  taking an unpaid slot as it did before a payment covered it. A short
  settlement is not itself a refusal: the restored answers count toward the
  unpaid-answer limit above (**At most one answer behind**), so the next
  request is admitted while the unpaid answers plus the requests running
  there number fewer than 2, and refused once admitting it would pass that,
  until a later payment, or a later settlement, pays for them. Nothing else
  counts against the buyer: the pool may have settled an older auth at the
  same amount just before a newer one arrived, and the contract pays what a
  settlement could not cover from the next one. The seller's checks above
  keep a buyer from redirecting a worker's credit, so until settlement a
  worker's exposure is the answers it served on payments the pool has not
  settled yet. Once the chain shows a channel ended (settled or timed out,
  not merely a close requested), the worker reads its credit there one last
  time: a pool that credited it less than the most the buyer's payments
  attributed to it settled an older payment and closed without the newer one.
  The worker logs that, with the amount. While the channel still holds
  unattributed proceeds, it adds that the pool's seller can still pay it from
  those held funds (`attributeHeld`, which only the pool's operators may
  submit; the pool's seller node submits the latest auth it admitted), and
  from when anyone may release the rest to the remainder recipient
  (`heldReleaseAt`). That time makes the rest releasable; it moves nothing by
  itself, and until a `releaseHeld` transaction does, the operator can still
  pay a valid tail from what is held. There is no worker-submitted claim: the
  worker sends no transaction itself and relies on the seller to pass that
  auth on. When the read
  fails, the worker refuses the request with a retryable error rather than
  count attribution the pool may never pay. A pool address with no contract
  (a seller paying workers from its own address) has no credit on-chain to
  read, so there the signed attribution stands.
- **Pool contract checked.** Runtime code alone does not say what a
  contract's constructor stored, so a worker recognizes a pool only when the
  network's `AntseedColonyPoolFactory` created it (`isPool(pool)`). The
  factory deploys only the pinned AntseedColonyPool creation code (checked
  against its hash), records each pool and hands ownership to the caller. It
  has no owner and sits at the CREATE2 address its creation code, the
  registry and that hash determine. The addresses are published per network in
  `packages/contracts/deployments/colony-pool-factories.json` (checked against
  the build by `forge test`) and generated into `COLONY_POOL_FACTORIES` in
  `@antseed/node` and `GeneratedContractAddresses.colonyPoolFactories` in the
  Mac app. A pool the factory created is a verified pool; no code is the
  no-contract setup above; anything else is an
  unverified pool, which the worker names (the Mac app shows **Unverified
  pool**) but still serves: a pool contract built after the worker is not
  necessarily a bad one. Only a verified pool's figures count, though: any
  other contract can report credit and held proceeds it never pays, so under
  one a payment pays for none of the worker's answers (each channel gets only
  the unpaid answers above), and until the check completes a request that
  needs the pool's credit is refused with a retryable error. The code is classified before any credit is read, so an unverified contract
  (even one without the pool's getters) gets the unpaid answers rather than a
  retryable refusal.

## Free pools

A pool may sell a service for free: its workers serve it for nothing. The
operator opts in with `COLONY_POOL_ALLOW_FREE=true`; without it the pool
refuses to start with a service priced at zero. Prices are per service, so a
pool can sell some services free and others paid.

- **Buyers** send a free service's request sealed to its workers as usual,
  signed by the buyer and bound to the zero channel (`0x00…00`), with no
  `pay`, even when they hold a paid channel with the seller. They need worker
  encryption (the CLI and desktop buyer have it; the web SDK does not), and
  they refuse any charge for it.
- **The seller's provider** routes a free service's request only when it is
  bound to the zero channel, and a paid service's only when it is bound to a
  nonzero one (`428` `channel_binding_required` otherwise). No charge is
  recorded, so no worker is credited.
- **A worker** serves a request in full (no check caps) only when it carries no
  `check` flag, its buyer binding's signature recovers to its buyer, its
  channel is the zero channel, and the pool's `welcome` prices that model, with
  input, output and cached input all zero. A model the pool declared no price
  for is not free. It serves each such binding once until `exp`, like any
  buyer request, so a pool cannot replay it. Free requests stay out of the
  worker's payment ledger: they share the zero channel, so one buyer's
  cut-off answers would otherwise refuse everyone's. Nothing is looked up
  on-chain for them.
- **The worker's choice.** A pool sets its prices, and announces the same ones
  to buyers, so only a pool that serves buyers for free sends free requests.
  The reference worker serves them by default; `--no-serve-free` refuses them
  and `--free-per-hour <n>` caps them. The Mac app serves them while it shares
  with that pool, and shows a pool address without a contract as nothing to
  link or claim. Each worker says in its `hello` whether it serves free
  requests (`serveFree`), and a pool never routes a free service to a worker
  that says `false`: with no willing worker, the free service is not offered.

A free pool needs no pool contract: the seller can be its own address, with
payments off. Buyers route to it like to any seller, so the routing trust floor
applies: by default (`minTrustScore` 60) automatic routing skips a seller with
no stake. Buyers reach an unstaked free pool by pinning it (`peer@model`), or
the operator stakes its seller.

## Proof of a locked machine

One gate (`beginWorkerProof` in `@antseed/node/worker-e2e`) is used by both the
pool, to admit a worker, and the buyer, before it encrypts. Each uses its own
reference values and makes its own challenge. It passes only evidence that the
worker's **certified encryption key** is held by a machine locked in a way the
reference values describe, made in answer to that challenge. It refuses
everything else: a worker that claims nothing, an unknown proof type, a proof
type with no reference, or evidence that fails any check. The pool's word and
the worker's word about itself are never proof.

- A worker's `hello` carries `proof: { type, identity }`, the public identity
  the challenge is made for; a Mac's carries none, and its certified
  attestation key stands for `{ "type": "apple-mda", "identity": { "attestationKey" } }`.
  After checking the signature, allow list and key certificate, the pool
  challenges the worker: `{"t":"prove","id":…,"challenge":{…}}`, answered by
  `{"t":"proof","id":…,"evidence":{…}}`, or for a Mac
  `{"t":"attest","nonce":…}`, answered by `{"t":"attestation",…}`, each within
  60 seconds. It sends `welcome` only if the answer passes. Otherwise it closes
  the connection with `4003`.
- The pool challenges each worker again every 5 minutes and disconnects
  (`4004`) one that no longer passes. A passed proof lasts 10 minutes.
- A buyer challenges through the [assignment route](#assignment); the pool
  relays it in the same frame it challenges with itself (`attest` for a Mac,
  `prove` otherwise; at most 8 unanswered per worker) and
  returns the evidence unread.
- A challenge is answered once, within 120 seconds.

Proof types are pluggable (`WORKER_PROOF_TYPES`). There are two:
`sealed-spark` and [`apple-mda`](#macs).

## Macs

A Mac passes the gate with **both** of these, on the pool and on the buyer:

1. its app's [attestation](#attestations), signed by the certified attestation
   key, answering the checker's fresh nonce, reporting a hardened Mac (signed
   build, hardened runtime, debugger refused with a confidential engine, SIP
   on, app-bound keys);
2. Apple's [device attestation](#apple-device-attestation) of the Mac, at most
   8 days old, showing SIP on, full Secure Boot and no third-party kernel
   extensions, in an answer to a nonce naming the worker, the encryption key
   and the attestation key.

Neither is enough alone, and no setting turns either off.

**What this does not prove.** Apple vouches for a Mac and its security state.
It does not vouch for the app, or show that the keys buyers encrypt to are on
that Mac. The report of the app's own protections is signed by a key the app
chose. So the owner of any Mac enrolled in any MDM, their own included, can run
a modified program elsewhere under keys it made, have Apple attest the enrolled
Mac for those keys, report a hardened Mac, and read the prompts it is sent. A
buyer that must rule that out restricts which workers it encrypts for, or does
not use Macs. A sealed Spark's proof does not share this gap. Closing it needs
Apple to vouch for a key only the genuine app and engine can use.

### The hardened app

Antseed Colony runs models on the bundled TensorFold engine, a separate
process it reaches over an owner-only Unix socket, with no TCP port, and only
after checking that the process on the other end is the engine it started. The
decrypted prompt therefore never crosses a network interface, but it leaves the
app, so the engine must be protected like the app. **A signed build attests
`debuggerDenied: true`, and so hardened, only while its engine runs in
TensorFold's confidential mode** (below); until a model loads with a confidential
witness, and on any development build, it attests `debuggerDenied: false`, and
no pool admits it. The engine attests that mode only for some models
(Qwen3.5-2B on Metal so far), so those are the only ones a Mac can serve. An
earlier app that has no model loaded sends a `hello` before it has one, and is
refused, and this app does not join a pool whose `challenge` has no `models`:
upgrade the pool and its Mac apps together.

What the app does about the engine:

- It starts the engine with a fixed environment (`PATH`, `HOME` from the
  account database, `TMPDIR`, `HF_HUB_CACHE`, and `HF_HUB_OFFLINE=1` when
  serving), so nothing the app was started with reaches it. The engine reads
  many settings from its environment, and some write requests to disk
  (`TENSORFOLD_REQUEST_LOG` records every prompt's text) or load a library.
- Core dumps are off (`RLIMIT_CORE` 0, hard limit included) for the app and
  the engine, so a crash leaves no memory image on disk.
- On a build signed with a team ID, the engine must be signed by the same team
  with the identifier `com.antseed.colony.tensorfold` and the hardened runtime,
  without `get-task-allow`, so macOS refuses debuggers and code injection into
  it as it does for the app. The app checks the engine's file before running
  it, and the process at the other end of every connection by its audit token
  (so a reused PID can't pass), before sending anything. A development (ad hoc)
  build has no team to name and checks neither.
- The engine runs `serve --confidential` (TensorFold 1.3.8 or later). It
  refuses debugger attachment (`PT_DENY_ATTACH`), turns core dumps off, refuses
  to start without encrypted swap, refuses settings that log or store requests,
  loads only its own libraries, keeps prompts out of its logs and errors, and
  refuses stored Responses state. Its execution witness then carries
  `"confidential": true`, and the app counts the engine as protected only while
  the witness it attests (the one naming the engine binary the app hashed)
  says so.

The decrypted prompt then exists only in the memory of the app and an engine
protected the same way. The app keeps the Mac's owner out of both with the
protections macOS gives a signed app, and reports them in an attestation:

- **Signed app with the hardened runtime.** A Developer ID build with the
  hardened runtime and without `get-task-allow`: macOS refuses to let other
  processes, root included, attach a debugger or inject code. The app also
  calls `ptrace(PT_DENY_ATTACH)` at launch.
- **SIP on.** System Integrity Protection is what makes macOS enforce those
  rules. Turning it off needs a reboot into Recovery. A signed app checks SIP
  at launch and on every attestation, and stops serving when it is off.
- **Secure Enclave keys bound to the app.** The decryption and attestation keys
  are created in the Secure Enclave and can't be exported. Their handles are
  stored in the data-protection keychain under the app's access group, so only
  apps signed by that team with that identifier can use them. The worker's
  address key (the one its earnings are credited to, which also signs payout
  links) is kept in the same keychain, not in `keys.json`. A build without
  that entitlement keeps the handles in a file and reports
  `keyAppBound: false`.

### Attestations

Attestations travel in `hello` and answer `attest` challenges:

```json
{
  "v": 1, "teamId": "H3M5BXXQR2", "signingId": "com.antseed.colony", "cdhash": "<hex>",
  "sip": true, "hardenedRuntime": true, "debuggerDenied": true, "keyAppBound": true,
  "os": "macOS 26.2", "serial": "<serial number or null>", "udid": "<hardware UUID or null>",
  "models": { "<service>": { "model": "<repo@revision>", "sha256": "<files digest>", "engine": "<engine binary sha256>",
                             "witness": { "path": "…", "engine": "…", "binary": "…", "text": "…" } } },
  "issued": <unix>, "nonce": "<challenge nonce>",
  "signature": "<base64 DER ECDSA-P256-SHA256 by the attestation key>"
}
```

`serial` and `udid` identify the Mac, so Antseed Colony sends them only when
the Mac is enrolled for device verification (the `--device-verification on`
flag, or the `DeviceVerification` managed preference of `com.antseed.colony`
that an MDM profile sets), and only to the pool it enrolled with: the first
pool joined with verification on, or the one joined when launched with
`--device-verification on`. Any other pool gets both as `null`, signed as
empty, until the owner shares them with that pool too. The app's choice ends
at the pool: the pool returns the worker's whole signed attestation, `serial`
and `udid` included, in the evidence that answers each buyer's proof challenge
(it can't strip them without breaking the signature), so every buyer assigned
the worker receives them.

The signature covers:

```
antseed-worker-attestation/v1
worker:<address>
key:<encryption key>
team:<teamId or empty>
signing-id:<signingId or empty>
cdhash:<cdhash or empty>
sip:<1|0>
hardened-runtime:<1|0>
debugger-denied:<1|0>
key-app-bound:<1|0>
os:<os>
serial:<serial or empty>
udid:<udid or empty>
models:<service>=<repo@revision>#<sha256>#<engine>,…   (only when it attests models; sorted bytewise by service)
witness:<service>=<path>#<engine>#<binary>#<text>,…   (only for services with a witness)
issued:<unix>
nonce:<nonce>
```

`engine` is the SHA-256 of the engine executable the Mac app runs for that
service, which the app hashes once per launch after checking the engine's code
signature. Every attested model carries it, with or without a witness, and a
model without it is malformed. With a witness, `witness.binary` must equal
`engine`: an attestation where they differ is malformed, and the app attests no witness that names another
executable. The app also stamps every file of the snapshot (size, modification
and change times, inode and device) as it hashes it, and takes the stamps again
once the engine is ready: if any file changed, appeared or disappeared, the
load fails, so `sha256` is the digest of the files the engine read, for every
model. The pool logs the engine digest beside the witness and doesn't route on
it yet.

An attestation is **valid** when it verifies under the certificate's
`attestationKey`, answers the checker's nonce and is fresh. It is **hardened**
when it is also signed by a team (`teamId` set) and every flag is 1. The pool
challenges each Mac again every 5 minutes and disconnects one that does not
answer or no longer passes. A buyer challenges it through the assignment route,
and the pool returns the Mac's attestation with Apple's beside it
(`evidence: { attestation, device }`). Because the attestation key is certified
by the worker's identity, the pool cannot forge an attestation or move one to
another worker.

The team ID and every flag are the app's own report. They are required, and
they are not proof.

### Apple device attestation

A pool that admits Macs runs its own MDM server, and each Mac owner enrolls the
Mac in it and turns device verification on. Antseed runs no MDM. The pool
then gets an **Apple Managed Device Attestation** for each enrolled Mac: a
certificate chain signed by the Apple Enterprise Attestation Root CA that
states the Mac's serial number, OS version, SIP and Secure Boot status, and
that answers a nonce naming the worker, the encryption key buyers seal to and
its attestation key.

1. The worker's signed attestation names its Mac (`serial`, `udid`): the
   Mac app sends them only once the Mac is enrolled for device verification
   (see above), so the operator's MDM profile sets `DeviceVerification`.
2. The pool asks its MDM to send that Mac a `DeviceInformation` command
   querying `DevicePropertiesAttestation`, with
   `DeviceAttestationNonce = sha256("antseed-device-attestation/v2\n" ‖ worker ‖ "\n" ‖ key ‖ "\n" ‖ attestationKey ‖ "\n" ‖ challenge)`,
   where `challenge = hex(sha256("antseed-device-challenge/v2\n" ‖ worker ‖ "\n" ‖ key ‖ "\n" ‖ attestationKey ‖ "\n" ‖ udid))`,
   `key` is the certificate's encryption key, and the worker and both keys are lowercase hex.
   The challenge is derived, not random: Apple issues a new attestation for a
   device at most once every 7 days and returns the cached one in between,
   whatever nonce is sent, so the cached one must still answer it, also after
   the worker reconnects or the pool restarts. Freshness comes from the
   leaf's issue time.
3. It verifies that the chain leads to Apple's root, that the freshness code
   (OID 1.2.840.113635.100.8.11.1) equals that nonce itself (Apple hashes the
   nonce only for ACME, not for DeviceInformation), that the serial number
   (…8.9.1) is the one the worker attested, that SIP (…8.13.1) is on (Apple
   encodes it as a number, 0 meaning enabled), that Secure Boot (…8.13.2) is
   `Full Security`, that third-party kernel extensions (…8.13.3) are off (0
   meaning none allowed), and that the leaf is at most 8 days old. The pool asks
   again once the attestation is 7 days old, then daily while Apple still
   returns it, and stops treating the Mac as attested once it is 8 days
   old.
4. The pool returns it beside the Mac's attestation when a buyer challenges the
   worker. Buyers recompute the nonce from the worker, its certified encryption
   and attestation keys and the challenge, and verify the chain themselves
   (accepting one up to 8 days old).

Because the nonce names the worker and both its keys, the pool can't reuse
one Mac's attestation for another worker, or for another key of the same
worker. It also means a worker whose keys change (a reinstall, or keys
created again) is not attested until Apple issues its next attestation,
up to 7 days later.

Pool settings: `COLONY_POOL_MDM_URL`, `COLONY_POOL_MDM_API_KEY`,
`COLONY_POOL_MDM_WEBHOOK_PORT`, `COLONY_POOL_MDM_WEBHOOK_HOST`,
`COLONY_POOL_MDM_DEVICES` and `COLONY_POOL_MDM_WEBHOOK_PATH` (required with the MDM: at least 16 random
characters, since the path is the webhook's only secret; bodies over 64 KiB
are refused) connect a [NanoMDM](https://github.com/micromdm/nanomdm) server
(commands are queued with `PUT /v1/enqueue/<udid>`; answers arrive on its
webhook). The webhook listener is plain HTTP and listens on `127.0.0.1` by
default. Put an HTTPS reverse proxy or an authenticated private tunnel in
front of it and point NanoMDM at that, with
`-webhook-url https://<proxy>/<path>`; never send the path over plain HTTP
between hosts, since anyone who sees it can post to the webhook. Set the host
to another address only when the proxy or tunnel needs it, and keep that
address unreachable from anywhere else.
Without the MDM settings no Mac can join. Other MDMs can implement the
`DeviceAttestor` interface.

What the operator needs: an MDM server, an Apple MDM push certificate (it
needs an Apple Business Manager account or a vendor-signed request), and
Macs with Apple silicon on macOS 14 or later. Enrolling gives the operator
MDM powers over the Mac, which owners should weigh.

**Binding Macs to workers.** A worker names the Mac it runs on, and Apple's
attestation proves that Mac's state, not that the worker runs on it. So the
operator binds each Mac it enrolls to the worker address that runs on it
(`COLONY_POOL_MDM_DEVICES`: `UDID=0xworker,…`, required with the MDM; a worker
may run on several Macs, a Mac belongs to one worker). The pool asks Apple
about a Mac only for the worker it is bound to: a worker naming a Mac bound to
no one, or to another worker, is refused.

The binding is the operator's word, which the pool relies on and a buyer does
not see. What neither proves is described [above](#macs).

## Sealed DGX Spark workers

A buyer can check, from TPM evidence, that a Linux worker booted and logged
only what the buyer allows, and that PCR 15 of its TPM held a measurement (a
hash) of the service's two public keys when quoted. The TPM does not hold the
keys.
`@antseed/node/worker-e2e` has the verifier (`makeCredential`,
`verifyPlatformEvidence`), and the `sealed-spark` proof type runs it: the
worker's identity is its TPM's endorsement certificate and attestation key, the
challenge is the nonce and credential below, and the evidence's service key
must be the key the worker certified.

The **service key** is a P-256 key (65-byte uncompressed point), as the
[request envelope](#request-envelope) uses, and the **signing key** another,
for [usage receipts](#usage-receipts). Once per boot, before serving, the sealed
service extends PCR 15 (SHA-256 bank) with `sha256(servicePoint ‖ signingPoint)`,
so `PCR15 = sha256(32 zero bytes ‖ sha256(servicePoint ‖ signingPoint))`.

1. The worker presents its TPM's RSA-2048 endorsement key certificate and the
   public area of an ECDSA P-256 attestation key.
2. The buyer requires the attestation key to be a restricted signing key fixed
   to its TPM, draws a nonce and a secret, and wraps the secret with
   `TPM2_MakeCredential` for that endorsement key and attestation key name. It
   sends the nonce and credential, and keeps the identity they were made for.
3. The worker answers with the secret from `TPM2_ActivateCredential`, a
   `TPM2_Quote` of PCRs 0, 2, 4, 7, 8, 9, 10, 12, 14 and 15 over the nonce, the
   PCR values, its IMA log (`ima-ng`, SHA-256), the service and signing keys and the CA
   certificate that issued its endorsement certificate. That intermediate
   differs between machines.

The buyer accepts only if all of these hold:

- The endorsement certificate chains through the supplied intermediate to the
  pinned Nuvoton `NPCTxxx ECC521 RootCA`, and all three are valid now.
- The returned secret matches, and the quote is signed by the attestation key,
  carries the nonce, selects exactly those PCRs and covers the sent values.
- PCRs 0, 2, 4, 7, 8, 9 and 14 (firmware, boot loader, kernel, command line,
  machine-owner keys) equal the reference. The reference must hold all of
  them; PCR 9 covers the initrd the sealed service starts from, and may not be
  all zeros.
- Replaying the log reproduces PCR 10 (files read) and PCR 12 (programs
  executed); each entry's hash matches its digest and path. PCR 12 is not
  empty. The log may run past the quote: nothing signs those later entries, so
  they are not counted as verified, and can only cause a refusal.
- Every entry is an allowed (path, digest, executed) triple of the reference,
  where `executed` is `true` for PCR 12 and `false` for PCR 10. A file listed
  only as read is refused when executed, and one listed only as executed is
  refused when read; a file used both ways is listed twice. The exception is
  reads (never executions) of paths matching its data patterns (`*`, `?`). Nothing
  under `/run/sealed-code/`, where the sealed service's code is unpacked, is
  excused by a pattern.
- No entry is a measurement violation.
- PCR 15 holds exactly one measurement, that of the two public keys.

A log over 8 MiB or 50,000 entries, or an oversized field, is refused unread. So
is a log whose paths take too many steps to match against the data patterns.

**When the measurement was made is not proven.** A quote shows what PCR 15 held,
not who extended it or when. "The key was generated and measured at boot by the
sealed service" holds only if the image behind the reference guarantees all of:

- the sealed service starts from the initrd, which PCR 9 measures, so the
  reference pins its code;
- it generates both key pairs and extends PCR 15 with their hash, finding it
  empty, before anything else on the machine could, including before any login;
- if it does not come up, the machine reboots, so nothing can run in its place
  and extend PCR 15 first. That setting has to be part of the initrd too.

The verifier checks none of this. A buyer who accepts a reference accepts it
for that image.

The **reference** (boot PCR values, allowed entries, data patterns, and the
chips it is for) is the checker's own choice, and is never taken from the pool
or the worker. A buyer's are `colonyPoolSealedSparks` in its node
configuration (the CLI reads them from the file `buyer.colonyPoolSealedSparksFile`
names); a pool's are the JSON list in the file
`COLONY_POOL_SEALED_SPARKS`; both add to the records Antseed publishes in
`packages/node/src/colony-pool/approved-spark-boots.ts`
(`APPROVED_SPARK_BOOTS`).

**The chips are required.** A TPM certificate shows a genuine Nuvoton TPM, not
which computer it is in: an owner can write a good boot's public values into a
TPM module of their own and record any key they like. So each reference lists
`chips`, the SHA-256 of the endorsement certificate (DER) of every TPM it is
for (`platformChipId`, or `openssl x509 -inform der -noout -fingerprint
-sha256`, lowercase without colons), and evidence from any other chip is
refused. Listing a chip says the checker knows it is soldered into a Spark.

**No record is published yet.** The file is empty until real records exist, so
with no configuration a pool admits no sealed Spark and a buyer encrypts to
none. A CLI buyer, the desktop's included, adds its own with
`buyer.colonyPoolSealedSparksFile` in the config it loads.

**A reference for two Sparks** describes the head, which alone answers buyers,
and rests on the head's measured code to check the second machine. It is sound
only for an image whose head also pins the second machine's chip, as
spark-seal's does: one that accepts any TPM of the maker would hand the
inter-machine secret to an owner's own module.

### Recording a reference again

`files` entries used to be `[path, digest]`. The verifier now refuses a
reference that holds one, and the old entries cannot be converted: they do not
say what was executed, and setting the flag by guesswork, or listing both
values, would allow what was never approved.

Take `imaLog` from a boot of the image that you trust, never from a worker you
are about to judge with the result. Each line reads
`<pcr> <template hash> ima-ng <digest> <path>`, and gives
`[path, digest, executed]`:

- `path` is everything after the digest, spaces included;
- `digest` is the `algorithm:hex` field, unchanged;
- `executed` is `true` when `<pcr>` is 12 and `false` when it is 10.

Keep a pair listed under both registers as two entries. Keep only the pairs
your old reference listed, unless you mean to approve more. `bootPcrs` and
`dataPaths` do not change. An earlier verifier ignores the third element, so
the new reference can be in place before the upgrade.

What this does not cover:

- The certificate shows a genuine Nuvoton TPM, not which machine it is in:
  that rests on the reference's `chips`.
- A violation extends the PCR with a constant, so the TPM covers neither its
  path nor its digest, and the worker could relabel it as any file. All are
  therefore rejected. An ordinary Linux system records some (system journal,
  `utmp`, engine logs), so the sealed image has to be built to record none.
- Data paths are not checked, nor are physical attacks on memory or device
  firmware routes into it. Nothing here attests the model or the answers.
- The log shows what was loaded, not later changes to a running process: the
  image the reference describes has to lock those out itself.
- Certificate revocation is not checked.

### Relaying to a sealed service

`antseed-pool-worker --sealed-service <host:port>` puts the worker in front of
a sealed service ([spark-seal](https://github.com/Antseed/spark-seal),
`two-spark/`) that holds the service key. Every request the worker sends it
names the version of its JSON-lines protocol (`"v": 3`); a service of another
version answers `unsupported_version` and the worker says both must be updated
together. There is no other reference worker:

- the worker reads the service key on each connection and certifies it, with
  its own identity, as its encryption key, and passes the service's TPM
  identity and its answers to challenges on unread;
- it passes an admitted request's envelope on unopened, and relays the sealed
  answer. It reads only the clear fields. It can open neither;
- it serves free and paid requests. It checks a paid one's channel and payment
  as above, and takes what the answer used from the service's
  [usage receipt](#usage-receipts);
- when a request fails or is cancelled and the service is unreachable, not serving or has a
  new key (it rebooted), the worker leaves the pool and rejoins once it serves.
  What it tells the pool of a failure is a fixed message, never the service's;
- the address must be on the worker's machine (`localhost`, `127.0.0.0/8` or
  `[::1]`). The service's key answer is not authenticated and the worker
  certifies whatever it says, so it is never read over a network. A worker on
  another machine reaches the service through an authenticated tunnel:
  `ssh -L 8898:127.0.0.1:8898 <user>@<head>`, then
  `--sealed-service 127.0.0.1:8898`. This keeps out whoever is on the network
  between them. It does not stop another program on either machine, or whoever
  administers the service's machine, from answering with a key of its own;
- it joins only while the service says it is serving, and retries until then.
  When the pool gives up on a check for a service that has not passed one yet,
  the worker rejoins to be checked again, backing off from 1 to 60 seconds. Any
  other failed join check is not repeated until the worker reconnects, as for
  any worker;
- `--services` takes plain names: the sealed service picks its own model.

The identity key, pool connection and payments stay with the worker, outside
the measured machine. The service cannot check a buyer's signature, so it
answers whoever can reach it; only the request's sender can open the answer.

The relay adds no trust: a worker that certifies a key of its own, or answers a
challenge with another machine's evidence, proves a key other than the one it
certified and is refused by the pool and by every buyer.

## Attribution in SpendingAuth metadata

The buyer appends a worker block after the ABI-encoded metadata (v5). ABI
decoders read the head by offset and ignore trailing bytes, so existing
indexers are unaffected.

```
metadata = abi.encode(v5 fields…) ‖ entries ‖ uint8 count ‖ bytes32 WORKER_TAIL_MAGIC
entry    = address worker (20 bytes) ‖ uint128 cumulativeAmount (16 bytes, big-endian)
WORKER_TAIL_MAGIC = keccak256("antseed:worker-attribution:v1")
```

- At most 8 entries (`MAX_WORKERS_PER_CHANNEL`). A buyer asks the pool
  for a new assignment every 2 minutes (sooner once a certificate or
  attestation stops being usable, or after a hand-back), and rotates its new
  requests across the workers it holds. It encrypts a
  request only for workers the channel can credit: ones it already credits or
  that its outstanding requests may credit, and new ones only while slots are
  left. When the pool assigned none of those, it clears the assignment and
  fails before sending ([Paid before served](#paid-before-served)). Existing
  entries are never dropped, since each must only grow.
- Entries are sorted by worker address, with no duplicates or zero addresses.
- `cumulativeAmount` is the USDC (6 decimals) the buyer has paid on this
  channel for requests that worker served. Each entry only grows, and the sum
  never exceeds the SpendingAuth's `cumulativeAmount`.

## AntseedColonyPool contract

`AntseedColonyPool is AntseedColonyPoolDelegation` (the pool's own copy of
`AntseedSellerDelegation` with an overridable operator fee). It keeps the façade ABI
unchanged, so seller nodes settle through it with no code changes.

On every `settle`, `close` and `topUp` (all `nonReentrant`; the pool has no
pause of its own, `AntseedChannels` has one):

1. Call the parent, which forwards to `AntseedChannels` (which verifies the
   buyer's signature over `keccak256(metadata)`), receives the USDC payout and
   takes the operator fee of the current reward epoch (below). The rest is
   `net`. The pool also reads the points the emissions contract records for
   it in that epoch before and after the call; the difference is the
   settlement's ANTS weight.
2. `delta` = the channel's new cumulative amount minus the last one this
   contract recorded.
3. If `delta` is 0, the call settled nothing new, and `AntseedChannels`
   skips the buyer-signature check on no-op `close`/`topUp` calls, so the
   metadata is not buyer-authenticated there and must not move any worker's
   high-water mark on its own. When the call names the settled amount
   exactly and the channel holds unattributed proceeds (step 6), the contract
   verifies the buyer's signature over `metadata` itself and, if it is valid,
   pays the tail from what the channel holds, as `attributeHeld` would. A
   tail that fails that check, any call below the settled amount, and a
   channel with nothing held move no worker cumulative. Whatever `net` the
   call brought (none, for a no-op) goes to the remainder. Otherwise
   (`delta` > 0) parse the worker block. If it is malformed, attribute
   nothing (never revert: a buyer must not be able to block settlement).
4. For each worker, `workerDelta` = its new cumulative amount minus the
   amount already paid to it on this channel (0 if lower), clamped so the sum
   stays ≤ `delta` plus what the channel holds unattributed (below). The
   worker's recorded amount (`credited` in `workerCredit(channelId, worker)`,
   which also returns the channel's `settled` amount) grows by `workerDelta`,
   not to the signed amount, so attribution a settlement could not cover stays
   owed and is paid first from the next one.
5. Each worker's `workerDelta` is paid from this settlement's `delta` first,
   at `net / delta` per unit, then from what the channel holds, oldest first,
   each part at the net per unit it settled at.
6. This settlement's own unattributed part (and its net) is held for later
   tails; rounding with no unattributed part left goes to the remainder at
   once. While the channel holds anything, an operator of the pool can pay a
   buyer-signed tail from it: it submits a SpendingAuth the buyer signed on the
   channel with `attributeHeld(channelId, cumulativeAmount, metadata, buyerSig)`
   (`attributeHeldFrom(channelsContract, …)` for a Channels contract the
   registry has since replaced). The contract checks the buyer's signature
   itself and pays the tail only from what the channel holds, so the auth's
   amount need not be settleable; it reverts `NothingToClaim` when the tail
   pays nothing more, and `NotOperator` for any other sender. This covers a
   seller that settled an older auth or closed before the latest tail
   arrived, and a channel at the reserve ceiling, where no auth can advance.
   Like `settle`, `close` and `topUp`, it is operator-only because the buyer
   signs the tail: a buyer could sign one that names an address of its own,
   so only tails that passed the seller's checks (above: never lower a worker
   the latest auth credited, only workers whose answers reached the buyer,
   their sum within the amount) are paid. Workers rely on the pool's seller
   to submit held attributions; the seller submits only tails its admission
   accepted (it checks the stored auth's tail again before submitting it).
   What is held stays until a release: once the channel ended, release is
   blocked for `HELD_CLAIM_WINDOW` (7 days), a window `close` starts
   (`HeldReleaseScheduled`); for a channel that ended otherwise (its buyer
   timed it out and withdrew) the first `releaseHeld(channelId)`
   (`releaseHeldFrom(channelsContract, channelId)` for a replaced Channels
   contract) starts it. So a call has one of three outcomes: on an ended
   channel with funds held and no window yet, it schedules the window
   (`HeldReleaseScheduled`) and returns successfully without transferring
   anything; during the window it reverts `HeldStillClaimable(releaseAt)`;
   at or after `releaseAt` it gives what is left to the owner-set
   `remainderRecipient`. Anyone may call it. It reverts `ChannelStillActive`
   for an open channel, and does nothing for a channel with nothing held. A
   caller must not read a successful call as a payout: only the
   `HeldReleased` event says the funds moved. The end of the
   window only makes the rest releasable: `attributeHeld` does not check it,
   so until a release actually happens the operator can still pay a valid
   tail from what is held. `heldReleaseAt(channelId)` reads when release
   becomes possible (0 while the channel is open or its end was not seen
   yet). The
   pool's seller node handles every channel it stops tracking, closed by
   itself or ended otherwise: it submits the buyer's latest auth it holds with
   `attributeHeld` when that pays a worker more than the settlement did,
   starts the window if needed, and releases once it has passed, retrying at
   the release time (kept across restarts), against the Channels contract the
   channel was reserved on. `heldUnattributed(channelId)` reads it
   (`heldUnattributedFrom(channelsContract, channelId)` for a replaced
   Channels contract), and `totalUsdcHeld` keeps it out of `sweepOrphanUsdc`.
   A channel holds at most `MAX_HELD_CHUNKS` (16) chunks at a time, each
   deleted once used up. Settlements share a chunk when made in the same
   reward epoch at the same recorded ANTS weight per channel unit, so drawing
   part of a chunk hands out the weight that part earned. A full queue merges
   instead of releasing: another rate of the newest chunk's epoch joins that
   chunk, and a new epoch's hold first merges the oldest two neighbouring
   chunks of one epoch (weight then averages over the merged chunk). Only when
   all 16 chunks are of different epochs does holding one more give the oldest
   to `remainderRecipient`. The cost of a settlement, a `close` or a release
   never grows with how long a channel stayed open or how often it held and
   used up headroom.
7. Add to each fresh credit's account, for the current epoch of the
   registry's emissions contract, the part of the settlement's ANTS weight in
   the same proportion as its USDC (a settlement that recorded no points adds
   none; reduced points add less). The points are
   `weightedPoolPointsByEpoch(epoch, agentId)` on `AntseedUsageAccounting`,
   for the agent it records the pool's usage under (the same one before and
   after the call, so points the agent earned earlier add nothing), or
   `userSellerPoints(pool, epoch)` on the earlier emissions contracts. A part
   of a held chunk takes weight in proportion to the USDC it pays. Weights, pulled ANTS and claims are
   kept per emissions contract and epoch (epoch N of one emissions contract
   has nothing to do with epoch N of another). Held USDC weighs in the
   epoch it settled in from the start (`epochHeldWeight`, counted in
   `epochTotalWeight`, claimable by nobody), so that epoch's ANTS stay
   reserved for it even once pulled; the weight moves to whoever the USDC is
   later credited to.

The hold is for headroom: a buyer may sign ahead of what it has counted, and
attribute that headroom to a worker only once the worker's answer verifies.
If the pool settled the headroom first, each re-signed auth (one unit higher,
so `AntseedChannels` settles it and checks its signature) pays its worker from
what that settlement holds, however many answers the headroom covers, and
even when it is the channel's last.

Per-channel cursors are keyed by the channels contract address as well as the
channel ID, so a channels contract swapped in through the registry starts
clean. Credited and held USDC always add up to `net`.

The operator fee is fixed per reward epoch (per emissions contract and epoch)
at the pool's first settlement of new spend in it (`EpochFeeFixed`), and applies to that
epoch's USDC settlements and to its ANTS whenever they are pulled
(`epochOperatorFeeBps`). `setOperatorFee` with a higher fee schedules it
(`OperatorFeeIncreaseScheduled`, `pendingOperatorFee()`): it applies to epochs
fixed `FEE_INCREASE_DELAY` (7 days) or more later. A lower fee applies to
epochs fixed from then on. `operatorFeeBps()` returns what a settlement made
now pays. The recipient changes at once and must be a non-zero address.

Emissions are claimed into the contract by anyone with
`claimEpochEmissions(emissions, epochs)`, only for finished epochs (an
epoch's total weight, `epochTotalWeight`, is final once it ends), from the
registry's current emissions contract or one the pool settled under (`emissionsSource`); naming the contract pins
the pull to it if the registry switches while the transaction is pending. A pull transfers nothing out: the operator fee's ANTS are
credited to `operatorFeeRecipient`, and the ANTS of an epoch the pool credited
no USDC in to `remainderRecipient` (both in `antsOwed`, taken with
`claimOwedAnts`), so pulls work while ANTS transfers are still closed. ANTS claims need the pool
to be able to send ANTS (`antsTransferable()`: the token enabled transfers, or
whitelisted the pool); until then they revert with `AntsNotTransferableYet`
and every amount stays recorded. Each worker claims its share of an epoch's ANTS (after
the operator fee) in proportion to its weight. An account's weight in a
finished epoch is not final, though: held USDC that settled in that epoch
keeps its weight there (`epochHeldWeight`), and any later credit from that
hold (`attributeHeld`, a settlement paying a tail from it, `releaseHeld`, or
a hold pushed out past `MAX_HELD_CHUNKS`) moves the weight to the worker or
`remainderRecipient` it credits, even after the epoch's ANTS were pulled and
claimed. The epoch's total and its pulled ANTS do not change, so
nobody else's share shrinks; the account's share grows, and claiming that
epoch again pays the difference (`antsClaimed` records what each account
already took). A reader that shows an account's ANTS per finished epoch must
read them again after such a credit (`UsdcCredited` names the epoch), not
treat them as fixed when the epoch ends. Workers claim USDC with
`claimUsdc()` and ANTS with `claimAnts(emissions, epochs)`;
`claimAntsFor(worker, emissions, epochs)` sends a linked worker's own ANTS to
its payout wallet. Both emit `AntsClaimed(account, to, emissions, epochs,
amount)`. Shares round down, so a fully claimed epoch can leave a few units
of rounding residue in the pool; nothing takes them out.

The pool must own its ERC-8004 agent to be staked and to receive emissions.
The owner mints one for the pool with `registerAgent(agentURI)` (or transfers
one in) and, on the seller-registry stack, binds it with
`registerSeller(agentId)`, which the pool calls itself; ANTS stake for that
agent then makes the pool channel-eligible. On the legacy stack it is staked
with `staking.stakeFor(pool, agentId, amount)`. Settlements during the
emissions cutover add weight to the first rewarded epoch, matching the usage
accounting. On AntseedEmissionsV2, pulling emissions fails (`EmissionsLocked`)
while the pool's seller reward would be locked, leaving the epoch unclaimed
until the unlock policy lets the pool claim it. The buyer decides the split it signs; the contract enforces only
what the buyer signed.

### Payout wallet

A worker's key lives on its machine; its owner's wallet is usually elsewhere.
`setPayout(worker, payout, deadline, signature)` routes the worker's credits
to `payout`. Anyone may submit it; it is authorized only by the worker's
EIP-191 signature over the 32 bytes

```
keccak256(abi.encode(keccak256("antseed-worker-payout/v1"), chainid, pool, worker, payout, payoutNonce[worker], deadline))
```

(`payoutDigest(worker, payout, deadline)` returns the same value). A signer
builds these bytes itself, and only for a pool the network's factory created:
it does not sign what a contract hands it. The nonce increments
on each change, so a link cannot be replayed. Linking also moves what the
worker already earned: its unclaimed USDC, and its ANTS weight (with what it
already claimed) for the current emissions contract's current epoch and the
`MAX_EPOCHS_PER_CLAIM` before it. Other ANTS shares (older epochs, or a
replaced emissions contract's) stay with the worker key: it can claim them itself, or anyone can
send them to the worker's payout wallet with
`claimAntsFor(worker, emissions, epochs)` (which reverts while no payout is linked).
Antseed Colony adds those epochs to its claim, so the owner's Claim pays them too.

Antseed Colony signs this and copies a link code (the Node.js worker prints
one with `--link-payout <wallet> --pool-contract <address>`),
`antseed-link:<base64url JSON {chainId, pool, worker, payout, deadline, signature}>`.
The owner pastes it in the ANTS dashboard (Rewards → Link a Mac), which checks
the chain and that the connected wallet is `payout`, submits `setPayout`, and
from then on shows the pool's USDC and ANTS owed to that wallet with a claim
button (linked pools are saved in `<data dir>/ants-activity/<chain>-colony-pools.json`). The Mac app keeps the signed link until the contract records it or
its deadline passes, so its code can be copied again after a restart, and
shows a wallet under **Payout wallet** only once `payoutOf` returns it;
**Change** (or **Link wallet**, before any link) signs a new link on the
payments page, which shows that wallet as "Pays to". The seller dashboard shows the pool operator each worker's
status, speed, requests and earnings from the pool's ledger
(`<data dir>/colony-pool.db`, or the file `COLONY_POOL_LEDGER_PATH` names,
which the pool records in `<data dir>/colony-pool.ledger-path` for the
dashboard). A worker counts as online there only while the seller's heartbeat
is fresh; after a seller crash, open connections end at its last heartbeat.
