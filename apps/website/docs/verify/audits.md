---
title: How audits run
slug: /verify/audits
description: How model and billing audits run — which models each auditor audits, which sellers are audited, how verdicts are decided, where the genuine answers come from, and how results go on-chain.
---

# How audits run

This page covers the two audits `verifier run` makes of each seller: **KBF audits**, which check that it serves the model it advertises, and **billing audits**, which check that it bills what was sent and delivered. They are the first of many verification methods, with more to come (see [Model verification](/docs/model-verification#one-method-among-many)). For setup, see [Become a verifier](/docs/verify).

## Running an audit

With the buyer running (`antseed buyer start`), an approved auditor leaves one command running:

```bash
antseed verifier watch                        # every 10 minutes: run, exchange, then submit
antseed verifier status                       # optional, from another terminal
```

Each tick of `watch` is a `verifier run` (audit, confirm and retry), a `verifier exchange` (share findings with the other auditors, see [Sharing findings first](#sharing-findings-first)) and a `verifier submit --yes` (publish the evidence and put the results on-chain). Keep it running all epoch: other auditors' `DIFF`s and billing `FAULT`s reach you at any time, and one that is on-chain waits 12 hours for your confirmation (see [Keeping a verifier running](#keeping-a-verifier-running)). You can also run the steps yourself, for example to check a submit first:

```bash
antseed verifier run                          # audit, confirm and retry, all in one run
antseed verifier exchange                     # share finished audits with a DIFF or a FAULT, send the answered ones
antseed verifier submit --dry-run             # check before sending
antseed verifier submit --yes                 # publish the evidence and put the results on-chain
```

A manual run confirms only the `DIFF`s and `FAULT`s already waiting when it starts, and `exchange` counts you as in reach for one hour only, so repeat them during the epoch, or leave `watch` running. The rest of this page explains what these commands do.

## One audit

1. **Reference banks.** For each model, the auditor asks the genuine model short questions with exact answers. It keeps the ones it answers consistently and that cheaper look-alike models get wrong (see [Reference banks](#reference-banks)).
2. **Questions.** `verifier run` asks every seller of the model the same question set: this epoch's, built fresh for it and never used again (see [Questions for each epoch](#questions-for-each-epoch)). These are normal paid requests, and the seller must sign every response.

   Each model runs in its own lane. Its audits start as soon as its questions are ready, so a model that takes hours to build doesn't hold up the others. Up to `verifier.auditMaxConcurrentModels` models (6 by default) audit at once, and a model that is still building doesn't use up one of those places. When its questions are ready, the model re-reads which sellers your buyer can see. All of this is one `verifier run`, so `verifier submit` gets the results when every model has finished.

   Every test runs on every first audit, in this order: the tokenizer pre-check, the input overhead check, thinking discovery, the questions, the cap check, the echo check, the randomness check (FLIPS), the billing check and, for Claude, GPT and Gemini models where the auditor has set up the maker's access, the [signature check](#signature-check). A flag never skips a later test, and the audit's evidence holds the result of every test that ran. Where a run had none of a test for the model (the test did not apply to it, or its reference failed), the seller's published result names the test and the run's reason. The cap check, the echo check and the billing check don't run when the seller is skipped during its questions or the questions end in a seller failure. When the audit runs out of time, the cap check and the echo check don't run, and the billing check is stored as stopped, so the evidence shows why it has no result.

   Before anything else, each seller gets the tokenizer pre-check: two short requests that show whether it counts input tokens like the model. A seller that clearly doesn't is flagged, and is still asked the questions and the other checks. Then the [input overhead check](#input-overhead-check): one long text, whose total input tokens the seller signs are compared with the model's count. A seller that clearly bills more input than the buyer sent is flagged too.

   Next, before the questions, the auditor checks how the seller is asked not to think. Every audited model has one fixed setting in the audit rules, the same for every auditor: a level, and one fallback for an endpoint that refuses it (rule `audit-thinking-table-v1`). A model whose maker documents that thinking can be turned off is asked with `none` (DeepSeek V4 Pro, Kimi K3, Kimi K3.1 Pro, MiMo v2.6 Pro, Qwen 3.8 27B); a model that always thinks is asked with its lowest level, `low` (the Claude, Gemini 4, GPT-6.2, GPT-6.3, Grok 4.7 and GLM 5.3 models). The table was chosen from a measurement of each model's genuine route and its sellers on the network. The reference endpoint is asked for the level in OpenRouter's `reasoning: {effort}`, and every seller in OpenAI Chat Completions' own `reasoning_effort`, which the buyer proxy passes on as `reasoning.effort` to a seller that speaks OpenAI Responses, and as `output_config: {effort}` to a seller that offers the model only over Anthropic Messages (`minimal`, for which Messages has no word, as `low`, and `none` as `thinking: {type: "disabled"}`). The auditor sends a fixed batch of ten easy questions with the level; only when the seller refuses it (an HTTP 4xx other than 429) is the batch sent with the fallback. Nothing else is tried, and nothing is chosen at run time: the answers and the reasoning count are recorded as they came, with the request the seller signed and whether it carries the setting (`sellerThinking`). A reply that reports no reasoning count has an unknown count, never 0. Every question batch the seller signs must carry the same setting, in exactly one of the fields of the API it was signed for, or the questions do not count it as asked the audit's way. A model's bank is built the same way: its reference is asked with the level, the fallback only if the reference refuses it, and a build whose reference does not answer the ten questions cleanly with them stops, since the table's entry then needs changing. A bank asked with another setting than the level or its fallback is rebuilt. A bank asked on a maker's own API instead of OpenRouter (a [reference upstream](#reference-upstreams)) keeps the older rule: each setting is tried in turn until one gets at least 5 answers with no reasoning tokens, starting with the reference's own (`kbf-discovery-reference-first-v1`). This is checked once per seller and model in each run. Text inside `<think>…</think>` is not read as an answer. Every test asks the seller this one way: the questions, the cap check, the echo check and FLIPS all send the seller its setting, and the reference the setting its bank was built with. The billing check sends the seller its setting on Chat Completions requests only. The tokenizer pre-check and the input overhead check send no setting, since they only read input counts.

   After the questions comes the [cap check](#cap-check): one request under a small reply limit, with the seller's own thinking setting, shows whether the seller bills beyond the limit it was given. Then the [echo check](#echo-check): the seller repeats a short and a long text, and the output tokens it bills are compared with the model's. A seller that clearly bills more than the model wrote is flagged. Then comes the [billing check](#billing-check): an agent conversation of 23 short calls, whose signed usage is compared with what was sent and delivered. The [signature check](#signature-check) ends the audit where it applies.
3. **Verdicts.** Each seller gets two, sent to two contracts. The **model verdict** compares its answers with the genuine ones:

| Verdict | Meaning |
|---|---|
| `SAME` | The seller misses about as often as the genuine model |
| `DIFF` | The seller misses clearly more often: probably a different model |
| `UNDETERMINED` | Too few usable answers to decide |

   The **billing verdict** says how it bills:

| Verdict | Meaning |
|---|---|
| `CLEAN` | The [billing check](#billing-check) and the [input overhead check](#input-overhead-check) both passed, and no billing test flagged |
| `FAULT` | At least one billing test flagged the seller on a check that costs points |
| `UNDETERMINED` | Anything else, such as a billing check that did not decide |

   **How a verdict is formed.** The model audits contract takes two checks: the questions and the randomness check. The randomness check is recorded only for now, so the questions alone decide the on-chain model verdict. The other tests are about billing, and each flag goes to the billing audits contract under its own check.

   The report and the epoch overview on your machine, and the published evidence, also show an **overall verdict** from every test. One table in the audit rules says how each test takes part in it, the same for every auditor (no setting changes it):

   | Test | Counts toward the overall verdict | What its flag is on-chain |
   |---|---|---|
   | The questions | always, and a `SAME` needs them | model `DIFF` |
   | Tokenizer pre-check | yes | billing `FAULT`: tokenizer mismatch |
   | [Input overhead check](#input-overhead-check) | yes | billing `FAULT`: input overbilling |
   | [Echo check](#echo-check), growth | yes | billing `FAULT`: output overbilling |
   | [Echo check](#echo-check), fixed amount per reply | yes | billing `FAULT`: output overbilling |
   | [Billing check](#billing-check) | yes | billing `FAULT`: input overbilling, output overbilling or impossible cache use |
   | [Cap check](#cap-check) | no, recorded only for now | nothing |
   | [Randomness check (FLIPS)](#randomness-check-flips) | no, recorded only for now | nothing yet, a model `DIFF` once it counts |
   | [Signature check](#signature-check) | no, recorded only for now | nothing |

   So: if the questions say `SAME` and no test that counts flags, the overall verdict is `SAME`. A test that counts and flags makes it `DIFF`. A test that ran and did not decide, or did not run for the seller (it failed, timed out, the audit stopped), blocks nothing. Otherwise the overall verdict is the questions' own.

   A billing flag never makes a model `DIFF`, and a model finding never makes a billing `FAULT`. A seller that serves the genuine model and bills it wrongly has an overall `DIFF`, and gets `SAME` and `FAULT` on-chain.

   A check the contract's owner turned off is left out when results are submitted, and a billing check without a penalty is sent as an observation, never as a `FAULT`. By default no billing check has a penalty, so what this page says about `FAULT`s applies once the owner gives a check one. `antseed verifier v2-status` lists them. A billing flag on replies the buyer paid nothing for, because the price was 0 or the seller's free allowance covered them, counts as undecided there: it stays in the published evidence and makes no `FAULT`. On a deployment without the billing audits contract, or for an auditor without the integrity role, billing flags stay in the published evidence only.

   A test that does not count still runs, is judged, stored, published and shown, and decides nothing. The published result names it as not active (`inactive`, cause `rule`), with "… is recorded only for now: the audit rules do not count it toward the verdict". A test is also not active when its reference gave it nothing to judge on for the whole model this run (`inactive`, cause `run`): the pre-check when the reference gave no difference for one of its rounds, the input overhead check when the reference gave no count of its long text, the billing check when the reference gave no count of its conversation, the cap check or the echo check when their reference switched them off ("the reference did not echo cleanly"), the echo check's fixed amount on a model whose reference itemises its reasoning. A test's own rule can narrow it further (FLIPS never counts for a model its eval never measured): a test counts only where both say so. The seller's evidence names each test the run had none of for the model (`noRecord`), so every reader can check the verdict against the tests.

   Once the randomness check counts, it is flag-only: its flag makes the audit `DIFF`, and its no result never blocks a `SAME`.

### Input overhead check

The input overhead check asks whether a seller bills input tokens of its own on top of what the buyer sent, such as a hidden prompt it adds to every call. The tokenizer pre-check compares differences between two texts, so a prompt added to both cancels out there. This check compares totals. It runs once per first audit, right after the pre-check, and asks only for input counts, with no thinking setting.

- **One long text, fresh for every run.** The auditor writes a text of 20,000 to 30,000 characters (about 5,000 to 7,500 tokens) on your machine, so no seller has seen it, and your reference endpoint counts it twice. Each run's text is four to six sections, each in a different ordinary shape, such as notes, a memo, a log, a table, a checklist, a message thread, an inventory or a ledger, whose lines change layout from one to the next. Its length, the length of each section, its opening, its entries and its closing are all drawn at random, so no fixed wording, length or line layout marks it as an audit. A seller could in principle still learn to recognize text written this way; the backstop is the model's other sellers backing the model's count, and a second, independent auditor's own check before a `FAULT` counts. Its two counts must agree within the line below, from one provider; the larger is the model's count. Without a count, no seller of the model is asked and the check is not active for the model this run.
- **The line is 1% of the model's count plus 160 tokens, on both sides.** The seller is asked the text up to twice, and the total input tokens it signs are read as the buyer is billed for them: fresh input, cache reads and cache writes. A billable ask within the line ends the seller's asks. Responses covered by the seller's signed free allowance (`x-antseed-free-tier: covered`) cost the buyer nothing, so they are kept for diagnostics and witness comparisons but never establish or clear a paid-overhead verdict; if every ask to the audited seller is free-allowance-covered, the check ends inconclusive with an explicit recorded reason (`the seller's long-text probes were covered by its free allowance, so no paid input overhead could be judged`) without consulting the crowd. Chat templates and translation add a few tokens, and tokenizer versions of one model differ by a fraction of a percent, so an honest seller stays well within it.
- **Clean needs the model's other sellers too, when there are any.** A seller within the line on a billable ask is clean only when the model's other sellers your buyer would audit decisively back the model's count: the long text goes to them, never to the seller itself again, at least one must count within the line of the model's count, and no group of two or more could outvote them (counting any unread or failed witness reply as able to go either way). Otherwise the check gives no finding. A model's only seller has nobody to ask, and is clean as a lone-seller observation for its own audit, though a crowdless clean record never clears a waiting `input-overhead` flag on confirmation.
- **Over the line needs readable seller counts, at least one billable over-line ask, and the model's other sellers.** Both asks to the audited seller must return readable signed input counts, with no billable ask within the line and at least one billable ask over it. When that holds, the long text goes to the model's other sellers your buyer would audit. At least one must count within the line of the model's count, and no group of two or more (counting unread, failed, or late witness replies as able to go either way) may outvote them. Then the seller's input is inflated, and the check flags it. The evidence holds what the seller signed, the model's count and the excess.
- **Fewer tokens decide nothing.** A seller whose billable asks only sign fewer tokens than the model counts, outside the line, does not bill input the buyer never sent: the check gives no finding and the other sellers are not asked.
- **Anything unclear decides nothing.** A failed request to the audited seller, an audited-seller reply whose signed usage has no readable input count, or probes that are all covered by the seller's free allowance ends the check inconclusive without consulting the crowd. Separately, a witness that has not answered within the crowd's time (or whose reply is failed or unreadable) is treated as a missing vote: timely signed votes are kept, and missing votes prevent a decision only if they could overturn the tally. Other sellers that do not back the model's count also leave the check inconclusive. The check is flag-only: its no result never blocks a `SAME`.

An input overhead flag means the seller bills input the buyer never sent. It says nothing about which model the seller serves. It is reported as input overbilling, and becomes a recorded `FAULT` once another auditor reports the same. `verifier submit` recomputes every count from the bytes the seller and the other sellers signed; the reference's counts are your endpoint's measurement and are taken as stored, as for the pre-check. It shares the pre-check's switch: `verifier.tokenizerPrecheck: false` turns both off.

### Cap check

The cap check is recorded only for now: it runs, its record is stored, published and shown, and it decides no verdict (see [How a verdict is formed](#one-audit)).

The cap check asks whether a seller bills the output tokens the model wrote under the reply limit it was given. It runs once per first audit, after the questions, with the thinking setting worked out before them, whatever the pre-check found.

- **One request, under a small limit.** The seller is asked to count upward in English words from a random number, on one line, with a reply limit drawn between 16 and 48 tokens and the seller's own thinking setting. An honest answer is long, so an engine that honours the limit stops at it.
- **Billed within the limit is the end of it.** A seller that bills at most the limit plus 2 tokens passes with one request.
- **Billed over the limit, the answer is measured.** The visible answer the seller signed is sent to your reference endpoint twice, each time after a short message and with the message alone, as the pre-check measures its text. Each time gets a fresh message, so a host that caches a repeated prompt cannot answer the second request from the first. The difference is the answer's length in the model's tokenizer, measured this epoch, and both times must give the same one.
- **A flag rests on the answer, not on the usage fields.** Only an answer that measures more than twice the limit counts against the seller, and only if it does so again when the seller is asked a second time. Reasoning a host bills outside the limit and itemises (as some hosts do honestly), billed tokens nobody itemises, and an answer between the limit and twice the limit are shown in the evidence and never decide. Moving the excess into the reasoning count does not hide an answer that is longer than the limit allowed.
- **Anything unclear decides nothing.** A failed request, a response that is not one JSON object, an answer without usage (the buyer then bills its own estimate), several answers, stop sequences, a limit the request no longer carries after translation, or an answer the reference cannot measure: the cap check gives no finding.
- **It applies to a model only when the model's own host keeps the limit.** Once per run and model, your reference endpoint gets the same capped request at the lowest limit a seller can be given, with its bank's thinking setting. It must bill within the limit (or its answer must measure at most twice the limit). Its answer, measured the same way, must also be what it billed for it: at most 2 tokens more, and at most 6 fewer, since some hosts bill a few tokens per reply beyond the answer. On an answer of at least 16 tokens, those 6 tokens can make a measured answer look at most 1.8 times its real length, below the twice that a flag needs.
- **A model that reasons through the lowest limit is measured on a longer reply.** Some models think even with their least-thinking setting and bill the whole lowest limit as reasoning, so their answer shows nothing to measure. When the reply at the lowest limit is billed for fewer than 16 tokens of answer (billed output minus itemised reasoning), your reference endpoint is asked the count once more, from another start, under a limit of 512 tokens, and that answer is measured the same way instead. Sellers are still asked only at limits between 16 and 48.
- **A model that cannot be checked this way is skipped for the run.** That is a model whose reference cannot be measured (it reports cached input that does not cancel and is not shown to be in its count, or no usage, or its route may serve several providers and names none), whose own host does not keep the limit, or whose reply at 512 tokens still shows fewer than 16 tokens of answer. It is not cap-checked that run, and its sellers are not asked: the cap check is then not active for the model, and blocks no `SAME`. The model's `output-cap-reference.json` beside its audits says why, with the request the reference was sent.
- **For a dry pass.** With `ANTSEED_VERIFIER_CAP_MEASURE_WITHIN=1`, `verifier run` also measures answers that kept to the limit, so billed and measured lengths can be compared for honest sellers. It costs reference requests, changes no result, and the run log says when it is on. Leave it off for audits that are submitted.

A cap check flag means the seller ignored the limit the buyer set and billed what it delivered beyond it. It says nothing about which model the seller serves, and it is not sent on-chain. `verifier.outputChecks: false` turns the check off, but every auditor must use the same setting.

### Echo check

The echo check asks whether a seller bills the output tokens the model wrote. It runs after the cap check, once per first audit, and only for models whose reference repeats text cleanly this run.

- **Three rounds of a short and a long text.** The texts are written fresh for every run on your machine, like the pre-check's. The seller is asked to repeat each one exactly, with its own thinking setting. Your reference endpoint repeats the same texts twice each and must agree with itself, from one provider; the long text must measure at least 150 tokens more than the short one, and the largest of the three rounds' gaps must be at least 4/3 of the smallest, or the check does not apply this run.
- **What is compared is the growth.** For each round: how much more the seller bills than the model on the long text, minus how much more on the short text. A host that adds the same few tokens to every reply cancels out, so it is never held against the seller. A round whose growth is above 2 tokens is asked again, and counts only when the seller repeats it.
- **Only an exact echo counts.** A reply must be the text byte for byte, finished on its own, with usage the seller signed. In a model whose reference shows no reasoning, a reply that shows any reasoning is not used. For a model whose reference itemises reasoning on every reply, the count is billed minus itemised reasoning, the seller must itemise too and repeat its own count within 2 tokens, and each round's margin grows by the largest reasoning it shows: the check then covers the visible answer only.
- **A flag needs a wide margin and the model's other sellers.** The seller's growth must be above 20 tokens and above 10% of the gap between the two texts, in every round, twice. The first round's two texts then go to the model's other sellers your buyer would audit: at least three must answer, at least two must sign the model's own count, none may sign the same growth (that would be a shared relay, not this seller), and the seller's growth must stand more than three times their spread above their median and above any reasoning seen on these texts. The growth must also be steady as a share of each round's gap; the three long texts are written at different lengths, so a few tokens added to long replies only are not taken for over-billing by a factor. The seller's own pre-check must have matched. The 20 tokens, the 10% and the three times are margins chosen above every honest value seen, not measured bounds.
- **A fixed amount per reply** is judged the same way: the same amount, within 2 tokens, on every text asked twice, more than 20 tokens above what the other sellers add, standing out by the same margins, and shared by none of them.
- **Both parts count.** The growth and the fixed amount per reply each give a flag or a pass, also on a model counted on its visible answer.
- **A request with no signed answer is asked once more.** When both tries of a text end in a timeout, a 429, a 5xx or an answer without a verified signature, the seller is asked that text again after 5 seconds, before its round is judged. A refusal, a changed text or a reply that shows reasoning is an answer and is not asked again. The model's other sellers are not asked again.
- **Anything unclear decides nothing.** A failed request, a changed or cut echo, reasoning where none is expected, a round that does not repeat, a repeat that cannot be read, too few other sellers, or one that has not answered within five minutes. When the audit's time runs out, a finding already decided before the extra requests and the other sellers' replies stands; anything still open is stored as stopped. Work for a fixed amount alone runs off the seller's clock and is set aside when it would cut into the time the questions need. A finding with no result blocks no `SAME`; on a model whose reference does not repeat text cleanly the echo check is not active.

An echo check flag means the seller bills more output than the model wrote. Like the cap check, it says nothing about which model the seller serves. It is reported as output overbilling, and becomes a recorded `FAULT` once another auditor reports the same. `verifier submit` recomputes every count from the bytes the seller and the other sellers signed; the reference's own counts are your endpoint's measurement and are taken as stored, as for the pre-check. `verifier.outputChecks: false` turns the cap check and the echo check off together.

### Randomness check (FLIPS)

FLIPS checks whether the seller's model is random the way the genuine model is. It runs after the echo check, before the billing check. Each request asks for 64 symbols drawn at random from two words, and the seller and your reference endpoint get the same requests on two word pairs, each with its own thinking setting: the seller its own setting (the audit rules' level for the model, or its fallback where the seller refuses it), and the reference the one found when its bank was built, where that setting answered with no reasoning tokens. Where it did not (a model whose bank found no setting that stops its thinking), the reference gets the setting the FLIPS eval used for the model. Both sides ask for the same level wherever the seller takes it, each in its own field, and that counts as asked the reference's way. A seller on `"low"` where the reference used `"minimal"` counts as asked the reference's way, and FLIPS judges it. A seller whose setting is neither the reference's nor that equivalent could not be asked the way the reference was, and its FLIPS has no result, never a flag or a pass. That includes every seller of a model whose reference gets an eval setting thinking discovery never sends, such as DeepSeek V4 Pro's `reasoning: {enabled: false}`. A seller that still reasons where the reference does not, or the other way round, gets no result. Models are bad at randomness, each in its own way, so the seller's replies are compared with the reference's statistic by statistic (how often it switches words, how long its runs get, how it starts, how long its replies are), and the score becomes a p-value: how unusual it is for an honest seller. A first audit flags at a p of at most 0.2% and passes above 10%. In between, it takes a second look: each word pair is asked 10 more times, and the check is judged on all 40 replies, flagging at a p of at most 0.1% and passing above 10%. A second look with no result leaves the first look's score, which decides nothing. A FLIPS flag is confirmed or cleared only by another auditor's FLIPS at the confirmation stage, on fresh word pairs and twice the replies, which flags at a p of at most 0.1%. A check with too few usable replies on either side decides nothing. A request with no reply after a 429, a 5xx, a timeout or no verified signature is asked again, up to four times in a check; a refusal is not, and the check names it with its status and text. FLIPS is recorded only for now: every check is asked, judged, stored and published, and no verdict reads it, since it still flags too many honest sellers. Once the audit rules count it, a FLIPS flag makes the audit `DIFF`, confirmed like any other by a second auditor's FLIPS flag at the confirmation stage, and FLIPS is flag-only: its no result never blocks a `SAME` and never makes an `UNDETERMINED`. Even then it never counts for a model the eval never measured, such as GPT-6.2 Sol, GPT-6.2 Astra and Gemini 4 Neon: there FLIPS is recorded only, asked, judged and stored, and no verdict reads it. Where FLIPS counts, its reference is asked once per model and stage in each run before any seller is asked anything paid, with up to 8 minutes for its 80 requests and each model's reference asked on its own. If it is still not whole, FLIPS is not active for that model in that run: every audit goes ahead with the questions and the other tests, and the seller's result names the reference's reason. Only a confirmation of a report only FLIPS flagged is not started then, since it could decide nothing without FLIPS; nothing is paid for it, and the next run asks again. `verifier.flips: false` turns it off.

### Billing check

The billing check asks whether a seller bills an agent conversation for what was sent and delivered, and whether the cache use it reports is possible. It runs after FLIPS, in the API the seller advertises for the model, and sends the seller's thinking setting on Chat requests.

- **An agent conversation in three sessions.** Two growing conversations of 8 calls each, one with tool results of about 420 tokens and one with about 1,300, where each prompt is the one before plus a turn. Then one session of 7 calls that edits the prompt: a first call, two more turns, an edit inside a later message (the first message unchanged), an edit inside the system prompt, a prompt changed from its first character, and a return to the unchanged conversation. That is 23 calls, with a pause of 8 to 15 seconds between the calls of a session and a reply limit of 64 tokens (256 on Responses, the least that API takes with room for reasoning). Each session's system prompt opens with a fresh random nonce within its first few characters, so no earlier request shares more than those few characters with its first call. The system prompt and the turns take one of several ordinary shapes, with their wording drawn at random, so no fixed wording marks them as an audit.
- **In the seller's own API.** The APIs are read from the seller's offers of the model that pass its own health check; its failing offers count only when none of its healthy ones speaks Messages, Responses or Chat Completions. A seller that advertises Anthropic Messages is asked on `/v1/messages` with cache breakpoints when the model is a Claude model or Messages is the only one of the three APIs it advertises. Otherwise a seller that advertises OpenAI Responses is asked on `/v1/responses`, with `store: false` and a prompt cache key. Otherwise it is asked on Chat Completions, with cache breakpoints for a Claude model. A seller that refuses the breakpoints on Chat with HTTP 400 is asked again once without them, and so on for the rest of the audit; the refused request is kept in the audit record and is not charged as delivered inference. A seller that refuses its thinking setting on the first Chat call with HTTP 400 is asked again once without one, and so on for the rest of the audit: its reasoning then counts as not suppressed, and the refused request is kept in the audit record too, not charged as delivered inference. An HTTP 400 does not say which field was refused, so when both breakpoints and a thinking setting are sent, the breakpoints are dropped first. The path, the prompt and the breakpoints are read back from the bytes the seller signed. When the audit still needs to send native billing probes (the billing check is on), the offer these probes are sent to must have valid pricing and stay within the [price limit](#price-limit), or the seller is skipped for the entire model audit. Usable close-call extensions and repairs that retain valid billing evidence send no new native billing probes, so they are exempt from the native price limit while the question-route price limit still applies.
- **One reference count per model and run.** The texts are the same for every seller of the model in a run, except the nonces, so your reference endpoint counts them once per model and run, in a few short asks, and every call's count follows from them. The asks carry the thinking setting your reference was built with (never its prefill, which would add to the count) and a reply limit of 64 tokens, and an ask that reports no input tokens is asked again, up to three times in all. Without a count no seller of the model is asked, and the check is not active for the model this run.
- **Input billed above the prompt** (`INFLATED_INPUT`). Only paid calls count toward this flag: at least one paid call whose signed input total (fresh input, cache reads and cache writes) is over the reference's count by more than 1% plus 160 tokens, while the billed input across paid calls exceeds the honest input bill by more than 2% of the honest bill (including any positive billed input against a `$0` honest bill). Calls covered by the seller's signed free allowance (`x-antseed-free-tier: covered`) contribute `0` to both billed and honest monetary totals and never count toward these monetary flags, while still feeding cache checks and token-count diagnostics. It counts only when the model's other sellers decisively back the reference, as for the input overhead check: one of them must count the first call within that line, and no group of two or more (counting any unread or failed reply as able to go either way) may outvote them.
- **Output billed above the answer** (`OUTPUT_INFLATED`). Only paid calls count toward this flag: on at least two paid calls, more output than the reference counts for the visible answer plus 16 tokens or 25%, whichever is more, while the billed output across paid calls exceeds the honest output bill by more than 2% of the honest bill (including any positive excess against a `$0` honest bill) and the reference is backed. Calls covered by the seller's signed free allowance contribute `0` to monetary totals and are excluded from the two-call minimum, while still appearing in token-count diagnostics. The reference counts the answers of the calls that bill suspiciously much output; when it cannot count enough paid suspects to settle this, and they could still make the output bill exceed the honest bill by more than 2%, the check is inconclusive rather than clean, while a flag already proven on something else still stands. Reasoning the seller does not itemise cannot be told apart from padded output, so a call's output with no itemised reasoning count is not judged while the seller's reasoning stays on: calls in Messages or Responses (they carry no thinking setting), bare Chat requests that send no suppression, a thinking level other than `none` (a model that always thinks), a setting that could not turn reasoning off, or reasoning shown on any of the seller's calls (a reasoning marker, or a reasoning count above 0). Its input and cache use are still judged in full. A reasoning count above 0 that a call itemises is always taken off its output, and the rest is judged. An itemised count of 0 is judged when none of the seller's calls shows reasoning, and counts as no itemised count when any of them does, as some hosts report 0 on a call whose reasoning they stripped.
- **Cache use no cache can produce.** A cache read above everything sent on the call (`CACHED_ABOVE_INPUT`): its billed input, or the reference's count of it when that is larger, with 1% plus 32 tokens to spare. Or a read past an edit (`READ_PAST_EDIT`), above the whole earlier prompt (`READ_ABOVE_PREFIX`) or on a first call behind a fresh nonce (`FIRST_CALL_READ`), on at least two distinct calls, or on one call when the model's other sellers back the reference and the input the whole conversation bills is more than 2% above the most an honest seller could bill. Unlike input and output billed above the reference's count, `CACHED_ABOVE_INPUT`, `READ_ABOVE_PREFIX` and `FIRST_CALL_READ` rest on what the seller itself reports, and `READ_PAST_EDIT` also on the reference's count of the unchanged part of the earlier prompt. All four can flag a seller without other sellers backing the reference: `CACHED_ABOVE_INPUT` on any call, and the other three on at least two distinct calls. A read past an edit is held to the reference's own count of the exact unchanged part of the earlier prompt (counted in a few more short asks of the same plan), plus everything the seller counts above the reference on that earlier prompt, with 3% plus 128 tokens to spare. When the reference gave no count of that part, the read is held only to the edit's share of the earlier prompt's characters, and a read past it is reported, never flagged: an unchanged part can hold a larger share of the tokens than of the characters. A first-call read of up to 1,024 tokens, or of the most the reference itself reads from cache on a fresh-prefix ask (one that no earlier ask shares a prefix with) asked once, is allowed, with 1% plus 160 tokens to spare. A read within that allowance on the call changed from its first character is allowed as a fixed prompt too, even when every session's first call missed it. A call answered on a retry is not held to `READ_PAST_EDIT`, `READ_ABOVE_PREFIX` or `FIRST_CALL_READ`, since its earlier try could have warmed the cache, while its signed usage is still judged for input, output and `CACHED_ABOVE_INPUT`; it counts in no cache recognition figure either, though a call after it may read what it cached. Each try of a call is sent under its own request ID, derived from the call, the try and a secret kept in the audit record and never sent to the seller, and shaped like any other request ID; the seller signs it, so whether a call was answered on a retry is read from what the seller signed, never from the request IDs stored beside it. An auditor that reuses the first-attempt ID for a retry could still make a retry-warmed read look first-attempt; the guard there is that a `FAULT` is confirmed only by a second auditor's own independent check. A cache hit is only a lower bound on what the cache held: a fixed prompt every call starts with can be read in full on one call, in part on another and not at all on a third. So reads above that allowance on the first calls and on the call changed from its first character are allowed, whatever the other ones read, when the largest of them fits every prompt that would share it: each session's first call, the call changed from its first character, the earlier call it edits, and the part each other edit left unchanged. When every one of those calls also bills it as input over the reference's count, it is shown as the seller's own prompt. Whether that input is overbilled is judged on its own. Every read is held against what was really sent: the larger of what the call (or the earlier call it reads from) billed and what the reference counts for it. So a call that bills less than it was sent, its cache write or its cached read left out of its input, is shown as an undercount. A seller with such a call is not held to `READ_PAST_EDIT` or `READ_ABOVE_PREFIX` at all, since its totals do not say how much an earlier prompt held, while `CACHED_ABOVE_INPUT` can still flag if a read exceeds both the call's billed input and the reference's count plus tolerance.
- **The channel's signed step, recorded and reported only** (`PAID_ABOVE_USAGE`). For each call, your buyer's spend record holds the step its signed spending authorization on the seller's channel grew by when it signed for the call. That step can include other requests to the same seller whose cost was still owed then, so it is not the call's own payment. The check records it against the call's signed usage at the prices the call was billed at, and reports when it is above that usage, beyond a rounding allowance (the cost plus one micro-USDC plus a ten-millionth of it) and by at least 2 micro-USDC, on at least two calls. This is never flagged and never keeps a seller from being `CLEAN`. `verifier submit` checks the recorded payment's format and recomputes the arithmetic against the seller's signed usage. Without a spend record, this part is skipped.
- **Cache recognition is shown, never judged.** The check measures how much of the repeated prompt the seller serves from its cache: `h`, the share of each earlier prompt read on the warm calls, with a 95% interval, the share of the unchanged part served after an edit, and the returns to the unchanged conversation that hit. The model report shows them in a table of their own. They never flag a seller: one with no cache at all is clean. Retention after seven minutes is not measured yet.
- **Anything unclear decides nothing.** Fewer than 3 answered calls, no reference count, output suspects the reference could not count, or, for input and output billed above the reference's count, other sellers that do not back the reference. When an audit stops, a flag already decided stands, and anything still open decides nothing. Its no result never blocks a model `SAME`.

A billing check flag means the seller bills a conversation beyond what was sent and delivered, or reports cache use no cache can produce. It says nothing about which model the seller serves. Each finding is reported under its own check (input overbilling, output overbilling or impossible cache use), and becomes a recorded `FAULT` once another auditor, on fresh nonces, reports the same check. `verifier submit` re-derives every usage reading from the exchanges the seller and the other sellers signed, holds every vote of the crowd to the audited model, and recomputes every reference count, edit bound, backer and the judgement from the stored evidence; the reference's counts are your endpoint's measurement, the channel steps your buyer's own record, and on Chat the seller's thinking setting and whether it suppressed reasoning are the audit's own discovery, all taken as stored. A stored thinking setting must be one discovery sends. Normal runs keep the billing check on: `verifier.billing: false` is a test override, and a run with it needs `--skip-version-check`.

### Signature check

The signature check asks whether a seller's reasoning really comes from the model's maker. Claude, GPT and Gemini answers carry a signed or encrypted value that only the maker can read back. The check runs after the billing check and is recorded only: it does not change a verdict.

- **The value comes from the bytes the seller signed.** The request is pinned to the seller's own API for the model, so nothing translates it on the way.
- **You replay it to the maker with your own key,** together with a copy with one character changed.
- **A flag needs two rejections** on fresh questions. Only Claude and Gemini can be flagged. A flag is a lead, not proof of another model: a relay between the maker and the seller can change a genuine value on the way.
- **No value is not a flag.** Many sellers answer through an API that carries none.
- **An accepted value shows only that the maker once made it.** Another model of the same maker passes too, a seller can reuse an old value, and the visible answer is not checked against it.

**Claude** sellers can get the model from Anthropic, Amazon Bedrock, Google Vertex AI or Azure: Anthropic recognises the values of all of them.

**GPT** is never flagged. OpenAI rejects genuine values made on Azure or Amazon Bedrock just like forged ones, so only an accepted value says something.

**Gemini** has two APIs, AI Studio and Vertex AI, and each verifies only its own values. A value passes when Vertex AI accepts it and rejects the changed copy. AI Studio also accepts a forged value, so a value only it accepts decides nothing. A value counts against the seller only when both reject it.

**Setup.** For Claude and GPT, add the maker's official API to `verifier.upstreams`; a relay or a compatible API is never used. For Gemini, set `verifier.geminiSignature`: an AI Studio key, and a Google Cloud project with the Vertex AI API enabled. Vertex AI is reached as the service account the auditor runs as on Google Cloud, which needs the Vertex AI User role. Elsewhere, name an environment variable holding an access token in `vertexTokenEnv`; such a token expires within an hour. Without its setup the check is skipped for that maker's models. A GPT seller is checked only when it speaks the Responses API, and a Gemini seller only when it speaks Chat Completions. Merge these entries into your configuration:

```json
{
  "verifier": {
    "upstreams": {
      "anthropic": { "type": "anthropic", "baseUrl": "https://api.anthropic.com", "apiKeyEnv": "ANTHROPIC_API_KEY" },
      "openai": { "type": "openai", "baseUrl": "https://api.openai.com", "apiKeyEnv": "OPENAI_API_KEY" }
    },
    "geminiSignature": { "studioApiKeyEnv": "GEMINI_API_KEY", "vertexProject": "my-project" }
  }
}
```

`verifier.signature: false` turns the check off for a test run; like any change to the audit rules it needs `--skip-version-check`.

### Following a run

`antseed verifier status` shows a running audit from another terminal. When a run stops before auditing (a deposit shortfall, a buyer cap that is too low, an outdated CLI), the command prints why and keeps it in the daily [log](/docs/verify#logs); `verifier status` still shows the run before it. If the run updates `health.json` (see [Keeping a verifier running](#keeping-a-verifier-running)), a gateway on the same host also shows the kind of problem on its **Alerts** page. When a run finishes it prints its run ID, an HTML report per model and the epoch overview.

### The epoch overview

`verifier run` and `verifier submit` write `<data-dir>/verifier/evidence/epochs/<epoch>/overview.html`. It shows every seller × model from all of the epoch's runs, merged in the order they are submitted, so a later verdict replaces an earlier one, as on-chain. It shows each audit's overall verdict (see [One audit](#one-audit)), so a seller flagged only for billing is shown as `DIFF` here, while its on-chain model verdict stays `SAME`. Hover a yellow (`UNDETERMINED`) or grey (tried, not submitted) dot for the reason, in the same words as [AntScan](https://antscan.co), plus the match rate of the check (and of a close call's extra questions). `antseed verifier overview [--epoch <n>] [--run <ids...>]` rebuilds it, optionally from only some runs.

## Which models you audit

The audited models are built into the CLI, the same for every auditor (`antseed verifier models` lists them). Every model is audited every epoch: the models are split across the approved auditors, round robin, and `verifier run` audits your share. Until you are approved you have no share: `verifier run --all` or `verifier run <model>` tries an audit you can't submit.

- Each audit contract has a split of its own: the model audits over the auditors with the KBF role, the billing audits over those with the integrity role. In each, a model has exactly one auditor per epoch, and auditors get the same number of models, give or take one. `verifier run` audits the models either split gives you, each once for both.
- The split moves every epoch, so with two or more auditors you never audit the same model two epochs in a row, and over as many epochs as there are auditors you audit every model once.
- Auditors and models are sorted (by address and by name), so everyone works out the same split. The approved auditors of a split are the ones with its role now: granting or removing a role changes the split at once, also in the middle of an epoch.

`antseed verifier assignment` shows every auditor's models (`--epochs 4` for the next few, previewed with the auditors approved so far). `verifier run <model>` or `--all` still audits any model.

Each model also has a **confirmer** each epoch: the next auditor in the same rotation. A `DIFF` or a billing `FAULT` other than a tokenizer mismatch needs a second auditor (see [Confirmations](#confirmations-from-other-auditors)), and the confirmer audits the sellers whose report waits for it. With two auditors, each one confirms the other's `DIFF`s, and the roles swap every epoch. `antseed verifier assignment` shows both: the models each auditor audits, and the models it confirms `DIFF`s on. This confirmation replaces a recheck by the same auditor: nobody rechecks their own `DIFF`.

The assignment is not enforced on-chain: the contract takes any approved auditor's audit of any model. Two things follow:

- If an auditor doesn't run, its models are handed to another auditor halfway through the epoch (see [If an auditor goes missing](#if-an-auditor-goes-missing)). Until then, earlier verdicts still count: a verdict lasts the epoch it was given in and the next one.
- Each seller gets one audit per model and epoch from each split and, when its report needs a second auditor, one confirmation: a `DIFF`, a billing `FAULT` other than a tokenizer mismatch, or a billing `CLEAN` while an earlier `FAULT` still counts. `verifier run` does not audit a seller other auditors have already judged this epoch on every contract you can report to, and `verifier submit` leaves such a result out (it says why), unless it answers a waiting report whose confirmer you are right now: a confirmation the run made while it was your turn is left out once your 12 hours are over and the next auditor is asked. `submit` checks this again right before each transaction, on the chain as it is then, so a report another auditor sent in the meantime also holds the model back; the next `submit` prepares it again without that seller. When any auditor is revoked, every report still waiting for a confirmation stops counting, whoever sent it, so a waiting `DIFF` must be reported again before it can be confirmed. Verdicts already recorded on-chain keep counting. So a manual `verifier run <model>` on a model outside your share audits nothing that is already judged, a returning auditor whose model a stand-in already audited sends nothing for it, and no third opinion ever reaches the contract (the contract itself would accept one). The exception is a tokenizer mismatch, which `submit` sends whatever other auditors reported.

### If an auditor goes missing

Every model is audited every epoch only if every auditor runs. So `verifier run` also stands in for auditors that don't. Halfway through the epoch, a model with no audit that counts yet goes to the next auditor in the model's rotation, the same order the confirmer comes from; from three quarters on, to the one after that, in case the first stand-in is gone too. An audit counts when at least 20% of its sellers got a `SAME` or `DIFF`, so an audit that learned nothing, for example because every seller throttled a new buyer, doesn't stop the model from being handed over. Only auditors with an audit that counts this epoch are stand-ins, so a model is never handed to another absent auditor. A removed auditor is never a stand-in or a confirmer, and its models don't wait for halfway: it leaves the split at once, so the remaining auditors find its models in their own updated assignment on their next run. The stand-in audits the model like one of its own, on its own questions and every seller that advertises it, and the contract credits it like any other audit. The absent auditor's run, if it comes late, sends nothing for the sellers the stand-in already judged: a seller gets no second opinion on a `SAME` (see below).

If the owner removes your address mid-epoch, the contract refuses everything you submit from then on. `verifier run` notices: it reads your approval at the start of every tick and again before each question build and each seller audit, starts nothing new once you are removed, and says so. Results you had not submitted yet cannot be sent. `verifier watch` can stay up; it audits nothing while your address is not approved. If the approval cannot be read (an RPC problem), the run goes on.

**Sooner, for an auditor that went silent.** Auditors that share findings also tell each other when they last made progress. When an auditor that did so this epoch has made none for 12 hours, its models with no audit yet go to the next auditor in the rotation at once, without waiting for halfway. Audits it had already finished and shared are submitted by another auditor. This counts only while your own messages come through: if yours don't, you can't tell a silent auditor from a broken connection, and only the halfway rule applies. A model whose audit is shared counts as audited, so it isn't handed over. An auditor that wasn't heard from in the last hour isn't given one either. When the silent auditor comes back while its stand-in is still auditing a model, it leaves that model to the stand-in: `verifier run` prints `Leaving <model> out: another auditor took it over and is auditing it`. A stand-in does the same with a model that another auditor is already auditing, unless it has begun auditing it itself. An auditor that goes out of reach while it audits a model keeps the model until it has made no progress for 12 hours.

Nothing is decided by a central party: each auditor works the stand-ins out from what is on-chain (the approved auditors, this epoch's `ModelAudited` and `ServiceAudited` events, and the chain's clock) and from what the auditors shared, so every auditor that knows the same reaches the same answer. `antseed verifier assignment` shows them in a **Stands in for** column for the current epoch, and `verifier run` prints `Stand-in: <model>: standing in for <auditor>` before it starts. Stand-ins are off-chain only; nothing changes for the contract.

Auditors on different CLI versions can have different model lists, and so different splits. `verifier run` and `verifier assignment` print a hash of the model list to compare.

## Which sellers are audited

Every seller your buyer has found that offers the model. A seller is skipped when:

| Skip code | Reason |
|---|---|
| `missing_response_auth` | It doesn't sign its responses |
| `reputation_below_minimum` | Its trust score is below `buyer.minPeerReputation` |
| `price_above_reference` | It charges more than the model's upstream price |
| `policy_rejected` | Its price for the model couldn't be read, or your buyer would refuse it (for example cached input priced above input) |

### After a DIFF

A seller whose service got a recorded `DIFF` isn't audited in the next epoch, except to confirm another auditor's repeat `DIFF` (`verifier.diffHoldEpochs`, default 1). A `DIFF` recorded in epoch N stands through N+1, and the seller is audited again in N+2. By then the old `DIFF` has expired. While a `DIFF` counts, one `SAME` would lift it on chain by default (`diffReplacementReports` is 1), so the hold keeps auditors off the service through N+1 and keeps a seller from switching back to the genuine model for the next audits to lose its `DIFF` early.

`verifier run` lists each held seller and the epoch it's audited again:

```
glm-5.3: agent 12 (glm-5.3, peer <peerId>…) held: its DIFF from epoch 30 stands until epoch 32, so the seller is not audited or cleared before then
```

`verifier submit` leaves out any `SAME` or `UNDETERMINED` it still has for a held service, with the same reason. A repeat `DIFF` clears nothing, so it's sent. The hold reads the service's recorded verdict, whatever model it was recorded under, so a seller can't lift it by offering another model under the same service name. It ends early only when the owner clears the result. A billing `FAULT` alone holds nobody: the seller is audited again in the next epoch.

### Your buyer's price cap

Audit requests go through your running buyer, which refuses sellers above its own `buyer.maxPricing`. Before sending anything, `verifier run` checks that the running buyer's caps are at or above every audited model's reference price. They don't have to match it. If one is lower, the run stops:

```
the running buyer would refuse sellers priced at or below the reference:
  - claude-fable-5.1: the buyer price cap is below its reference price (input $5 < $10, output $30 < $50, cached input $5 < $10 per 1M)
Set buyer.maxPricing.defaults to at least input $10, output $50 (and cachedInputUsdPerMillion, if set, to at least the input value) and restart the buyer.
```

The check reads the cap the running buyer reports, so a config change only counts after you restart it. A buyer set up for another app, such as a desktop buyer, may have a much lower cap than an audit needs.

:::warning A high cap applies to everything sent through that buyer
Raising the cap doesn't raise what an audit pays, because a seller above the model's reference price is skipped before any request. Other traffic through the same buyer can pay up to the cap, so keep a high-cap buyer for audits only.
:::

### Checks before the run

Before sending anything, `verifier run` stops with a list of problems and how to fix each when:

- the chain can't be reached, so the run could not be submitted;
- your buyer deposit can't cover a payment channel for every seller you don't have one with yet (each reserves `payments.maxReserveAmountUsdc`, $1 by default).

The money can also run short during a run, since a reserve stays locked until its seller settles the channel. The run then pauses before the next seller that needs a new channel, says how much is free and how much is locked, and goes on by itself once enough is free. To speed that up, close channels you no longer need with `antseed buyer channels close <channelId>`, or deposit more.

Each model is then checked on its own, once its questions are ready. A model isn't audited when:

- its bank for the epoch can't be loaded (move `<banks>/<model>/epochs/<epoch>` aside and run again to build a new one);
- it has no usable question set for this epoch. With `--no-enroll` this means the set is missing; by default the run builds it, see [Questions for each epoch](#questions-for-each-epoch).

The other models carry on. The run lists the models it didn't audit, with the reason, and exits with an error.

To run anyway, add `--ignore-pre-run-checks`: the problems are printed as warnings. Audits that fail because of them can come back `UNDETERMINED`.

### Up-to-date CLI

All auditors must audit the same models in the same way, or the round-robin split and the results don't line up. Each CLI release carries a **verifier compat** number (`antseedVerifier.compat` in its `package.json`), which goes up only when a release changes how audits work: which models are audited, how they are split between auditors, who confirms a DIFF or stands in for an absent auditor, how long auditors wait for each other, how questions are chosen and which sellers get a result, how sellers are scored and judged, or how reference banks are built and sized. `verifier run` and `verifier submit` first read the compat of the latest `@antseed/cli` on npm, the version `antseed update` installs:

- **Higher than yours:** the command stops before sending anything.

  ```
  the latest @antseed/cli 0.1.240 changed how audits work (verifier compat 2; this CLI 0.1.231 has 1). Update with `antseed update` …
  ```

- **The same:** a newer release only prints that an update is available, and the command, or `verifier watch`, carries on. Releases from before verifier compat have none and count as 0, so they never stop a CLI that has one.

If the npm registry can't be reached, `verifier run` warns and continues, and `verifier submit` stops (`submit --dry-run` only warns). `--skip-version-check` skips the check on both.

A CI test pins a hash of the audit rules for each compat number: the model list, the split, the thresholds, the domain table, the prompt variants, the calibration and layout filter settings, and sample verdicts, parsed replies and scored answers. A change to those without a bump fails the build. A change to the audit code that none of the samples reaches still needs a manual bump.

Eight local settings change the rules, so `verifier run` stops when they differ from their defaults: `verifier.closeCallExtensions` (2), `verifier.diffHoldEpochs` (1), `verifier.referenceSelfTestRuns` (3), `verifier.referenceLayoutFilterPasses` (2), and the question set sizing `verifier.referenceMinimumProbeCount` (100), `verifier.referenceMaximumProbeCount` (500), `verifier.referenceProbeStep` (10) and `verifier.referenceMinimumStatisticalPower` (0.9). Remove them from your config, or pass `--skip-version-check` for a test.

### Price limit

The auditor doesn't pay a seller more than the most any OpenRouter provider charges for the model. Input and output each take the highest price across OpenRouter's providers for the model, leaving out speed tiers (`fast`, `ultrafast`, `flex`), which are the same model at a different speed and price. If the model's reference upstream or `verifier.models.<model>.pricing` is higher, that is used instead. If OpenRouter lists no providers for the model, the reference upstream, `verifier.models.<model>.pricing` or the OpenRouter catalog price is used. A seller priced above it is skipped:

```
priced $17/$85 per 1M, above the claude-fable-5.1 reference $10/$50 · not audited
```

`verifier.auditPriceRatio` (default 1) lets you audit sellers that charge somewhat more, for example `1.1` for up to 10% more. The same limit applies to the offer the [billing check](#billing-check) is sent to: when that offer is priced above it, the seller is skipped for the whole audit.

## Reference banks

A model's bank holds the questions and the genuine model's answers. Each epoch has its own bank per model (`<data-dir>/verifier/banks/<model>/epochs/<epoch>/bank.json`), and seller audits never call the reference API: sellers are compared with the answers stored in the bank.

`verifier run` builds banks on its own, before it asks any seller:

- **No question set for this epoch yet:** it builds new questions and adds them to the epoch's bank until they make the epoch's set (see below), up to 4 builds per model and run. The epoch's first build makes its bank.
- **This epoch's set is ready and calibrated:** no reference calls. A set that isn't calibrated yet is calibrated first (see below).

### Questions for each epoch

Each auditor uses one question set per model and epoch (`<banks>/<model>/epochs/<epoch>/set.json`, selection method `epoch-shared-set-v1`):

- **The same for every seller:** every seller of the model gets the same questions in the same order, and every close call the same extra sets. A confirming auditor uses its own set, so two auditors' audits stay independent.
- **Built for the epoch:** the first run of a model in an epoch builds the set, then audits. Only questions built into that epoch's bank can be in it. Earlier epochs' questions are not checked for repeats: new questions rarely repeat an old one.
- **Settings of the epoch:** the epoch's first build takes its settings from your config and the CLI's built-ins as they are then: provider pin, contrast models, thinking suppression, layout filter and request timeout. Later builds, the calibration, close calls and confirmations of that epoch keep them, so the whole epoch is measured one way. A setting changed during an epoch applies from the next one.
- **Used once:** after its epoch, a set's questions, including extra questions nobody needed, are never asked again. Its evidence is published when its results are submitted.
- **Retired when published:** `verifier submit` publishes a model's evidence with every question the bank holds for the epoch, so right before the upload it retires the model's set and its unused questions (`set.published-<n>.json`, `pool.published-<n>.json`). A later confirmation or audit of that model in the same epoch gets a new set, built from new questions. A retry of an audit made on the retired set starts again on the new set. A close call made on it gets no extra questions. If it confirms another auditor's `DIFF`, it counts as an undecided confirmation attempt: it is not submitted, and the seller is audited again from the start on the new set, up to the usual 2 attempts. Any other such close call is finished undecided and submitted as `UNDETERMINED`, and no new set is built for it. While a `verifier run` of the same data dir is going on, `verifier submit` publishes nothing of any model and says so; the next submit sends it. Once the chain has moved to the next epoch, `verifier submit` publishes nothing more of the epoch before.
- **Shared counts as published:** `verifier exchange` retires the set and the unused questions in the same way right before it shares an audit, since that audit's evidence can be published at any time from then on.
- **Sized like any reference:** the audit set is the smallest that has the statistical power and detects every testable contrast model. Each of the two extra sets is as large as the audit set, so a set needs about three times the audit set's questions.

- **Calibrated before use:** before any seller is asked, the auditor asks the genuine model the audit set and both extra sets once, in the same batches sellers get: one domain per request, up to ten questions, temperature 0, under the same rules for cut-off and incomplete replies. How often it misses its own stored answers here is the limit sellers are judged against, so the limit is measured on what is audited, minutes before the audit. The trials and the batches are stored on each reference (`calibration`), and the raw requests and replies are published with the bank's evidence. The questions' earlier self-test stays in the bank and is used for sizing.

If the genuine model answers under 80% of any set, **the model isn't audited that epoch**. If it misses more than the 99% limit of the sets' self-test, the run prints a warning and goes on: the seller's limit comes from these trials anyway. Sets are sized to reach the required power on a calibration with the self-test's miss rate, and the power is then checked on the calibration as measured. When the genuine model missed more there and the audit set falls short, the set grows to the size that miss rate needs: the audit set keeps its questions, both extra sets grow to match it, and more questions are built if the epoch's aren't enough. It is then calibrated again in its new batches, and no seller is asked it until it passes. A run calibrates a model's set at most three times; a set still short goes on in the next run. When no set of up to 500 questions would reach the power, **the model isn't audited that epoch**.

Every epoch therefore needs a new build per model, thinking discovery included. The cost is in the epoch bank's `referenceCosts` and in each build's log line.

Before the self-test, a bank's new questions go through a **layout filter**: the unchecked pool is asked again in shuffled single-domain batches of up to ten, with audit prompt variants at temperature 0, twice by default, and any question whose answer moves in either pass is dropped. A question that only holds up next to the questions it was generated with would just add noise to the limit without telling models apart.

An epoch's bank built by an earlier reference builder can't be used or extended: move its epoch folder aside and let `verifier run` build a new one.

Shared banks from earlier releases (one `<banks>/<model>/bank.json` for every epoch) and the question sets built on them are no longer read: such an epoch is not audited, resumed or submitted, and the files can be moved aside.

A bank is built to tell the genuine model from a few **contrast models**: cheaper look-alikes a seller might serve instead. Each audited model has its own list built into the CLI, so every verifier's new banks are built against the same reviewed set. Every contrast is cheaper than the model it is listed for, as a substituting seller's model would be, and is one the audits' banks already use, never a `:free` model. `antseed verifier models` shows each model's contrasts and where they come from:

- **config:** `verifier.models.<model>.contrastModels`, up to `contrastSelection.maxModels` (3) OpenRouter ids. It replaces the built-in list.
- **built-in:** the CLI's list.
- **automatic:** only when neither is set, or with a manual `referenceEndpoint.contrastModelBank`: the highest-ranked catalog models priced at most 30% of the target (`contrastSelection.maxPriceRatio`), up to 3, never `:free`.

A bank keeps the contrasts it was built with, so a changed list applies from the next epoch's bank.

Each build is billed by the reference API and stops once the bank is ready, or after 2,000 requests in a round (`--max-enrollment-requests` changes it). A build that runs out continues from where it stopped in the next round or run, up to `verifier.referenceMaxRequestsPerBuild` requests in total (default: 3 times the per-round limit). The limit is per build, not per model: one model can need several builds for its epoch set. Building grows the epoch's bank and never replaces it. `--no-enroll` turns this off: a model with no set for the epoch is then not audited, and the run audits the others and exits with an error.

## Reference upstreams

The genuine answers come from `verifier.referenceEndpoint` (OpenRouter in the setup example), which also supplies the look-alike models and the price catalog. To take one model's genuine answers straight from its maker, add an upstream and point the model at it:

```json
{
  "verifier": {
    "upstreams": {
      "anthropic": { "type": "anthropic", "baseUrl": "https://api.anthropic.com/v1", "apiKeyEnv": "ANTHROPIC_API_KEY" }
    },
    "models": {
      "claude-opus-5.5": { "upstream": { "name": "anthropic", "model": "claude-opus-5-5" } }
    }
  }
}
```

| `type` | Use for |
|---|---|
| `openai` | Any OpenAI-compatible API (OpenAI, Together, a vLLM server) |
| `anthropic` | Anthropic's own API |
| `openrouter` | OpenRouter, optionally pinned to one provider with `referenceProvider: { "order": ["…"] }` |
| `antseed` | One Antseed seller you trust (`peerId`), through your running buyer. Needs `upstream.pricing` |

`antseed verifier models` shows where each model's answers come from. Use a source you trust to serve the real model: if it doesn't, every audit built on it is wrong. A bank keeps one source, so a changed source applies from the next epoch's bank.

On OpenRouter, each model is pinned to one provider (`referenceProvider`, or the CLI's built-in pin). Before an epoch's first build, the auditor reads which providers OpenRouter lists for the model and leaves out the pinned ones it no longer lists. When none is left, it pins one listed provider instead, the same one on every auditor: the first by tag of those with the pin's quantization (an `fp8` one for an `fp8` pin), else the first of all, never a speed tier. The run log names the pin it dropped and the one it used, and the epoch's references record the pin they were built with. If the list can't be read, the pin stays as it is.

## Getting approved

Submitting needs an **approved auditor address** on `AntseedAuditorRegistry`. Each kind of result has a role of its own: the KBF role for model results, the integrity role for billing results. `submit` sends the results your roles cover. An address with neither role can't submit. `antseed verifier v2-status` shows your roles. Ask in the [Antseed Telegram community](https://t.me/antseed) with the address you will submit from.

- By default this is the data-dir identity (`antseed buyer status` shows it). To sign with a keystore instead, set `verifier.keystore`.
- It needs a little ETH on Base for the transactions.
- It can't audit sellers owned by it, by its payout address or by another address with the same payout address.
- Rewards go to the auditor address unless the auditor registry's owner sets another payout address for it (`setAuditorPayout`). Ask the owner to set one. The change applies from the next epoch, or at once if set before your first role. The CLI has no command for it; see [Auditors and payouts](/docs/model-verification#auditors-and-payouts).

### Adding and removing auditors

For the contract owner, and for anyone running several auditors:

- **Grant the role right after an epoch starts, to an auditor whose buyer is at least 72 hours old.** Roles count at once, so granting one mid-epoch changes who audits what in the running epoch. Sellers may limit buyers that are new to them, by default for 72 hours after their first payment channel (the seller's `buyerLimits.newBuyers`, see [Buyer limits](/docs/provide/config#buyer-limits)), so a brand-new buyer's first audits can end `UNDETERMINED` for sellers that throttle it. Have the new auditor start its buyer, fund it and try an audit (`verifier run --all`) at least that long before.
- **Use one payout address per independent operator.** The contract counts reports and credits by payout address. Auditors that share one are a single vote: they can't confirm each other's `DIFF`, and they are credited once per model and epoch between them.
- **Set payout addresses before roles.** For an address that never held a role, a payout the auditor registry's owner sets applies at once. Later changes apply from the next epoch.
- **Give every auditor its own data dir, buyer and reference key.** Each auditor pays sellers through the buyer in its own data dir (see [Become a verifier](/docs/verify/)), and its question sets are built with the API key its `verifier.referenceEndpoint` names (`apiKeyEnv`). Two auditors sharing a buyer look like one buyer to sellers and share its limits; two sharing a key share its rate limits and spend.
- **Give every auditor a keyed RPC of its own.** `verifier run` and `submit` read the contracts' events every tick; public Base RPCs rate-limit and refuse wide log queries. Set `payments.crypto.rpcUrl` to a keyed endpoint and add `fallbackRpcUrls`.
- **Remove an auditor at an epoch boundary, not mid-epoch.** Removing a role restarts every report still waiting for a second auditor, from every auditor, so the `DIFF`s and `FAULT`s waiting at that moment have to be audited and confirmed again. Right after an epoch starts, few reports are waiting. A removal mid-epoch still works: the removed auditor's `verifier run` stops paying (see [If an auditor goes missing](#if-an-auditor-goes-missing)), and the split changes at once, so the remaining auditors pick up its models on their updated assignment without waiting for halfway.
- **Run the same CLI release on every auditor.** Auditors on different releases can split the models differently or disagree on who confirms. When a release raises the verifier compat (see [Up-to-date CLI](#up-to-date-cli)), run `antseed verifier submit` on every auditor before it is published and `antseed update` on every auditor right after, and don't rebuild or update one auditor on its own in the middle of an epoch.

## Submitting

```bash
antseed verifier submit --dry-run
export PINATA_JWT=…
antseed verifier submit --yes
```

`submit` sends each model's results for the whole current epoch: every run of the epoch, merged, with the latest result per model and seller. The model verdicts go to `AntseedKbfAuditsV2`, and the billing verdicts to `AntseedIntegrityAudits`, where the deployment has it and you hold the integrity role. Each is its own transaction with its own published evidence. When one kind can't be prepared or its transaction fails, the other is still sent, and the next `submit` tries the rest again. (While you share findings with the other auditors, an audit whose evidence shows an unshared finding of the other kind waits, see [Sharing findings first](#sharing-findings-first).) If the verification registry itself can't be read, `submit` sends nothing and the next one tries again. When the owner takes `AntseedIntegrityAudits` out of the verification registry, nothing is planned, held or sent for it any more, and the model audits go on. The reverse is not so: assigned runs and `submit` stop while `AntseedKbfAuditsV2` is out of the registry, billing included. A transaction of yours that is still pending holds back both. `--run-id <id>` sends one run instead, as it is: an undecided confirmation in it can go out as `UNDETERMINED` before its last attempt when the epoch is nearly over. The dry run checks everything, including your role, and leaves what it would send in `submission/dry-run-prepared.json` in the epoch's evidence folder: each row with its decision and, for a row it leaves out, a reason code. A real `submit` never writes that file. `--dry-run --auditor <address>` previews for that auditor without a keystore or signer, as nothing is signed. `submit` makes the evidence public on IPFS, which needs `PINATA_JWT`; `--no-publish-ipfs` submits without publishing it. Re-running `submit` is safe.

`submit` only sends what changes your position on-chain: your first result for a seller service this epoch (including a confirmation of another auditor's report) and a result whose verdict or flagged check changed. A `DIFF` names the check that flagged the seller. Every other result is left out: `submit` and its dry run print each one with the reason (`claude-opus-5.5 agent 1234: left out: already reported SAME this round`), and the summary counts them. The published evidence holds only the results that are sent, with their own references and audit files, so its result count matches the transaction. A model with nothing left is skipped (`claude-opus-5.5: no model result left to send`). Two cases are sent again: a report that stopped counting because an auditor lost a role, and a fresh audit after the seller's verdict moved into or out of `DIFF`, or from `UNDETERMINED` to `SAME`. A result audited before that change is not, because the contract only counts support given after it (see below). A retry after a failed transaction sends the same evidence again.

`submit` waits up to 10 minutes for each transaction to be mined. A transaction still pending after that is left to mine; `submit` says so and leaves the remaining models for the next `submit` or `watch` tick. While any transaction from your address is still pending, `submit` sends nothing: it can't yet see whether that transaction carried the same audit, so sending again could send it twice. The next `submit` or `watch` tick checks again and records the audit once it is mined. If the RPC can't say whether a transaction is pending, or whether an audit is already on-chain, `submit` also sends nothing that time. A transaction that stays stuck (sent by `submit` or any other tool using the same address) blocks every `submit` until it is mined or dropped: replace it by sending 0 ETH to your own address on the same nonce (`cast nonce --block latest <address>`) with a higher fee. Only one `submit` or `exchange` runs per data dir at a time: `submit` waits up to 10 minutes for the other to end, and then sends nothing and says so.

Results not submitted before the epoch ends are lost: the KBF and the integrity contracts take them only in the epoch they were audited in. The first `submit` of the next epoch says so once (`Epoch 41 ended with results that may never have reached the chain …`), naming what the epoch's last `submit` did not send (a failed or held model, an audit window still open, a close call still waiting for its extra questions) and the runs no complete `submit` covered. Keep `verifier watch` running through the end of an epoch, or run `verifier submit` before it ends.

## Sharing findings first

A `DIFF` or a billing `FAULT` on-chain tells the seller that it was flagged, before a second auditor has looked. So auditors that run `verifier watch` tell each other first, and it goes on-chain once a second auditor has answered. A tokenizer mismatch needs no second auditor, so it goes on-chain right away, unless the same audit also shows a finding that has to wait. What this section says about a `DIFF` and a `SAME` holds for every other billing `FAULT` and for a `CLEAN` too, and an auditor with only one of the two roles shares and confirms what is on its contract. A failed check of an attested seller's TEE is shared too, in [a way of its own](#a-failed-tee-check). They find each other in Antseed's DHT and connect directly, with no server in between. What they send is signed by its author and encrypted for the auditors approved now, so sellers and outsiders can't read it.

`verifier exchange` does one round, and `watch` runs it every 10 minutes, also while a long `run` goes on, and after each `run`:

1. **Nothing flagged:** a model without a `DIFF` or a `FAULT` is submitted right away by `verifier submit`, as described above. It waits, for about a day at most, while another auditor's audit of the same model is still being shared.
2. **A `DIFF` or a `FAULT`:** the whole model is held, its model results and its billing results, because the evidence of either would show the same audits. `exchange` signs the finished audit, uploads its evidence encrypted, and tells the other auditors. `submit` says `goes to the other auditors first` and sends nothing of that model. The readable evidence and its link are published only right before the transaction. Results of that model that finish later are signed and shared as further audits. A model with both a `DIFF` and a `FAULT` waits until both have an answer. When a billing audit's evidence shows a `DIFF` that is still to be shared, the model and billing audits of that model are shared together: if one of them can't be, none is, and the next `exchange` starts over. When the billing audits can't be prepared, only the model audits whose evidence shows a `FAULT` wait for them, and the other way round with a `DIFF`; in the last 24 hours of the epoch they no longer wait. An auditor without the integrity role has no `FAULT` to share: its model audit goes out right away, also when its evidence shows that the seller overbills. In the same way, one without the KBF role has no `DIFF` to share: its billing audit goes out right away, also when its evidence shows a `DIFF`.
3. **A second auditor audits the seller** on its own questions, at least an hour after the finding was shared, and repeats the tests that flagged: the next one in the rotation that is in reach, meaning that it was heard from in the last hour. If it goes silent, the one after it is asked, and then keeps the confirmation for its 12 hours, also when the first one comes back. For that, it tells the others with an `exchange` before `verifier run` audits the seller. If it hasn't answered by then, the next one after it is asked.
4. **It answers:**
   - **It agrees**, with the same check: both audits go on-chain in one transaction, and the `DIFF` is recorded at once. The model audits and the billing audits are two contracts, so a model with results for both takes two transactions, the model audits first. If one of them fails, the other is still sent.
   - **`SAME`:** both audits go on-chain together, and the `DIFF` is not recorded.
   - **Undecided** after its 2 attempts: both audits go on-chain together. The `UNDETERMINED` doesn't cancel the `DIFF` or `FAULT`: it still has one of the two reports it needs, and the next auditor may confirm it on-chain.
   - **Another check flags:** only the auditors hear of it, and the next one is asked. When nobody is left to ask, because the others have answered too, run the seller themselves or have been silent for an hour without having taken the confirmation on, the first audit goes on-chain alone right away. Its `DIFF` then has one of the two reports it needs, so it isn't recorded.
5. **Nobody answers** within 24 hours, or the epoch ends in less than 24 hours: the first audit goes on-chain alone, and a second auditor confirms it as described in the next section. A confirmation already under way still counts. An audit that waits for nothing itself stays back while its evidence shows a newer `DIFF` or `FAULT` of the other kind, until that one has an answer or has waited 24 hours.

An audit is signed once and never changed, and each one is credited to the auditor that signed it, whoever sends it. The author of the newest audit sends. If it doesn't, another auditor may after an hour, so finished audits reach the chain even when their auditor went offline. Before it sends another auditor's audit, the CLI checks the epoch, that the auditor still has its role, that the audit isn't on-chain yet, that two other auditors haven't already settled one of its sellers, and that the contract accepts it. A `SAME` that is finished late, for example because the computer slept, therefore never clears a `DIFF` that two auditors confirmed in the meantime: its auditor prepares the audit again without that seller. A transaction carries up to 40 results. When a model needs more, its `DIFF`s or `FAULT`s and the answers to them are signed as audits of their own, up to 20 results each, so that a finding and its confirmation still go out together. Only audits that share a seller and have more than 40 results together go out in separate transactions, seconds apart. If one of the audits can't be sent, because its evidence can't be fetched, say, all of them wait; once the first has waited 24 hours, the others go out without it, except an `UNDETERMINED` that answers its `DIFF`. Two hours after an audit could first go out alone, it lapses if it still wasn't sent: it no longer counts and nobody sends it, so another auditor is asked to confirm a `DIFF` that waits on-chain. When its auditor is back, `exchange` prepares it again from its results, as a new finding. The same happens to a billing audit when a check it names was switched off, or got or lost its penalty, after it was signed. A result that answered another auditor's `DIFF`, or that a newer report on the same seller has overtaken, is left out then, and the seller needs a new audit. If another auditor has found `SAME` in the meantime, that `SAME` stands, even when two lapsed audits had agreed on a `DIFF`. Audits of other models don't wait: evidence that couldn't be fetched is tried again only 30 minutes after the last failed download.

If no other auditor can be reached, or your own messages don't come through, `verifier submit` sends every audit as it is, `DIFF`s included. Only an audit the others already have still waits for its answer, for up to 24 hours. `"verifier": { "channel": { "enabled": false } }` in your config turns the sharing off, `watch --no-submit` doesn't share, and `submit --run-id` sends its run directly. Without published evidence (`--no-publish-ipfs`), an audit with a `DIFF` isn't shared either. Two auditors can read each other's messages once they have been in touch, directly or through a third one.

### Damaged files

After a full disk or a power cut, a file under `verifier/channel` in the data directory can be damaged. `verifier run` and `submit` then stop and name it, and the next `exchange` rebuilds it: what the others wrote comes back from them, and so do your own audits that wait for an answer, from your newest message that another auditor has. What nobody got yet is prepared again from its results. The damaged file is kept next to the new one, with `.damaged-<time>` at the end of its name. While no other auditor is in reach, `exchange` can't tell which of your audits the others have. It then says so and tries again the next time, and nothing is sent until then. When only the others' messages were damaged, `submit` waits for one of them to be in touch, for up to an hour. Evidence of your own audit that can't be read is taken from its encrypted upload, and a damaged submit ledger is started again: what is already on-chain is read from there before anything is sent. `tee attest` and `tee submit` report no `NONE` during that time either, and a `NONE` the others already have keeps waiting for its answer.

### The port and your IP address

`verifier watch` listens on TCP port 6883 as long as it runs, asks your router to open the port, and announces it in the DHT under your auditor address. Set another port in your config with `"verifier": { "channel": { "port": 7000 } }`. If the router doesn't open it, `watch` says so: forward the port yourself, or leave it closed. When none of the others has been in touch, `exchange` lists them as `not found in the DHT` (they opened no port, or the DHT lookup failed) or `no answer` (their port can't be reached). An auditor without an open port still calls the others, and since every auditor passes on what it has, one with an open port is enough for all. The settings under `network` (bootstrap nodes, `natTraversal`, `bindHost`) apply here too. `verifier exchange` by itself opens no port, so it can take half a minute when the DHT is slow and it hasn't reached anyone yet. `watch --no-submit` doesn't take part at all.

**The IP address `watch` runs on is public.** Anyone can look it up in the DHT under your auditor address. A seller that gets a request from it can tell that it is being audited, and could answer that request better than others. So audits must reach sellers from another IP address, and from a buyer wallet that isn't your auditor's.

## Confirmations from other auditors

Each result is a report. The contract records it as the seller service's verdict once enough different approved auditors report the same result for the same seller service and model in the same epoch:

| Result | Auditors needed |
|---|---|
| `SAME` | 1 |
| `DIFF` | 2, flagging the same check |
| `UNDETERMINED` | 1 |
| `SAME` replacing a `DIFF` that still counts | 1 |

| Billing result | Auditors needed |
|---|---|
| `CLEAN` | 1 |
| `FAULT` | 2, flagging the same check |
| `UNDETERMINED` | 1 |
| `CLEAN` replacing a `FAULT` that still counts | 2 |

So one auditor's `SAME` verifies a seller right away, and one auditor alone can't mark a seller `DIFF`, or `FAULT` for anything but a tokenizer mismatch. One `SAME` lifts a `DIFF` that still counts, so the CLI keeps auditors off it: no third auditor reports on the seller in the epoch the `DIFF` was recorded, and nobody audits it in the next ([After a DIFF](#after-a-diff)). Lifting a `FAULT` that still counts takes `CLEAN` from two auditors. `submit` leaves out a `CLEAN` whose audit could not judge a check that a live `FAULT` or a waiting report names, such as output beside hidden reasoning, or cache reads on calls answered only on a retry, or that it checked only on replies the buyer paid nothing for; the `FAULT` then stands until it expires or two audits can judge it. An `UNDETERMINED` never lifts a `DIFF` or a `FAULT`. Auditors are counted by payout address, so two that share one count once. Only reports made after a `DIFF` was confirmed count toward clearing it, and only reports made after it was cleared count toward giving it again. While a `DIFF` waits for its second auditor, the seller keeps its current verdict. Reports count only in the epoch they were made in, for billing results as for model verdicts; a recorded verdict counts for that epoch and the next, like every verdict. Your own report never confirms itself: submitting the same result again adds nothing. When an auditor loses a role, every report still waiting for a second auditor starts over, so a revoked auditor's report never counts; verdicts already recorded stay. The contract owner can change the numbers.

A `DIFF` is recorded only when two auditors flag the seller with the same check. The contract knows two, the questions and the randomness check. The randomness check is recorded only for now, so today a `DIFF` always rests on the questions.

`verifier run` looks for waiting `DIFF`s and waiting `FAULT`s alike, and audits a seller waiting on both once, repeating the checks of both reports. When the two reports name different services of the seller, it audits one after the other. The rest of this section says `DIFF`. A billing `FAULT` is confirmed the same way, by another auditor with the integrity role whose own audit raises the same check. If the repeated checks pass instead, it sends `CLEAN` and the waiting `FAULT` is not recorded. Any other billing check that flags in that audit does not change its answer, except for a tokenizer mismatch: it needs no confirmation, so it is always sent.

- **The confirmer knows the check before it audits.** `verifier run` reads which check flagged in the first auditor's published evidence, checked against the hash that auditor submitted, with the sellers' signatures on its answers verified and the questions scored again from those signed answers, and runs that check to its end. For a finding that was only shared, the check is named in the signed audit itself. `verifier submit` counts that evidence only when it is about the seller address your own audit was of. A confirmation whose first evidence cannot be read waits for the next run.
- **Fresh material.** A confirmation is an audit whose first question batch was sent at least an hour after the report it answers (or after it was shared, when that was earlier), by your clock against the chain's. An audit that started too early, or reused questions asked before then, is audited again later. The seller's own signed times are never used, so a seller can't make its audits look stale.
- **What is sent: a confirmation always sends a result.** Its audit decides, in this order:
  1. the check that flagged first flags again: `DIFF`, and the contract records it (2 of 2);
  2. otherwise, that check passes: `SAME`, and the waiting `DIFF` is not recorded;
  3. otherwise (nothing decided, such as questions with too few answers): `UNDETERMINED`. The seller is audited again at least 10 minutes later, up to 2 attempts in the epoch, and the last attempt's `UNDETERMINED` is sent. It doesn't cancel the waiting `DIFF` or `FAULT`: the next auditor is asked. One audit can answer a waiting model `DIFF` and a waiting billing `FAULT` of the same seller: each is decided by its own checks, and while one is open the seller is asked again, without paying again for what the finished checks already have. If the questions needed an extra set and they settled the model's report, the audit is final: the model verdict is sent and an open billing report gets `UNDETERMINED`, or nothing when the failure was on your own side. If no attempt is left to decide it, the decided one is still sent.

  An `UNDETERMINED` the auditor's own failure caused (its reference down, say) is not sent. `verifier submit` decides this again right before each transaction, on the chain as it is then.
- **A `DIFF` needs published evidence.** A confirmer can only read a `DIFF` whose evidence is on IPFS, so `verifier submit --no-publish-ipfs` sends no `DIFF` or `FAULT` and says why.

`verifier run` confirms automatically. Before it plans the run, it reads this epoch's reports that still need another auditor, and audits the sellers whose turn is its own. A seller gets at most two opinions per model and epoch, and one auditor is asked at a time: the model's confirmer has 12 hours from the first report to answer, and if it doesn't, the next auditor in the rotation who hasn't reported is asked instead, then the next, so a `DIFF` whose confirmer is absent is still confirmed or cleared by someone. If two auditors disagree, nobody else is asked this epoch and the seller keeps the `SAME`; `verifier run` lists it as disputed, and so does [the epoch overview](#the-epoch-overview) written by `verifier run` and `verifier submit`. The time is read from the chain, not the auditor's clock, so every auditor works out the same turn. This includes models outside your share: a model you have no bank for gets one built first, the same way as for your own models. Your audit is a normal audit on your own questions. It can confirm the report or disagree with it, and either way it earns credit like any other audit. `--no-confirm` skips these sellers, and `verifier run <model>` confirms only that model's reports. If your audit of a `DIFF` waiting for you ends `UNDETERMINED`, because the seller failed (unreachable, too slow, bad answers) or nothing decided, the seller is audited again at least 10 minutes later, up to 2 attempts in the epoch, and the last attempt's `UNDETERMINED` is sent. The `DIFF` keeps waiting and the next auditor is asked; if nobody confirms it, it lapses with the epoch. `submit` lists such a seller as held until then. While such a confirmation waits to be audited again, `submit` holds the model's other results too, as an open audit window does: their evidence would publish the questions the confirmation is asked again. They are sent together once the confirmation is decided or out of attempts, and once the epoch is too near its end for another round, the rest is sent without it. Only a report that is still your turn and not settled holds the model, and nothing holds once a later `verifier run` of the model passed the seller over (with `--no-confirm`, say), after three failures on your own side, or once the seller no longer offers the model. A close call that stays undecided after its extra questions is not sent either. Confirmations you can't audit now (the seller no longer advertises the service, or is skipped) stay waiting, and `verifier run` says why. With fewer approved auditors than a `DIFF` needs, no `DIFF` can be recorded; `verifier run` warns about it.

After a submission, `submit` lists your results that still wait for another auditor, for example `agent 1234: DIFF 1/2`. The count is of distinct payout addresses.

## TEE attestations

Auditors with the TEE role on `AntseedAuditorRegistry` can also confirm which sellers run in a [TEE](/docs/provide/tee). It is a separate role from the KBF one, an address can hold both, and it needs `AntseedTeeAttestationAudits`, which a deployment may not have. `antseed verifier v2-status` shows both.

```bash
antseed verifier tee attest --peer <peerId>   # check one seller and report its level
antseed verifier tee attest --all             # every discovered seller that advertises a TEE
antseed verifier tee status --agent <id>      # what is recorded for an agent; signs nothing
```

Your running buyer makes the check, with the same verifier buyers use, and the CLI reports the level it proves: `FULL_STACK` (Full TEE) or `NODE` (Partial TEE). A check that reached no answer reports nothing: the seller was offline, say, Intel's data for the check was out of date, or the seller sent no build record for an image that isn't on the approved list (it may have failed to fetch it). When a seller with a live attestation fails the check itself, the result is a `NONE`, and two such reports end the attestation. A `NONE` goes to the other auditors [before it goes on-chain](#a-failed-tee-check). The record of each check is saved in the `tee` folder of your evidence folder, and its hash goes on-chain with the report.

The contract confirms a level once two payout addresses report the same level and image in the same epoch. It then counts for that epoch and the next (`validityEpochs`), so it has to be confirmed again each time. `verifier watch` does that for you: it runs `tee attest --all`, which attests each seller that advertises a TEE and then checks it again once a day. When its level or image has changed, for example after an upgrade from Partial to Full TEE, your new report replaces your earlier one in the same epoch; the same result isn't sent twice. `antseed verifier tee attest --peer <peerId>` checks a seller right away. That works only while the seller still advertises a TEE. If it doesn't, or without two such reports, the attestation ends when it expires. When a seller with a live `FULL_STACK` sends no evidence for its model provider, nothing is reported either, because it may be a short outage: `verifier watch` tries again on the next tick. The same goes for a seller you already reported as `FULL_STACK` in this epoch, which `verifier watch` checks again a day later. A `NONE` is a separate vote: it doesn't take back your attestation, and an attestation doesn't take back your `NONE`.

If the seller moved its agent to another wallet, add `--agent <id>` to that command. The attestation stays with the previous owner and doesn't count for the new one, but it counts again if the agent moves back, so a failed check of the previous owner still revokes it. If you verified a seller another way, `antseed verifier tee submit --agent <id> --result <file>` reports from a result file. The file is JSON with `level`, `imageDigest`, `reason` and `inconclusive`, and it must also name the `agentId`, `owner`, `epoch` and `round` the check was made for. Read the epoch and the round with `tee status` before you ask the seller for evidence: a file without these four fields, or from an earlier epoch or round, is refused. `imageDigest` is `null` for a `NONE`. A `NODE` for a seller with a live `FULL_STACK` also needs `upstreamAbsent`: `true` when the seller sent no usable evidence for its model provider, which reports nothing yet, or `false` when that evidence was checked and failed.

### A failed TEE check

One `NONE` on-chain changes nothing yet, but it tells the seller that it was caught. So `tee attest` and `tee submit` only sign it, and `antseed verifier exchange` [shares it](#sharing-findings-first). An attestation goes on-chain right away.

1. **Every other auditor in reach with the TEE role** checks the seller once, at its next `exchange`, with its own running buyer. A check that reached no answer is made again at the exchange after that.
2. **A second one finds `NONE` too:** both go on-chain in one transaction, and the attestation ends.
3. **It finds that the seller passes:** only the auditors hear of it.
4. **Without a second `NONE` within 24 hours,** its author checks the seller once more. If the seller passes, the `NONE` is dropped and never goes on-chain. Otherwise it goes on-chain alone, also when the seller can't be checked any more. When the author's own buyer isn't running, nothing is sent, and after two more hours the `NONE` lapses: `exchange` drops it and checks the seller again.

A `NONE` counts only in the agent's current round. When the round changes, for example because an auditor lost a role, the author's `exchange` drops the `NONE` and checks the seller again. While a `NONE` waits, `tee attest --all` leaves the seller alone; `--peer` still checks it, and a pass drops the `NONE`. The other auditors hear of that at your next `exchange`, so run it right away. A `NONE` is sent right away when the auditor channel is off or no other auditor is in reach, when another `NONE` on the seller is on-chain already, and in the epoch's last 24 hours.

For now, only sellers that sell directly with their own wallet can be attested, not those behind a seller contract. This can change once there is a design for attestations per peer.

You can't report on a seller owned by you, by your payout address or by another address with the same payout address, neither to attest nor to revoke, and `tee attest` doesn't check it. With exactly two operators, a revocation can lack a second reporter when the seller later becomes one operator's own; the attestation then ends when the contract owner clears it (`clearAttestation`) or when it expires, at the latest after two epochs by default. TEE reports earn no credits. What an attestation does to points is in [Model verification](/docs/model-verification#tee-attestations).

## Keeping a verifier running

`antseed verifier watch` does the run, the exchange and the submit for you, on a timer:

```bash
antseed verifier watch                  # a tick every 10 minutes; --interval <minutes> changes it
antseed verifier watch --once           # one tick, e.g. from cron; at least every hour, so that others can reach you
antseed verifier watch --no-submit      # audit only; send the results yourself with verifier submit
antseed verifier watch --ipfs-gateway https://gateway.example.com/ipfs
```

Every tick runs `verifier run` (your models, plus the confirmations you're responsible for, in up to 3 rounds like a run of your own; what is still left is retried on the next tick), then `verifier exchange`, and then `verifier submit --yes`, which sends only the results that aren't on-chain yet. `exchange` also has its own timer: every 10 minutes, whatever `--interval` says and however long a run takes. A `DIFF` another auditor submits is picked up by its confirmer within one tick. Each tick continues the epoch, so sellers already finished aren't asked again, and a new epoch starts its own assignment on the next tick. A failed step is logged and retried on the next tick. When the epoch ends before the next tick, `watch` waits only until just after it ends, so the new epoch's audits start right away. With less than 45 minutes left in an epoch, a tick opens no new [audit window](#audit-windows). With `--once` there is no next tick, so `watch` exits non-zero when its `run`, `exchange` or `submit` failed, and cron or your supervisor sees it.

- Signing runs without a terminal. With a keystore (`--keystore` or `verifier.keystore`), set `ANTSEED_KEYSTORE_PASSWORD` or type the password once when `watch` starts. `watch` unlocks the keystore right away, so a wrong password, or a keystore that signs as another address than `--auditor` or `verifier.auditor`, stops it before the first run instead of at the first submit. `--keystore` also decides which auditor's models and confirmations are run, unless `--auditor` is given.
- `--no-submit` keeps the auditing, retries and confirmations going without signing anything: every tick runs only `verifier run`, nothing is signed, published, shared or sent, and no keystore is unlocked or password asked. The results wait in the evidence folder until you run `antseed verifier submit`, in the same epoch: results not submitted before the epoch ends are lost. The auditor comes from `--auditor` or `verifier.auditor`, or the address a `verifier.keystore` records; `watch` stops at once if the only way to learn it is unlocking a keystore (`--keystore` without `--auditor`, or a `verifier.keystore` that doesn't record its address and no `verifier.auditor`). With `--once --no-submit`, `watch` runs one `run` and exits with its result.
- After the submit, an auditor with the TEE role also checks sellers for [TEE attestations](#tee-attestations), when the contract for them is configured. With `--no-submit` it is skipped.
- If public gateways rate-limit reads of other auditors' evidence, pass `--ipfs-gateway <url>` to `verifier run`, `verifier exchange` and `verifier submit`. `watch` uses it in all three, including with `--once`, and in `run` alone with `--no-submit`. Without the flag the verifier tries `ipfs.io`, `gateway.pinata.cloud` and `dweb.link` in order.
- Use the gateway's HTTP or HTTPS base URL, including its path (usually `/ipfs`). Leave out credentials, query strings and fragments. Keep secrets out of the path too, since error messages can include the URL. The verifier appends the CID and file path to the URL and uses only that gateway.
- The gateway flag affects only reads. Set `PINATA_JWT` to publish your own evidence to Pinata, or pass `--no-publish-ipfs` to skip publishing.
- `watch` takes `run`'s tuning options and passes them to every tick's run: `--max-rounds <n>`, `--max-enrollment-requests <n>`, `--no-enroll`, `--ignore-pre-run-checks` and `--no-confirm`. Without them, each tick uses `run`'s defaults (3 rounds, 2,000 requests per build and round). A build that keeps failing continues on the next tick until its total (`verifier.referenceMaxRequestsPerBuild`, default 3 times the per-round limit), so watch the reference spend.
- `watch` is also what the other auditors connect to, on TCP port 6883 (see [The port and your IP address](#the-port-and-your-ip-address)). After an `antseed update`, start `watch` again.
- Only one `watch` runs per data dir. Run it under systemd, pm2 or tmux to keep it up.
- Audits need the receipts that sellers sign and the buyer keeps in `verification.db`. When that database is damaged or can't be written, the buyer says so once and refuses audit requests before a seller is asked or paid; other requests go on. `verifier run` checks it at the start and stops with the same message, also in the middle of a run, and no seller is blamed. Check the disk space first. If the file is damaged, stop the buyer, move `verification.db`, `verification.db-wal` and `verification.db-shm` out of its data directory, and start the buyer again.
- If the chain can't be read when a tick starts (a short RPC outage), the tick audits nothing, says so, and the next tick tries again. Nothing is lost. If it keeps happening, check `payments.crypto.rpcUrl` and add `payments.crypto.fallbackRpcUrls`.
- `watch`, and `run`, `exchange` and `submit` without options that narrow them, write a small status snapshot to `<evidenceDir>/health.json`. A `run` by hand for one model or with `--all`, `--peer`, `--resume-run`, `--auditor` or `--no-confirm`, and a `submit` by hand with `--dry-run`, `--run-id`, `--auditor` or `--keystore`, or an `exchange` by hand with `--keystore`, do not report how they went there, so they never replace `watch`'s status. Models such a command sends stay listed there as not submitted until the next `watch` tick or plain `submit`. If a gateway runs on the same host (in the same data directory, or with `ANTSEED_VERIFIER_DATA_DIR`), its **Alerts** page reads that file to show verifier status and send webhook, Telegram or email alerts when `watch` stops, deposits or ETH run short, runs, exchanges or submits fail, or a deadline is close. See [Verifier alerts](/docs/gateway/alerts#verifier-alerts).

## Running again in the same epoch

Every `watch` tick does this. By hand, run the same `antseed verifier run` command again; it continues the epoch. It first prints a plan built from the epoch's earlier runs:

- **Finished:** SAME or DIFF. Not asked again.
- **Retry, our side:** a payment channel timed out, the epoch's question set was missing, or too little of the deposit was free for one of the audit's requests. Retried up to 3 times per epoch. A seller our buyer refuses is not retried, since every attempt would fail the same way. An UNDETERMINED caused on our side is never submitted: it says nothing about the seller's model.
- **Retry, seller or unclear:** the seller was unreachable, sent no answer for 10 minutes or sent bad answers. Retried once per epoch, at least 30 minutes after the audit that failed, so a short outage doesn't use up the retry; audits closer together than that count as one. A longer outage (an upstream usage limit, a failing health check) can still fail the retry, and the seller then stays `UNDETERMINED` for the epoch. A retry keeps the answers the seller already gave. An audit that failed on our side doesn't use up the seller's retry.
- **Close call:** a close call whose extra questions couldn't be asked yet.
- **New:** a model not audited yet this epoch. Its first run opens its audit window.

A seller audit runs as long as the seller keeps answering: it stops when no batch is answered for `verifier.auditPeerTimeoutMs` (default 10 minutes), or after `verifier.auditPeerMaxTimeoutMs` in total (default 60 minutes). The billing check's pauses between calls don't count toward the total, though the seller's answers to it do. Slow reasoning models need 30 to 90 seconds per batch, so an audit of 20 batches can take half an hour. Reaching the total limit is our limit, not the seller's fault, so it doesn't use up the seller's retry.

One run does this in rounds: after the first round it retries what is left (failures, close calls waiting for their extra questions) with another probe-bank budget, up to `--max-rounds` rounds (default 3). It stops early when nothing is left, a round makes no progress, or less than 45 minutes of the epoch remain.

The run ends with a table of the whole epoch and the next command. `--fresh` ignores the earlier runs, including close calls waiting for extra questions and an interrupted run, and audits an open window's sellers again from the start. A closed window stays closed, and `verifier run` says so: its results were submitted with the epoch's questions for the model, so a seller could look up the answers. The model is audited again next epoch.

### Audit windows

Each auditor audits each of its models once per epoch:

1. **Opens:** the model's first run of the epoch builds its question set, then audits every eligible seller it finds. Those sellers are the window's; the list is in `<evidence>/epochs/<epoch>/windows/<model>.json`. No window opens with less than 45 minutes left in the epoch, also when a build or a wait for an audit slot runs into that time: the model stops, without an error, and waits for the next epoch. Its confirmations are still audited.

   A window doesn't open before the buyer has found the sellers, because one it finds later gets no audit this epoch. `verifier run` leaves the model for a later run or `watch` tick, and says why, while the buyer's peer list is out of date (it saw nobody for 30 minutes), while the buyer has been running for less than 15 minutes, and while a seller that the chain has a `SAME`, `DIFF`, `CLEAN` or `FAULT` on for the model since the last epoch began doesn't offer it in the peer list. A seller that left for good can't be told from one that isn't found yet, so a window waits 3 hours at most, and not at all in the last 24 hours of the epoch. Then it opens with the sellers there are. No seller is asked a first question before that; the model's question set is built and its confirmations are audited meanwhile.
2. **Retries:** later runs (or `watch` ticks) only finish the window's sellers: the retries above, at their spacing, and close calls' extra questions. Nothing of the model is submitted while the window is open, so the epoch's questions aren't published while sellers are still being asked them.

   A seller that stops listing the model doesn't hold the window, and neither does one that a run would now skip although it still lists the model (it priced itself above the model's cap, fell under the buyer's reputation floor or lost ResponseAuth). Once its retry is due and a run's peer list from the buyer shows it no longer offers the model, or offers it but would be skipped, the retry is given up: the seller keeps the result it has, and the decision is logged, written to `<evidence>/epochs/<epoch>/retry-give-ups.json` and to the epoch's events (`retry-given-up`), and named in the window file (`givenUpSellers`). If the seller is listed again, and would be audited, before the window closes, it's audited as normal. A run that can't read the peer list, or whose list is out of date, gives nothing up. A close call waiting for its extra questions and a retry on our side are treated the same way, once the same spacing has passed.
3. **Closes:** once none of its sellers has anything left, or with less than 45 minutes left in the epoch. `submit` then sends the model's results in one audit. A seller that was tried but couldn't be decided is submitted as `UNDETERMINED`, as is a close call whose extra questions couldn't be asked.
4. **Late sellers:** a seller that came online after the window opened gets no result this epoch, not even `UNDETERMINED`. Its earlier verdict runs out as usual, and it is audited in the next epoch with new questions.

Confirmations of other auditors' `DIFF`s and the models you stand in for are audited as before: a stand-in model opens its own window when it is handed to you, and confirmations are submitted as soon as they are done. The exception is a confirmation on a model whose own window you still have open, for example as its stand-in: it waits for the window to close, since its evidence would publish the questions that window's sellers are still being asked. If your confirmation turn ends first, the next auditor is asked and your result is not sent. A seller that stops listing the model during a confirmation is given up the same way, and its `UNDETERMINED` is submitted, as after the last failed attempt.

## Running every epoch

Keep `antseed verifier watch` running (see [Keeping a verifier running](#keeping-a-verifier-running)). It starts each new epoch on its own. Running `run` and `submit` once per epoch is not enough: your own models get audited, but the `DIFF`s other auditors submit later wait for your confirmation, and after 12 hours they go to the next auditor. To drive it from cron instead, call `antseed verifier watch --once` every 10 minutes.

## Rewards

Auditors share the verification part of ANTS emissions by credits, in one pool per epoch that every verification method credits: one credit per model audit by default, at most once per payout address, model and epoch, or the amount the contract owner set for that model. An audit earns credit only when at least one seller in it has a staked pool. Billing audits earn credits into the same pool by the same rules, so `verifier rewards` shows and claims them together with the model audits' credits.

An epoch can be claimed as soon as it ends, so epoch 40 from the start of epoch 41. Each epoch is claimed on its own:

```bash
antseed verifier rewards --epochs 40            # credits and pending ANTS
antseed verifier rewards --epochs 40 --claim    # claim them
```

Only your payout address can claim. If it is another wallet than your auditor key, claim with that wallet: add `--recipient <its address> --keystore <its keystore>`. It needs a little ETH on Base for gas.

One payout address gets at most 20% of the budget per epoch, and the part above goes to the emissions reserve. See [Auditor rewards](/docs/model-verification#auditor-rewards).

## Configuration

All keys live in the `verifier` block of the config file. The most used:

| Key | Default | Meaning |
|---|---|---|
| `referenceEndpoint` | required | Where the genuine answers come from. See [Reference upstreams](#reference-upstreams) |
| `upstreams`, `models.<model>.upstream` | | Other sources for one model's genuine answers. See [Reference upstreams](#reference-upstreams) |
| `keystore` | | Keystore that signs `submit` and `rewards --claim` |
| `auditor` | data-dir identity | Your approved auditor address |
| `logQueryChunkBlocks` | 1000 | Most blocks one `eth_getLogs` request spans. A keyed RPC that accepts wider ranges needs fewer requests per scan |
| `auditPriceRatio` | 1 | Audit sellers priced up to this multiple of the upstream price |
| `diffHoldEpochs` | 1 | Epochs after a recorded `DIFF` in which the seller isn't audited. See [After a DIFF](#after-a-diff). Every auditor uses the same value |
| `tokenizerPrecheck` | true | Check how a seller counts input tokens before its questions: the tokenizer pre-check and the [input overhead check](#input-overhead-check). Every auditor uses the same value |
| `billing` | true | Run the [billing check](#billing-check) after a seller's questions. Every auditor uses the same value |
| `models.<model>.pricing` | | The model's upstream price, if not taken from OpenRouter |
