# @antseed/api-adapter

HTTP-level format translation between LLM API protocols. Converts requests and responses between Anthropic Messages, OpenAI Chat Completions, and OpenAI Responses — without any network calls.

## Supported Protocols

| Protocol | Identifier |
|---|---|
| Anthropic Messages | `anthropic-messages` |
| OpenAI Chat Completions | `openai-chat-completions` |
| OpenAI Responses | `openai-responses` |
| OpenAI Completions (legacy) | `openai-completions` |

## Transform Matrix

Request transforms use a small internal canonical request model so shared
fields, messages, tools, and tool results are normalized once and rendered to
the target protocol. Response success payloads use the same canonical response
shape where possible. Streaming adapters use the same hub pattern with
protocol-specific stream normalizers and renderers.

```
anthropic-messages  ⟷  openai-chat-completions
openai-responses    ⟷  openai-chat-completions
anthropic-messages  ⟷  openai-responses
```

## Usage

### Detect what protocol an incoming request speaks

```ts
import { detectRequestServiceApiProtocol } from '@antseed/api-adapter';

const protocol = detectRequestServiceApiProtocol(request);
// → 'anthropic-messages' | 'openai-chat-completions' | 'openai-responses' | null
```

### Select a target protocol given what a provider supports

```ts
import { selectTargetProtocolForRequest } from '@antseed/api-adapter';

const selection = selectTargetProtocolForRequest('anthropic-messages', ['openai-chat-completions']);
// → { targetProtocol: 'openai-chat-completions', requiresTransform: true }

const passthrough = selectTargetProtocolForRequest('anthropic-messages', ['anthropic-messages']);
// → { targetProtocol: 'anthropic-messages', requiresTransform: false }

const reverse = selectTargetProtocolForRequest('openai-responses', ['anthropic-messages']);
// → { targetProtocol: 'anthropic-messages', requiresTransform: true }
```

### Transform a request before forwarding to a provider

```ts
import {
  transformRequest,
} from '@antseed/api-adapter';

// Buyer sent an Anthropic request; provider only speaks OpenAI Chat
const result = transformRequest(incomingRequest, {
  from: 'anthropic-messages',
  to: 'openai-chat-completions',
});
if (result) {
  const { request, streamRequested, requestedModel } = result;
  // forward `request` to the provider
}

// Buyer sent an Anthropic request; provider only speaks OpenAI Responses
const responsesResult = transformRequest(incomingRequest, {
  from: 'anthropic-messages',
  to: 'openai-responses',
});
```

### Transform a non-streaming response back to the original protocol

```ts
import {
  transformResponse,
} from '@antseed/api-adapter';

// Provider returned an OpenAI Chat response; buyer expects Anthropic
const adapted = transformResponse(providerResponse, {
  from: 'openai-chat-completions',
  to: 'anthropic-messages',
  streamRequested: false,
  fallbackModel: 'claude-sonnet',
});

// Provider returned an OpenAI Responses response; buyer expects Anthropic
const adaptedFromResponses = transformResponse(providerResponse, {
  from: 'openai-responses',
  to: 'anthropic-messages',
  streamRequested: false,
  fallbackModel: 'claude-sonnet',
});
```

### Adapt a streaming response incrementally

For streaming responses, create an adapter once per request and feed it chunks as they arrive.

```ts
import { createStreamingAdapter } from '@antseed/api-adapter';

const adapter = createStreamingAdapter({
  from: 'openai-chat-completions',
  to: 'anthropic-messages',
  fallbackModel: 'claude-sonnet',
});
if (!adapter) throw new Error('Unsupported stream transform');

// On first response headers:
const startResponse = adapter.adaptStart(providerResponse);
// startResponse.headers['content-type'] === 'text/event-stream'
// Forward startResponse.body when non-empty (providers may send initial SSE events with headers)

// On each incoming SSE chunk:
const outChunks = adapter.adaptChunk(incomingChunk);
// outChunks is an array of SerializedHttpResponseChunk in Anthropic SSE format
```

The same pattern applies for any supported stream transform between Anthropic
Messages, OpenAI Chat Completions, and OpenAI Responses.

Every adapted stream ends exactly once, in the target protocol's own way. The
source's ending (`message_stop` or a stop reason, a `finish_reason` or
`[DONE]`, `response.completed` or `response.incomplete`) becomes the target's.
A failure (an `event: error` frame, an error event, `response.failed`) becomes
the target's failure: an `error` event for Messages, `response.failed` for
Responses, and a data line with an `error` object and no `[DONE]` for Chat
Completions. Nothing the source sends after its ending reaches the client.
Pass the stream's last chunk with `done: true`. That is where a stream that
stopped without saying how it ended is reported as cut off, and where a Chat
Completions source's finish is rendered, so without it neither gets an ending.

One ending is changed on purpose: an answer with no text and no tool call whose
finish reason is a normal end (`stop` / `end_turn`, `tool_calls` / `tool_use`,
or none — nothing at all, only reasoning, or only whitespace) reaches a
streaming Responses client as `response.failed` with `server_error`, not as an
empty `response.completed`, letting the client retry instead of ending its turn
silently. This holds for a stream and for a whole answer rendered as one
(`transformResponse` with `streamRequested`). A stop at the output or context
limit (`length` / `max_tokens` / `model_context_window_exceeded`) or by a
content filter stays `incomplete`, an explicit `stop_sequence` or `pause_turn`
retains its own outcome, and a refusal stays an answer. The streaming adapter's
`outcome()` reports the canonical terminal verdict
(`'completed'`, `'incomplete'`, `'no_answer'`, `'error'`, `'cut_off'`, or
`null` until the stream ends — for a Responses client `'no_answer'` ends the
stream as `response.failed`, while Messages and Chat Completions clients still
receive their normal closing frames).

## API Reference

### Protocol detection & routing

```ts
detectRequestServiceApiProtocol(request): ServiceApiProtocol | null
inferProviderDefaultServiceApiProtocols(providerName): ServiceApiProtocol[]
selectTargetProtocolForRequest(requestProtocol, supportedProtocols): TargetProtocolSelection | null
```

`inferProviderDefaultServiceApiProtocols` maps well-known provider names (`'anthropic'`, `'claude-code'`, `'claude-oauth'`, `'openai'`, `'local-llm'`) to their default protocols.

### Requests

```ts
transformRequest(request, { from, to, streamRequested, chatCacheControl, targetInputModalities }): ServiceApiRequestTransformResult | null
```

`from` and `to` currently support `anthropic-messages`, `openai-chat-completions`, and `openai-responses`. Unsupported protocols return `null`.

`targetInputModalities` lists the input modalities the target service announces (`'text'`, `'image'`, `'pdf'`). Omitted means unknown and forwards all media; `[]` accepts no attachments. When given, a translated request keeps only the tool-result attachments listed, and a tool result keeps its text either way. Without `'pdf'`, the inline PDF of a user turn that also holds other content is removed, and a PDF-only fragment split off a Messages user turn with a tool result is dropped. A PDF-only user turn of its own is still sent, so the upstream answers with its own error, while routing prefers a service that takes PDFs (see `requestAttachmentModalities`). Ordinary user images are never filtered. Native requests are never filtered.

Chat Completions tool messages take text only, so a tool result's images and PDFs follow the tool replies in one user message, each introduced by an adapter-written label (`Media from tool result 2:`) that numbers the result within its batch; call IDs and tool names never go into that text. Chat Completions and Messages need tool results right after their calls, so content sent between a call and its result is moved after the results, except assistant text sent before the first result, which stays with its call. Chat Completions assistant messages take text only, so their media are left out.

`chatCacheControl` is off by default. When set to `true` for an `openai-chat-completions` target, it keeps the Anthropic-style `cache_control: { type: 'ephemeral' }` breakpoints the client declared (including request-level `cache_control` and validated `ttl` of `'5m'` or `'1h'`; any other `ttl` value is omitted) on the exact system blocks, message content parts, tool results, and tool definitions without synthesizing new ones. A marked tool call with no text beside it is not carried (Chat Completions has no place for it), nor is one on a tool result with media or on a message moved after tool replies. Strict OpenAI-compatible upstreams may reject `cache_control` or content-part arrays on text-only `system`, `assistant`, or `tool` messages, and the adapter does not retry without them.

`transformRequest`'s result carries `includeReasoning`: the client asked for the model's reasoning. That is a Responses request whose `include` lists `reasoning.encrypted_content`, a Chat Completions request that names a `reasoning_effort` other than `none`, or a Messages request with `thinking` `enabled` or `adaptive`. Pass it to `transformResponse` and `createStreamingAdapter`; without it, reasoning a seller wrote on its own is left out. With it:

- A Responses client gets a chat model's reasoning as a `reasoning` item, first in `output`, tagged with the model the request asked for, or the seller's label when it named none (`encrypted_content: "antseed.reasoning.v1:<model>"`).
- A Messages client gets it as a `thinking` block ahead of the answer, signed `antseed.reasoning.v1:<model>#<response id>`.
- A Chat Completions client gets it as `reasoning_content`.

When the client sends the item or the `thinking` block back in a request for that same model, ignoring case and a provider prefix, its text goes to the model as `reasoning_content`; for any other model it is dropped. `withoutAdapterReasoningItems(request)` removes these items from a Responses request bound for a Responses seller, and `withoutAdapterThinkingBlocks(request)` removes these `thinking` blocks from a Messages request bound for a Messages seller. Neither changes anything else.

```ts
requestAttachmentModalities(from, body): readonly ('image' | 'pdf')[]
renderRequestBodyAsOpenAIChat(from, body): Record<string, unknown> | null
```

`requestAttachmentModalities` lists the attachments routing prefers a service to accept: tool-result images and PDFs, and the PDF of any user turn, including a PDF-only turn that is forwarded either way. Ordinary user images are not listed. The buyer proxy's automatic routing, and its order for a routing service's recommendations, prefer eligible routes whose service accepts them.

`renderRequestBodyAsOpenAIChat` renders a request as a plain Chat Completions body (IRP ranking sends it). It leaves out tool-result attachments and inline PDFs, and from Messages every `document` block (text and structured documents too, also inside tool results); it keeps ordinary user images and tool-reply text, and copies a Chat Completions body as it is.

### Responses

```ts
transformResponse(response, { from, to, streamRequested, fallbackModel }): SerializedHttpResponse | null
transformResponseWithOutcome(response, { from, to, streamRequested, fallbackModel }): ServiceApiResponseTransformResult | null
```

`from` and `to` currently support `anthropic-messages`, `openai-chat-completions`, and `openai-responses`. Unsupported protocols return `null`. When `streamRequested` is true, a successful non-stream provider response is rendered as target-protocol SSE. `transformResponseWithOutcome` returns `{ response, noAnswer? }`, where `noAnswer` reports the adapter's canonical no-answer verdict for any translated 2xx JSON answer.

### Streaming

```ts
createStreamingAdapter({ from, to, fallbackModel }): StreamingResponseAdapter | null
```

Returns a per-request adapter for streaming response chunks, or `null` for unsupported or same-protocol paths.

### Types

```ts
interface SerializedHttpRequest {
  requestId: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

interface SerializedHttpResponse {
  requestId: string;
  statusCode: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

interface SerializedHttpResponseChunk {
  requestId: string;
  data: Uint8Array;
  done: boolean;
}

interface ServiceApiResponseTransformResult {
  response: SerializedHttpResponse;
  noAnswer?: boolean;
}

type StreamingResponseOutcome = 'completed' | 'incomplete' | 'no_answer' | 'error' | 'cut_off';

interface StreamingResponseAdapter {
  adaptStart(response: SerializedHttpResponse): SerializedHttpResponse;
  adaptChunk(chunk: SerializedHttpResponseChunk): SerializedHttpResponseChunk[];
  outcome?(): StreamingResponseOutcome | null;
}
```

## File Structure

```
src/
  canonical.ts        Internal normalized request/response shape + protocol renderers
  request-transform.ts Generic request transform entry point
  utils.ts            Shared helpers: encode/decode, SSE parsing, toStringContent
  detect.ts           Protocol detection and target selection
  anthropic.ts        Anthropic Messages ↔ OpenAI Chat transforms + streaming adapter
  openai-responses.ts OpenAI Responses ↔ OpenAI Chat transforms + streaming adapter
  types.ts            Shared types (SerializedHttpRequest/Response, ServiceApiProtocol)
  index.ts            Public re-exports
```
