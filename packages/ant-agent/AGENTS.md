# @antseed/ant-agent

`AntAgentProvider` wraps a seller's `Provider`, adds a persona, guardrails and `antseed_*` tools to each request, and runs a tool loop against the inner provider. `antseed seller start` applies it when `seller.agentDir` is set. `@antseed/node` is used only for types.

## Inside

- `src/provider.ts` — the wrapper; picks an agent per request (exact service or model, then `'*'`).
- `src/loader.ts` — `loadAntAgent(dir)` reads `agent.json`, persona, knowledge and manifest tools.
- `src/system-prompt.ts`, `src/tools.ts`, `src/agent-loop.ts`, `src/buyer-stream.ts`, `src/sse-parser.ts` — prompt injection, tool handling, the buffered and streaming loops, the stream the buyer sees, SSE reassembly.
- A new built-in tool is an `AntAgentTool` in `tools.ts`, added in `resolveTools` (`provider.ts`). Name it without the prefix; `antseed_` is added on injection and stripped on execution.

| Rule | Enforced by |
| --- | --- |
| The agent's prompt comes first. The buyer's system prompt follows, wrapped as client context. | `src/system-prompt.test.ts` |
| A response mixing internal and buyer tool calls ends the loop and the internal call is not run, because a re-prompt would leave the buyer's call without a result. | `src/provider.test.ts`, `src/tools.test.ts`, `src/agent-loop.test.ts` |
| A round that was cut short, or that has a call with malformed arguments, also ends the loop and runs no tool. Empty arguments of a finished response count as `{}`. | `src/tools.test.ts`, `src/agent-loop.test.ts` |
| A stream runs tools only after it said that it finished. The first signal counts: an error event before it stops the tools, one after it does not. The signals are every choice's `finish_reason` or `[DONE]` (some Chat Completions providers send only that), Anthropic's `stop_reason` or `message_stop`, a Responses end event. `packages/api-adapter` reads the same signals. The relay resolves a broken stream like a whole one, so valid arguments prove nothing. A round that left a call open runs none either: an Anthropic `tool_use` block without its `content_block_stop`, or a Responses call without its `output_item.done` that the end event does not list. Of several Chat Completions choices, one with an answer or a buyer call is finished and stays as it is; the next round goes on from the first of the others. A Responses call of another type than `function_call` is the buyer's, whatever its name. | `src/agent-loop.test.ts` |
| The buyer reads all streamed rounds as one response: indexes go on, a Responses stream keeps one ID and ends with the output of every round, and one that is stored, or may be, ends with the ID of the last round. Responses text that upstream sent only with a finished item or response goes out as text events, as `packages/api-adapter` skips it once any text was streamed. | `src/agent-loop.test.ts` |
| A Responses client can only add text to an announced item and part, so both are announced before the first text even if upstream did not. Other events of an unknown item wait for the finished item, which may be an internal call. | `src/agent-loop.test.ts` |
| Responses envelopes echo the request. The buyer gets their own `instructions` and `tool_choice` back and no `antseed_*` tools, in streams and in JSON. | `src/agent-loop.test.ts` |
| Once an SSE stream is open, a plain JSON answer goes out as the events of its format, and any other body as an `error` event with the upstream's type and code but not its message. Before that, the whole response is returned. | `src/agent-loop.test.ts` |
| Discovery metadata is forwarded one field at a time, so a new `Provider` field needs its own line in `provider.ts`. | `src/provider.test.ts` |
| Sellers run `runAgentLoopStream`, not the buffered loop: the node passes stream callbacks on every request, and each round sets `stream: true`. | review only |
| Any path other than chat completions or responses is handled as Anthropic format. | review only |
| The `<!-- antseed-ant-agent -->` marker makes injection idempotent. A forced `tool_choice` skips tool injection. | `src/system-prompt.test.ts`, `src/tools.test.ts` |
| A non-JSON body or no matching agent passes through unchanged; a throwing or unknown tool becomes an error tool result, never a failed request. | `src/provider.test.ts`, `src/tools.test.ts` |
| Both loops strip `antseed_*` calls from the final response, even after max iterations. The streaming loop strips them from the returned body too, which the node sends when no stream was started. Anthropic array system prompts keep the last buyer `cache_control`. | `src/provider.test.ts`, `src/agent-loop.test.ts`, `src/system-prompt.test.ts` |

## Connections

- Peer of `@antseed/node` for `Provider` types (`packages/node/src/interfaces/seller-provider.ts`); a change to that interface lands here too.
- Used by `apps/cli/src/cli/commands/seller/start.ts` (wraps every provider; `seller.agentDir` resolved in `apps/cli/src/config/loader.ts`) and `apps/cli/src/cli/commands/agent.ts` (`antseed agent dev`). Health checks probe the unwrapped provider; keep that pairing.
- `deploy/tee-seller/package-lock.json` pins a published version, so a fix reaches that image only after a release and a lockfile update.

## Traps

- Discovery fields were dropped twice (`serviceCapabilities`, `serviceUnitBillingModels`), so agent sellers announced no capabilities or unit billing. Forward every new `Provider` field.
- After `maxIterations` both loops make one more call that must answer without the agent's tools: `disableInternalTools` takes them out, or sets `tool_choice` to `none` if the buyer has no tools of their own, as Anthropic refuses tool results without a tool list. An internal call that comes anyway is hidden and not run.
- If `handleRequestStream` throws in an ordinary tool round before that round sent any data, the loop retries once without streaming, through `inner.handleRequest`, and does not run the tool calls of that answer. An error after data, or in the final call after `maxIterations`, is rethrown without a retry, and the node ends the buyer's stream with it.
- In OpenAI format the system `content` is assumed to be a string; a content-parts array becomes `[object Object]`.
- Manifest tools run seller-supplied code in the seller process via `import()`.

**Ask first:** the order or wrapping of the injected prompt (it changes every agent's answers); the `antseed_` prefix or the injection marker; a new request format, which touches `tools.ts`, `system-prompt.ts`, `agent-loop.ts`, `buyer-stream.ts` and `sse-parser.ts`; the `agent.json` manifest shape.

**Prove it:** `pnpm --filter @antseed/ant-agent test` and `typecheck`. `antseed agent dev` and `src/provider.test.ts` do not prove a streaming change: the first uses the buffered loop, the second mocks JSON bodies. Extend the cases in `src/agent-loop.test.ts`, which feed real SSE chunks through `runAgentLoopStream`. A change to wrapping or `agentDir` also runs the CLI's `src/config/loader.test.ts`.
