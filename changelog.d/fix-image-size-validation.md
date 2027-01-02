### Fixed

- CLI, Node and web-sdk: A buyer refuses to pay for an image of another size than the request asked for (a `WIDTHxHEIGHT` `size`, matched to the pixel).
  - When every image of an answer has the wrong size, the caller gets an `image_size_mismatch` error that names both sizes. A streamed image is already with the client: it is delivered and not paid for.
  - When only some have the wrong size, the answer is delivered, and the buyer pays for the other images and the reported tokens.
  - For such a request, `b64_json` has to be standard base64: an image in the URL-safe alphabet (`-` and `_`), or with other characters before its size can be read, counts as one of the wrong size.
  - Sizes such as `auto`, linked images, and images that are not a readable PNG, JPEG, WebP or GIF work as before.
  - A seller on an earlier version keeps the refused amount in its running total. After such an answer, the buyer signs no more on that channel than it owes, also after a restart. When the seller insists, the buyer asks it to close the channel, and opens a new one in its place. A deposit of one reserve plus what the old channel spent is enough for that. A channel the seller does not close stays listed, and the request gets an error that says so or goes to another seller.
- CLI: After an answer whose images all have the wrong size, the buyer proxy tries the next seller, unless the request is pinned to one. A streamed or partly wrong answer counts against its seller. The gateway logs a stream whose images all have the wrong size with no tokens and no cost.
- CLI and Node: A seller whose upstream returns only images of another size than requested answers with an `image_size_mismatch` error and charges nothing, instead of delivering and billing them. A stream that already started is delivered, not charged, and counted as failed.
