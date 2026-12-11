---
title: Privacy and verification
slug: /local-ai/privacy
sidebar_label: Privacy and verification
description: How colony pools keep prompts away from the pool seller that relays them, what the Mac app's hardening and Apple's device attestation prove, and where the limits are.
---

# Privacy and verification

A request to a colony pool passes through two parties: the pool seller, which routes it, and the worker machine that answers it. Buyers' clients handle the encryption below automatically; nothing needs setting up.

## The pool seller sees ciphertext

- The buyer asks the pool for its top-ranked workers and checks each one's key certificate, signed by the worker's own address, before using it.
- It encrypts the request for those workers only (P-256 key agreement per worker, AES-256-GCM). The pool can't read the prompt, but it sees the request's metadata (below).
- The worker encrypts its answer under a key only that buyer and that worker share, with an authenticated end marker. The buyer refuses an answer that doesn't open or reports different token usage in the clear than inside the seal, and a successful stream that was cut short before its end marker, and pays only for one that verifies.
- A pool refuses plaintext requests, and buyers never send a pool request in plaintext.

### What the pool seller can see

The prompt and the answer stay encrypted, but the pool sees enough metadata to link requests to a buyer and its payment channel:

- **In the clear in each request:** the model name, whether the answer streams, and the output token limit (`max_tokens` or `max_completion_tokens`) when the request sets one.
- **The buyer and its payment:** the buyer's address and peer ID, its payment channel, the request's signed expiry and the buyer's signature, and the buyer's latest signed payment on that channel, with the amount it attributes to each worker. As the seller, the pool also receives every payment the buyer signs, as any seller does.
- **Routing:** the workers each request is encrypted for, and which one answered.
- **The request and its answer:** the request ID, path and headers, the size of the encrypted request and answer, the answer's HTTP status, when each part of it arrives, and the token counts the worker reports in the clear for billing.

By default each request is encrypted for one worker, so only one Mac can ever read it. A buyer's SDK option `colonyPoolRecipients` (2 or 3) trades that for failover: the pool may then try the next worker in the set without a round trip, but any of them could read the request.

## The operator picks the workers

The encryption keeps prompts from the pool seller, not from the worker it hands them to. The pool's operator chooses which workers get each buyer's requests, and it can run workers of its own. A buyer's client accepts any worker with a valid key certificate for that pool, so an operator that also runs a worker can route prompts to it, and that worker reads them as their intended recipient. Requiring an Apple-verified bound Mac doesn't change this: the operator can enroll its own Mac in its own MDM.

A buyer that doesn't want to trust the operator's choice can restrict which workers it encrypts for. Its client then leaves every other worker out of the pool's assignment, and refuses the assignment when none of the chosen workers is in it.

## Hardened Macs

The Mac app runs as a signed app with the hardened runtime, keeps its decryption and attestation keys in the Secure Enclave bound to the app, refuses debuggers and stops serving when System Integrity Protection is off. Every 5 minutes it signs an attestation of these protections, its code identity and its model files, which the pool passes to buyers.

**A build attests hardened only when its engine is protected too.** The app hands the decrypted prompt to its bundled engine, a separate process, over an owner-only Unix socket with no network port. The app reports hardened only when that engine is signed by the app's team with the hardened runtime and runs in confidential mode (as its execution witness reports), and the app is signed, its keys are bound to it, SIP is on and debuggers are refused. A development build, or one whose engine isn't running confidential, attests not hardened, and the Mac's owner can read prompts in the engine's memory. Hardening is also the app's own report, signed by a key it chose, so pools and buyers show it as a label and never require it.

## Apple-verified Macs

A pool operator can run an MDM server and enroll Macs in it. Apple then attests, about once a week, that the Mac with that serial number has SIP on, in a certificate chain that leads to Apple's Enterprise Attestation root and that names the worker and its keys. The operator binds each enrolled Mac to the worker that runs on it.

For that, device verification is turned on for the Mac (by its owner, or by the operator's MDM profile), and the Mac app then puts the Mac's serial number and hardware UUID in its signed attestation. The app sends them only to the pool it enrolled with, but that pool hands the attestation to buyers with each assignment, so every buyer assigned the worker receives both identifiers, whether or not it asks for Apple verification.

Buyers verify Apple's chain themselves and accept one up to 8 days old. A buyer whose SDK sets `requireAppleVerifiedBoundMacs` only uses workers whose operator-bound Mac Apple attests. A pool with `COLONY_POOL_REQUIRE_DEVICE_ATTESTATION` only routes to them. That means Apple attests the Mac the operator bound to the worker; it doesn't prove that the worker's keys, or its decryption of requests, are on that Mac, so such a worker could still decrypt and serve requests on another machine.

## Limits

- **Not a TEE.** Memory is not encrypted. A kernel exploit or a gap in macOS's enforcement exposes prompts, and so does the engine process today. For hardware-encrypted inference, use [TEE sellers](/docs/verify-tee).
- **Apple vouches for the Mac, not the app.** The owner of an enrolled Mac could run a modified app under the bound worker's key and still present the Mac's attestation. Nor does Apple's attestation show where the worker's keys are: that rests on the operator's binding of the Mac to the worker.
- **Model reports are self-reported.** Pinned models and file hashes catch a wrong revision or drift, not a modified worker.
- **Routing is the operator's.** The operator chooses which workers get work, within the set each buyer signed, and may run some of those workers itself (see [The operator picks the workers](#the-operator-picks-the-workers)).
- **Settlement is the operator's too.** The pool contract splits each payment the pool's seller submits, and only the seller can submit one, so workers depend on it to settle the buyers' latest payments (see [What still takes trust](/docs/local-ai#what-still-takes-trust)).

The [colony pool specification](https://github.com/Antseed/antseed/blob/main/docs/protocol/colony-pool.md) has the exact key schedule, attestation format and checks.
