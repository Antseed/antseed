### Added

- tee-wasm: new package `@antseed/tee-wasm`. A seller's provider logic runs as a Wasm module inside a TEE, which calls the upstream itself and signs a receipt for every request. The package has the enclave runtime, the buyer's session and receipt checks, the Private and Sealed badges, and `TeeWasmProvider` for the seller node.
  - The hardware quotes in the package are simulated. The seller node does not deliver the receipts yet, and no app shows the badges yet.
- protocol: message type `VerificationTeeReceipt` (`0x81`) and the capabilities `verification.tee-receipt.v1` and `transport.enclave-e2e.v1` are reserved for TEE + Wasm sellers.
- antseed-verifier: the `antseed-rd-v2` report data scheme, and `createDcapVerifyQuoteFn`, which checks real Intel TDX quotes for `@antseed/tee-wasm`.
- Node: TEE evidence can carry an optional `wasmBadge`.
