### Fixed

- Node and CLI: a streamed request sent to a seller the buyer has little data on moves to the next seller when no answer starts within one to two minutes, where it used to wait for the full request timeout. That includes the first stream of a model from a seller that only answered other models. Requests without a stream, image and video requests, and the last seller of a request keep the full timeout.
