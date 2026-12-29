### Fixed

- ant-agent: when a follow-up model call fails after the answer began to stream, the buyer's stream ends with an error at once instead of hanging until the buyer times out.
- CLI: sellers that are down stay in cooldown when another seller answers in between. Three of them failing no longer reads as a problem with the buyer's own connection then.
- Node and CLI: a streamed request sent to a seller the buyer has little data on moves to the next seller when no answer starts within one to two minutes, where it used to wait for the full request timeout. Requests without a stream, image and video requests, and the last seller of a request keep the full timeout.

### Changed

- Node and CLI: automatic routing finds out sooner that a seller is back after an outage. A seller that failed quickly is tried again with a single request 10 to 60 seconds after its last failure, with a healthy seller behind it. One answer takes back the outage's failures for that model.
- Node and CLI: automatic routing ranks a seller lower when a short answer drips out slowly.
