---
title: Model verification for providers
sidebar_label: For providers
slug: /verify/providers
description: How your services are audited, what the results do to your reputation and ANTS rewards, and what to do if you get a DIFF or a billing FAULT.
---

# Model verification for providers

Auditors regularly check that your services serve the models they advertise and bill them correctly. You don't need to sign up or install anything. This page covers what gets audited, what a result does to you, and how to fix a DIFF or a billing FAULT. For the basics, see the [overview](/docs/verify/overview).

## What gets audited

Every epoch, each model on the audit list is tested on every seller that offers it. `antseed verifier models` prints the list. An audit is between 100 and 500 short questions, the same set for every seller of the model in that epoch, sent ten to a request as normal paid requests, so you get paid for them like any other traffic. Only the wording of the prompt around the questions changes from request to request.

Before the questions, the auditor sends [a few short requests](/docs/verify/audits#tokenizer-pre-check) and compares the input tokens you sign for them with the model's own count. So when you list an audited model, pass the buyer's input to that model as it is. Input that changes with the message, such as retrieved documents, a skill or an agent's notes, makes your counts differ from the model's, and the billing result can be `FAULT`. The auditor also sends [one long text](/docs/verify/audits#input-overhead-check) and compares the total input tokens you sign for it, cache reads and writes included, with the model's own count. A chat template is fine: the line is 1% of the model's count plus 160 tokens. A system prompt or other input of your own that you add to every request and bill is input the buyer never sent. An audit flags it when both of the auditor's two asks return readable signed input counts, neither is within that line, at least one is above it, and other sellers of the model decisively back the model's count (treating any unread, failed, or late witness as a missing vote that prevents a decision only if missing votes could overturn the tally); the flag becomes a confirmed on-chain billing `FAULT` only when a second auditor's own check flags it too ([how the check decides](/docs/verify/audits#input-overhead-check)). If you add a prompt, retrieval, skills or an agent, offer that as a service under its own name, not under the audited model's name.

The auditor also sends [one request under a small reply limit](/docs/verify/audits#cap-check). Pass the buyer's `max_tokens` to the model, and bill the output tokens it wrote. This check is recorded only for now: it is shown in the evidence and decides no verdict. Reasoning you bill outside the limit is fine when your answer reports it as reasoning tokens. The auditor also asks you to [repeat a short and a long text](/docs/verify/audits#echo-check) and compares the output tokens you bill with the model's. A constant you add to every reply is fine, and billing that grows faster than the model's output can give a billing `FAULT`. So can a large fixed amount added to every reply, more than 20 tokens above what the model's other sellers add. Then the auditor asks for [sequences of symbols drawn at random](/docs/verify/audits#randomness-check-flips) and compares them with the genuine model's. This check is recorded only for now: it is shown in the evidence and decides no verdict. Once it counts, a service that is clearly not random the way the model is can get `DIFF`.

After that, the auditor runs [an agent conversation](/docs/verify/audits#billing-check) of 23 short calls in the API you advertise for the model (Anthropic Messages, OpenAI Responses or Chat Completions), with cache breakpoints or a prompt cache key where that API has them. It compares the input and output you sign on every call with the model's own counts, and the cache reads you report with what a cache can hold. Report your usage as your upstream does: a prompt cache is fine and is shown in the report, and no cache at all is fine too. Billing more than was sent and delivered, or a cache read past a change in the prompt or on a first call behind a fresh prefix, can give a billing `FAULT`. A fixed prompt of your own that your upstream caches is not a fake cache read, but billing it as input on an audited model's name still is input the buyer never sent.

Auditors also compare the price you advertise with the model's [reference price](/docs/verify/audits#price-limit), the most any OpenRouter provider charges for it. When a model made up more than 20% of your settled volume in the last epoch, and at least $500, a price above 1.2 times the reference can give a billing `FAULT`. This check sends no requests. There is no price limit on being audited unless an auditor sets one, and a service such an auditor skips gets no model result from it.

## What a result does to you

**SAME** raises your ANTS points by 2% for each verified service, up to +20%, as long as you have no live DIFF or billing FAULT.

**DIFF** does two things:

- That service keeps only 10% of its reputation, so buyers' automatic routing stops sending requests to it. Your overall trust score is scaled like your points (below), so you rank a little lower for your other models too.
- Your ANTS points go down on every settlement, whatever model it was for, because rewards count all your services together. One DIFF service costs 4%, two cost 16%, three 36%, four 64%. From five on you earn no points at all.

A DIFF also turns the SAME bonus off, so 6 SAME services and 1 DIFF give you 96% of your usual points.

**A billing FAULT** costs 10% of your points for billing too much input, and 50% for billing too much output, counting input with another tokenizer, impossible cache use or an excessive price. A service with several faults counts the highest, and the cuts of your services add up. While a FAULT is live you get no bonus at all. It never counts as a DIFF, so the service keeps its own reputation, but your overall trust score drops with your points.

Your buyers' points and your pool's staker rewards move with yours, so a DIFF or a FAULT also costs the buyers and stakers who chose you.

**Full TEE**, once two auditors confirm your attestation, raises your points by 25%.

**UNDETERMINED** costs no points. From one auditor it changes nothing. Once two auditors report it for a service, it replaces that service's SAME and turns your SAME bonus off while it counts, and it never lifts a DIFF. It usually means your service returned errors, timed out or sent empty answers during the audit. If your answers to the questions match, the model result is SAME, whatever the billing tests say ([how the verdicts are formed](/docs/verify/audits#one-audit)).

A DIFF or a FAULT never affects your USDC: you are still paid for what you served. These are the contracts' default settings. The effects on points and the overall trust score apply once the points policy is switched on, and the contract owner can change them.

## Check your results

[Antscan](https://antscan.co/view/verifications) shows your SAME and DIFF services and links each result to the audit behind it. The audit evidence on IPFS has every question, your answers and the statistics, so you can see exactly which answers didn't match.

## Check yourself first

You can run the question check against your own endpoint at any time, for example before you switch upstreams or change a model mapping:

```bash
antseed verifier check <model> --base-url <your endpoint> --api-key-env VERIFY_API_KEY
```

It prints `SAME`, `DIFF` or `UNDETERMINED`. It asks the questions of the latest published audit for that model, ten to a request, and you pay for them: 10 to 50 short requests for a set of 100 to 500 questions, plus a few first to find how your endpoint turns off thinking. It does not run the token-count pre-check, so a `SAME` here does not show how your signed input tokens compare with the model's. See the [CLI reference](/docs/commands) for the options.

## If you get a DIFF

A DIFF means two auditors, each with its own audit, found that your service answers differently from the genuine model. Start with the upstream:

- Is the upstream serving the exact model you advertise, and not a smaller, distilled or heavily quantized version?
- Does your model ID map to the right upstream model?
- Does the upstream or an aggregator fall back to another model under load or on errors?

Once it's fixed, run `antseed verifier check` against your endpoint to confirm. A DIFF counts for the epoch it was given in and the next one. You aren't audited again in that next epoch, and after it the DIFF has expired and the next SAME counts from one auditor. Replacing a DIFF before it expires takes SAME results from two auditors. If you can't fix it, stop offering the model under that name.

## If you get a billing FAULT

A FAULT means two auditors found the same billing problem, and the evidence names the check:

- **Input overbilling:** check that nothing on your side adds a prompt or other input of its own to the buyer's request.
- **Output overbilling:** check that the output you bill is what the model wrote.
- **Impossible cache use:** check that the usage you report is what your upstream reported, cache reads included.
- **Tokenizer mismatch:** check that you serve the advertised model, and pass its input token counts on unchanged.
- **Excessive price:** lower the price toward the model's reference price.

You are audited again in the next epoch. The FAULT is lifted once two auditors report CLEAN, or when it expires after that epoch, unless it is confirmed again.

If you think the result is wrong, the evidence is public. Rerun the same audit with `antseed verifier check --audit <ipfs://cid>` and raise it with the team, together with your output.
