# @antseed/ant-agent

`AntAgentProvider` wraps a seller's `Provider`, adds a persona, guardrails and `antseed_*` tools to each request, and runs a tool loop against the inner provider. `antseed seller start` applies it when `seller.agentDir` is set. `@antseed/node` is used only for types.

## Inside

- `src/provider.ts` — the wrapper; picks an agent per request (exact service or model, then `'*'`).
- `src/loader.ts` — `loadAntAgent(dir)` reads `agent.json`, persona, knowledge and manifest tools.
- `src/system-prompt.ts`, `src/tools.ts`, `src/agent-loop.ts`, `src/sse-parser.ts` — prompt injection, tool handling, the buffered and streaming loops, SSE reassembly.
- `src/tool-call-filter.ts` — removes tool calls from streamed events: calls to tools that are not the agent's when buyer tools are dropped, and the agent's own calls on the final call.
- `src/sse-event.ts` — rewrites the JSON payloads of one SSE event, and keeps Anthropic block indices unique across upstream calls.
- A new built-in tool is an `AntAgentTool` in `tools.ts`, added in `resolveTools` (`provider.ts`). Name it without the prefix; `antseed_` is added on injection and stripped on execution.

| Rule | Enforced by |
| --- | --- |
| The agent's prompt comes first. The buyer's system prompt (Anthropic `system`, the first OpenAI `system` message, Responses `instructions`) follows, wrapped as client context, and then the agent's `scopeReminder` if it has one. Other buyer instructions (`developer` messages, later `system` messages) are neither wrapped nor followed by the reminder. | `src/system-prompt.test.ts` |
| With buyer tools allowed, a response mixing internal and buyer tool calls ends the loop and the internal call is not run, because a re-prompt would leave the buyer's call without a result. | `src/provider.test.ts`, `src/tools.test.ts` |
| `buyerTools` is `drop` by default when the agent has at least one guardrail, else `allow`. With `drop`, no buyer tool is sent upstream (`tools`, legacy `functions`) and no call to one reaches the buyer or is replayed. Every way out of both loops is filtered: streamed events, a JSON body returned from the stream path, the fallback after a stream error and the final call after `maxIterations`. Chat Completions custom tool calls (`type: 'custom'`, named under `custom`) and the native Responses call items count as calls. A turn that stopped only for such a call is ended, and when nothing is left to read the answer is `DROPPED_TOOL_CALL_NOTICE`: the buyer's proxy retries an empty answer on another seller or counts it against this one. A Responses stream gets the notice only on `response.completed`, also when the call appears only in that event's `output`; its events carry `sequence_number` when the upstream's do, and later events are renumbered. A new exit path needs the filter and a test. | `src/provider.test.ts`, `src/agent-loop.test.ts`, `src/tool-call-filter.test.ts`, `src/tools.test.ts` |
| Anthropic server tools and `mcp_servers` are never sent upstream: they run on the seller's key outside metering. A typed tool is dropped unless its type is a known client-run one, so a new client-run Anthropic tool needs an entry in `ANTHROPIC_CLIENT_TOOL_TYPE`. Responses hosted tools are outside this Anthropic-only filter and follow `buyerTools` alone: sent upstream with `allow`, removed with the rest of the buyer's tools with `drop`. | `src/tools.test.ts`, `src/provider.test.ts` |
| Discovery metadata is forwarded one field at a time, so a new `Provider` field needs its own line in `provider.ts`. | `src/provider.test.ts` |
| Sellers run `runAgentLoopStream`, not the buffered loop: the node passes stream callbacks on every request, and each round sets `stream: true`. | review only |
| Any path other than chat completions or responses is handled as Anthropic format. | review only |
| The `<!-- antseed-ant-agent -->` marker makes injection idempotent. When the agent has tools, a buyer `tool_choice` other than `auto` (and legacy `function_call`) is removed, so the agent's tools are always injected and callable. | `src/system-prompt.test.ts`, `src/tools.test.ts`, `src/provider.test.ts` |
| The final call after `maxIterations` never sends the buyer an `antseed_*` call, streamed or as JSON, and the stream still ends as a finished turn. If that leaves nothing to read, the answer is `UNFINISHED_ANSWER_NOTICE`. A Responses request whose `input` is a string keeps it as a user message when a tool round is replayed. Anthropic content block indices are unique across the upstream calls of one message. | `src/agent-loop.test.ts`, `src/tool-call-filter.test.ts` |
| A non-JSON body or no matching agent passes through unchanged; a throwing or unknown tool becomes an error tool result, never a failed request. | `src/provider.test.ts`, `src/tools.test.ts` |
| The buffered loop strips `antseed_*` calls from the final response, even after max iterations. Anthropic array system prompts keep the last buyer `cache_control`. | `src/provider.test.ts`, `src/system-prompt.test.ts` |

## Connections

- Peer of `@antseed/node` for `Provider` types (`packages/node/src/interfaces/seller-provider.ts`); a change to that interface lands here too.
- Used by `apps/cli/src/cli/commands/seller/start.ts` (wraps every provider; `seller.agentDir` resolved in `apps/cli/src/config/loader.ts`) and `apps/cli/src/cli/commands/agent.ts` (`antseed agent dev`). Health checks probe the unwrapped provider; keep that pairing.
- `deploy/tee-seller/package-lock.json` pins a published version, so a fix reaches that image only after a release and a lockfile update.

## Traps

- Discovery fields were dropped twice (`serviceCapabilities`, `serviceUnitBillingModels`), so agent sellers announced no capabilities or unit billing. Forward every new `Provider` field.
- After `maxIterations` both loops make one more call with the `antseed_*` tools still in the body. No tool runs after it, so `antseed_*` calls are removed from that answer (`stripUnrunToolCalls`, and the `internal` / `all` stream filters); if the model only called a tool, the buyer reads `UNFINISHED_ANSWER_NOTICE`. The non-streaming fallback after a stream error ends the same way.
- One buyer-facing Anthropic message is built from several upstream calls, each numbering its content blocks from 0. `createBlockIndexShift` renumbers them; a path that forwards events without it sends duplicate indices. Responses `output_index` and `sequence_number` values are not renumbered across calls, only within one.
- The buyer-tool stream filter passes an event through when its `data:` payload is not a JSON object. That is right for `[DONE]` and keep-alives, and it means a malformed upstream event is not filtered.
- If `handleRequestStream` throws, the stream falls back to `inner.handleRequest` and sends the JSON body as one chunk, possibly after SSE went out.
- Stream suppression is substring matching on chunk text; a tool name split across chunks leaks.
- In OpenAI format the system `content` is assumed to be a string; a content-parts array becomes `[object Object]`.
- Manifest tools run seller-supplied code in the seller process via `import()`.

**Ask first:** the order or wrapping of the injected prompt (it changes every agent's answers); the `antseed_` prefix or the injection marker; a new request format, which touches `tools.ts`, `system-prompt.ts`, `agent-loop.ts` and `sse-parser.ts`; the `agent.json` manifest shape.

**Prove it:** `pnpm --filter @antseed/ant-agent test` and `typecheck`. The streaming tests mock JSON bodies and `antseed agent dev` uses the buffered loop, so neither proves a streaming change. Add a test that feeds real SSE chunks through `runAgentLoopStream`. A change to wrapping or `agentDir` also runs the CLI's `src/config/loader.test.ts`.
