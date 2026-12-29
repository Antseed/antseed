### Fixed

- api-adapter: Usage that reports `input_tokens` with `prompt_tokens_details.cached_tokens` reads the cached tokens as part of the input, as in every other OpenAI shape, so they are no longer added on top of it. The verifier's reader of signed usage reads it the same way.
  - Mixed versions keep working: a seller bills the lower, corrected count, which an older buyer accepts, and a buyer judges an older seller's charge for such an answer by the older count, so it is not refused with HTTP 402 once the overdraft window is used up.
  - Verifier evidence stored before the change, with the cached tokens added, still validates and can be submitted. The audit rules move to verifier compat 6.
