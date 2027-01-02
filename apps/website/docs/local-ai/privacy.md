---
title: Privacy and verification
slug: /local-ai/privacy
sidebar_label: Privacy and verification
description: How colony pools keep prompts away from the pool seller that relays them, what a buyer verifies about a worker's machine before it encrypts, and where the limits are.
---

# Privacy and verification

A request to a colony pool passes through two parties: the pool seller, which routes it, and the worker machine that answers it. Buyers' clients handle the checks and encryption below.

## The proof

A buyer encrypts nothing to a worker until it has verified, itself, the proof of the worker's machine. For a sealed Spark the proof shows the decryption key is held by the locked machine; [a Mac's proof](#limits) does not show where the key is. The buyer sends the worker a fresh challenge through the pool, and checks the answer against reference values it has: published by Antseed in `@antseed/sealed-boots`, or set in its own configuration (`colonyPoolSealedSparks` in the SDK, `buyer.colonyPoolSealedSparksFile` in the CLI's config). The pool makes the same check, with its own references, before a worker joins. Neither trusts the other's result, and a worker's report about itself counts for nothing.

Two kinds of machine can pass, and they don't prove the same:

- A [sealed DGX Spark](/docs/local-ai/worker). Its TPM shows that the machine booted and ran only what the reference allows, on a chip the reference names, and that it recorded the worker's keys at boot. Antseed publishes references in the `@antseed/sealed-boots` package, which the CLI and the pool plugin load; an SDK buyer passes them as `colonyPoolSealedSparks`. A reference covers only the chips it names, so any other Spark passes only where you configure one.
- A [Mac](#macs).

## Macs

A Mac passes with Apple's device attestation, showing System Integrity Protection on and Full Security boot for a Mac enrolled in the pool operator's MDM, together with the app's report that it is hardened. Both are required, and buyers check both.

This proves a Mac and its security state. It does not prove which app runs there, or that the keys a buyer encrypts to are on that Mac: the hardening report is signed by a key the app chose. Someone with any enrolled Mac, running a modified program elsewhere, could pass and read the prompts sent to it. If that matters to you, restrict which workers you encrypt for, or don't use Macs.

## The pool seller sees ciphertext

- The buyer asks the pool for its top-ranked workers and checks each one's key certificate, signed by the worker's own address, and its proof before using it.
- It encrypts the request for those workers only (P-256 key agreement per worker, AES-256-GCM). The pool can't read the prompt, but it sees the request's metadata (below).
- The answer is encrypted under a key only that buyer and that worker's machine share, with an authenticated end marker. The buyer refuses an answer that doesn't open or reports different token usage in the clear than inside the seal, and a successful stream that was cut short before its end marker, and pays only for one that verifies. A sealed Spark's answer must also carry a usage receipt signed by the proven machine.
- A pool refuses plaintext requests, and buyers never send a pool request in plaintext.

### What the pool seller can see

The prompt and the answer stay encrypted, but the pool sees enough metadata to link requests to a buyer:

- **In the clear in each request:** the model name, whether the answer streams, and the output token limit (`max_tokens` or `max_completion_tokens`) when the request sets one.
- **The buyer and its payment:** the buyer's address and peer ID, its payment channel, the request's signed expiry and the buyer's signature, and the buyer's latest signed payment on that channel.
- **Routing:** the workers each request is encrypted for, and which one answered.
- **The request and its answer:** the request ID, path and headers, the size of the encrypted request and answer, the answer's HTTP status, when each part of it arrives, and the token counts reported in the clear.

By default each request is encrypted for one worker. A buyer's SDK option `colonyPoolRecipients` (2 or 3) trades that for failover: the pool may then try the next worker in the set without a round trip, but any of them could read the request.

## The operator picks the workers

The pool's operator chooses which workers get each buyer's requests, and it can run workers of its own. Its own worker passes only with the same proof as any other. A buyer can also restrict which workers it encrypts for.

## Limits

- **A Mac's proof is the weaker one.** See [Macs](#macs).
- **Only as good as the reference.** A sealed Spark's proof shows that a machine matches the reference values. Whether the image they describe really locks the machine's owner out is for whoever publishes or configures them. Choose references from someone you trust.
- **Not an audit.** The sealed service is an experimental prototype with no outside review. Physical attacks on memory or the TPM, and device firmware routes into memory, are not covered.
- **It doesn't attest the model or the answers.** Pinned model names are the worker's own report.
- **Routing is the operator's.** The operator chooses which workers get work, within the set each buyer signed.

The [colony pool specification](https://github.com/Antseed/antseed/blob/main/docs/protocol/colony-pool.md) has the exact key schedule and checks.
