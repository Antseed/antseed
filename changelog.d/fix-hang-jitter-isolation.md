### Fixed

- ant-agent: when a follow-up model call fails after the answer began to stream, the buyer's stream ends with an error at once instead of hanging until the buyer times out.
- CLI: sellers that are down stay in cooldown while other sellers keep answering. Three of them failing together no longer reads as a problem with the buyer's own connection.
- Node and CLI: a request sent to a seller the buyer has little data on moves to the next seller when no answer starts within one to two minutes (two for an answer that is not streamed), where it used to wait for the full request timeout. Image and video requests, and the last seller of a request, keep the full timeout.

### Changed

- Node and CLI: automatic routing finds out sooner that a seller is back after an outage. A seller that failed quickly is tried again with a single request 10 to 60 seconds after its last failure, with a healthy seller behind it, and one answer takes back the failures of the outage.
- Node and CLI: automatic routing ranks a seller lower when its streamed answers often start much later than usual, or when a short answer drips out slowly.
