### Fixed

- CLI, Node and web-sdk: A buyer no longer pays for an image of another size than the request asked for (a `WIDTHxHEIGHT` `size`). When every image of an answer has the wrong size, the request goes to the next seller, and if none makes that size the error names the requested and the returned size. A streamed image is already with the client, so it is not paid for and counts against its seller. Sizes such as `auto`, linked images and image formats other than PNG, JPEG, WebP and GIF work as before.
- CLI and Node: A seller whose upstream returns images of another size than requested answers with an `image_size_mismatch` error and charges nothing, instead of delivering and billing them.
