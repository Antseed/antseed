### Fixed

- ant-agent: when a follow-up model call fails after the answer began to stream, the buyer's stream ends with an error at once instead of hanging until the buyer times out.
- CLI: sellers that are down stay in cooldown when another seller answers in between. Three of them failing no longer reads as a problem with the buyer's own connection then.
- Node and CLI: a streamed request sent to a seller the buyer has little data on moves to the next seller when no answer starts within one to two minutes, where it used to wait for the full request timeout. That includes the first stream of a model from a seller that only answered other models. Requests without a stream, image and video requests, and the last seller of a request keep the full timeout, except when a seller is tried again early after an outage (below).
- CLI: a payment channel opened for a single request, such as a video, no longer counts as an open channel when automatic routing chooses a seller.

### Changed

- Node and CLI: automatic routing finds out sooner that a seller is back after an outage. A seller that failed quickly is tried again with a single request 10 to 60 seconds after its last failure, with a healthy seller behind it. It never goes ahead of a seller that is cheaper for the request or of a free one that goes first, nor at all under a route for the model or a sort by trust or latency. It is not tried early either when it is at its concurrency limit, has no open payment channel with room left, fails for other reasons too, or would get no traffic if it were up. That request, with or without a stream, moves on when no answer comes within the time allowed for the seller that would have gone first; a seller that usually takes much longer is not tried early. The early request pays on the open channel only: when the seller needs a new payment reserve, it moves on to the usual seller too. One answer takes back the outage's failures for that model.
- Node and CLI: automatic routing ranks a seller lower when a short answer drips out slowly, until a few short answers come quickly again.
