# @antseed/ant-agent

`AntAgentProvider` wraps a seller's `Provider`, adds a persona, guardrails and `antseed_*` tools to each request, and runs a tool loop against the inner provider. `antseed seller start` applies it when `seller.agentDir` is set. From `@antseed/node` it uses types, `usageForBilling`, the reader buyer and seller bill by, `readEventData`, how it reads the lines of an event, `boundedUsage`, the most a buyer counts for one request, and `outputBudget`, the output part of it.

## Inside

- `src/provider.ts` — the wrapper; picks an agent per request (exact service or model, then `'*'`).
- `src/loader.ts` — `loadAntAgent(dir)` reads `agent.json`, persona, knowledge and manifest tools.
- `src/system-prompt.ts`, `src/tools.ts`, `src/agent-loop.ts`, `src/sse-parser.ts`, `src/agent-calls.ts`, `src/visibility.ts` — prompt injection, tool handling, the buffered and streaming loops, SSE reassembly, taking the agent's calls out of a stream, whether that leaves anything for the buyer.
- A new built-in tool is an `AntAgentTool` in `tools.ts`, added in `resolveTools` (`provider.ts`). Name it without the prefix; `antseed_` is added on injection and stripped on execution.

| Rule | Enforced by |
| --- | --- |
| The agent's prompt comes first. The buyer's system prompt follows, wrapped as client context. | `src/system-prompt.test.ts` |
| A response mixing internal and buyer tool calls ends the loop and the internal call is not run, because a re-prompt would leave the buyer's call without a result. In chat that is a call in any choice: the loop parses only the first one, so it asks `AgentCallFilter` before it runs a tool. | `src/provider.test.ts`, `src/tools.test.ts`, `src/usage-regressions.test.ts` |
| Discovery metadata is forwarded one field at a time, so a new `Provider` field needs its own line in `provider.ts`. | `src/provider.test.ts` |
| Sellers run `runAgentLoopStream`, not the buffered loop: the node passes stream callbacks on every request, and each round sets `stream: true`. | review only |
| Any path other than chat completions or responses is handled as Anthropic format. | review only |
| The `<!-- antseed-ant-agent -->` marker makes injection idempotent. A forced `tool_choice` skips tool injection. | `src/system-prompt.test.ts`, `src/tools.test.ts` |
| A non-JSON body or no matching agent passes through unchanged; a throwing or unknown tool becomes an error tool result, never a failed request. | `src/provider.test.ts`, `src/tools.test.ts` |
| The buffered loop strips `antseed_*` calls from the final response, even after max iterations. The response keeps its finish reason or status, unless that named the stripped call. Anthropic array system prompts keep the last buyer `cache_control`. | `src/provider.test.ts`, `src/system-prompt.test.ts` |

## Connections

- Peer of `@antseed/node` for `Provider` types (`packages/node/src/interfaces/seller-provider.ts`); a change to that interface lands here too.
- Used by `apps/cli/src/cli/commands/seller/start.ts` (wraps every provider; `seller.agentDir` resolved in `apps/cli/src/config/loader.ts`) and `apps/cli/src/cli/commands/agent.ts` (`antseed agent dev`). Health checks probe the unwrapped provider; keep that pairing.
- `deploy/tee-seller/package-lock.json` pins a published version, so a fix reaches that image only after a release and a lockfile update.

## Traps

- Discovery fields were dropped twice (`serviceCapabilities`, `serviceUnitBillingModels`), so agent sellers announced no capabilities or unit billing. Forward every new `Provider` field.
- After the last tool round, also with `maxIterations: 0`, both loops make one more call. Nothing runs a tool after it, so `withoutAgentTools` takes the `antseed_*` tools out, or forbids tools if the buyer sent none. An upstream can call them all the same, so its events go through `AgentCallFilter` and the usage accounting (`AnswerEnd`) like those of every other call: calls of the agent's tools hidden, counts bounded, the total in the last report. No tool round can follow it, so what comes after such a call is sent at once.
- A buyer pays for four times the output limit of its request. A tool round starts only if there is room for it and for an answer after it, both of full length (`hasRoomForRound`), so an agent whose calls write much gets fewer rounds than `maxIterations`. Never lower the output limit of a call instead: any call can turn out to be the answer.
- If `handleRequestStream` throws before the buyer has a part of the answer, the loop retries through `inner.handleRequest` and ends like any other answer: as events if the stream began, with the opening event if the buyer has the headers only, else as the retry returned it. After a part of the answer it sends a failure event and does not retry; the call after the last tool round throws there.
- No answer of an agent reports more input or output than a buyer counts for one request (`boundedUsage` in `packages/buyer-core/src/estimated-usage.ts`, called in `src/usage.ts`), not even in an early event such as `message_start`: buyer and seller bill by the largest report of a stream. Raising that bound raises what agents claim, and buyers already released would refuse it: raise it only for buyers that say they accept more.
- Streams are read event by event. What the loop runs a tool from and what it hides from the buyer has to come from the same reading (`readEvent` in `src/sse-parser.ts`): a second way to read an event shows the buyer calls that the loop runs. JSON next to other text in one event becomes an event of its own (`separateEvents`).
- Every call that completes adds what `usageForBilling` counts for it, which for a chat call without a usage report is an estimate: of a tool round from the request the upstream got, of the answer from the buyer's request. A call that breaks off or fails adds nothing. An answer that only calls the agent's tools costs its own call, one with anything else for the buyer next to them (text, reasoning that is shown, a result) costs every call, also if it was cut off. `readAnswer` in `src/visibility.ts` decides that from what `AgentCallFilter` or `stripInternalToolCalls` leaves of the answer, so never read the upstream's answer a second way for it. The last report of the first kind says all of its own call: the buyer may have got a larger count from a round before.
- A usage report that is sent while its call goes on is marked `estimated`, because the call can still fail and buyer and seller bill the largest report that is not an estimate. That includes the one in `message_start`, so the last report of a Messages stream always has the input too.
- A call that names no content type is held until its first text tells JSON from events (`streamCall` in `src/agent-loop.ts`): JSON waits for the outcome of the call and is never forwarded as it comes.
- A call of the agent's tool that is cut off never runs, and never goes into the next request: an upstream refuses a call without a result. Cut off is a Responses call with `status: incomplete`, a Messages block that does not end or that is last and empty at `max_tokens`, any call whose arguments are no JSON object, and a chat stream that repeats a call's id with another name or with more arguments: nothing runs then. A Responses call in progress runs only if the answer completed.
- A stream that ends the loop with a call of the agent's tool in it still reaches the buyer to its end, without that call (`AgentCallFilter`). What follows the call moves up, because clients place the parts of an answer by their index. A part keeps the place of its first event. In chat an index can be used again, so a call is known by its index and id, and a part without an id belongs to the last call at its index. A call without a name yet is held back with all that follows, and arguments that name no call are dropped once the agent's tool was called: they could be its own. The agent's tools are functions, so a chat call of another type (`custom`) is the buyer's, also before it has a name. If the stream also calls one of the buyer's tools, it costs every call of the loop, like the same answer in JSON.
- Count what the upstream answered, not what the buyer sees of it: a call of the agent's tool that is stripped from the answer was generated too (`original` in `LoopUsage.finish`). Without a usage report buyer and seller estimate a chat answer from its text, so one that hides a call gets a report with the estimate of the original.
- When the loop ends an open stream with a failure of its own, it returns a status of 400 or more. The node charges nothing for that, and signs the status the stream began with.
- In OpenAI format the system `content` is assumed to be a string; a content-parts array becomes `[object Object]`.
- Manifest tools run seller-supplied code in the seller process via `import()`.

**Ask first:** the order or wrapping of the injected prompt (it changes every agent's answers); the `antseed_` prefix or the injection marker; a new request format, which touches `tools.ts`, `system-prompt.ts`, `agent-loop.ts` and `sse-parser.ts`; the `agent.json` manifest shape.

**Prove it:** `pnpm --filter @antseed/ant-agent test` and `typecheck`. The streaming tests mock JSON bodies and `antseed agent dev` uses the buffered loop, so neither proves a streaming change. Add a test that feeds real SSE chunks through `runAgentLoopStream`. A change to wrapping or `agentDir` also runs the CLI's `src/config/loader.test.ts`.
