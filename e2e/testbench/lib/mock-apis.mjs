// The APIs the testbench mock answers a scripted request in (see `MOCK_SCRIPTS` in mock.mjs): what each request says,
// and each scripted reply written in the API's own shapes, whole or streamed. A seller of each API is a testbench
// seller whose plugin speaks it: `openai` for Chat Completions, `anthropic` for Messages and `openai-responses` for
// Responses (its Codex backend path, `/codex/responses`, and `/v1/responses`).
//
// The shapes come from each API's reference and SDK types:
// - Chat Completions: `ChatCompletion` and `ChatCompletionChunk` in openai; a stream ends with `data: [DONE]`.
// - Messages: `Message`, `Usage` and the stream events of platform.claude.com/docs/en/build-with-claude/streaming
//   (message_start, content_block_start/delta/stop, message_delta, message_stop); `cache_read_input_tokens` is not
//   part of `input_tokens`. An error body is `{ type: 'error', error: { type, message } }` (`ErrorResponse`).
// - Responses: `Response` and the stream events of developers.openai.com/api/reference/resources/responses
//   (response.created, response.output_item.added/done, response.content_part.added/done, response.output_text.delta,
//   response.function_call_arguments.delta/done, response.completed or response.incomplete). `cached_tokens` are part of
//   `input_tokens`. A Responses stream ends at its last response event, with no `[DONE]`.

export const MOCK_APIS = ['chat', 'messages', 'responses'];

/** The API a POST path speaks, or null. */
export function apiOfPath(path) {
  if (path === '/v1/chat/completions') return 'chat';
  if (path === '/v1/messages') return 'messages';
  if (path === '/v1/responses' || path === '/codex/responses') return 'responses';
  return null;
}

/** The text of a message's content in any of the APIs: a string, or its text parts joined. */
export function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  return content.filter((part) => ['text', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string').map((part) => part.text).join('');
}

/**
 * What a request says, the same way in every API: the text that carries its markers (`content`), the last user
 * turn's text (`prompt`), its output limit and the field it came in, the tools it offers as `{ name, schema }`, the
 * structured output it asks for as `{ name, schema, strict }`, and the turns it sends (`messages`, as sent).
 */
export function readUpstreamRequest(api, body) {
  if (api === 'messages') {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const format = body.output_config?.format;
    return {
      content: JSON.stringify(body.messages ?? ''),
      // A user turn that only returns tool results says nothing new: the prompt is the last one with text.
      prompt: contentText(messages.findLast((message) => message?.role === 'user' && Boolean(contentText(message.content)))?.content),
      maxTokens: body.max_tokens ?? null,
      limitField: body.max_tokens !== undefined ? 'max_tokens' : null,
      toolsOffered: Array.isArray(body.tools) ? body.tools.map((tool) => ({ name: tool?.name, schema: tool?.input_schema })) : null,
      format: format?.type === 'json_schema' ? { name: null, schema: format.schema, strict: null } : null,
      messages: body.messages,
      system: body.system ?? null,
      toolHistory: readToolHistory(api, body),
    };
  }
  if (api === 'responses') {
    const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : Array.isArray(body.input) ? body.input : [];
    const format = body.text?.format;
    return {
      content: JSON.stringify(body.input ?? ''),
      prompt: contentText(input.findLast((item) => item?.role === 'user' && (item.type === undefined || item.type === 'message'))?.content),
      maxTokens: body.max_output_tokens ?? null,
      limitField: body.max_output_tokens !== undefined ? 'max_output_tokens' : null,
      toolsOffered: Array.isArray(body.tools) ? body.tools.filter((tool) => tool?.type === 'function').map((tool) => ({ name: tool.name, schema: tool.parameters })) : null,
      format: format?.type === 'json_schema' ? { name: format.name ?? null, schema: format.schema, strict: format.strict ?? null } : null,
      messages: body.input,
      system: body.instructions ?? null,
      toolHistory: readToolHistory(api, body),
    };
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const format = body.response_format;
  const limitField = body.max_completion_tokens !== undefined ? 'max_completion_tokens' : body.max_tokens !== undefined ? 'max_tokens' : null;
  return {
    content: JSON.stringify(body.messages ?? ''),
    prompt: contentText(messages.findLast((message) => message?.role === 'user')?.content),
    maxTokens: body.max_completion_tokens ?? body.max_tokens ?? null,
    limitField,
    toolsOffered: Array.isArray(body.tools) ? body.tools.map((tool) => ({ name: tool?.function?.name, schema: tool?.function?.parameters })) : null,
    format: format?.type === 'json_schema' ? { name: format.json_schema?.name ?? null, schema: format.json_schema?.schema, strict: format.json_schema?.strict ?? null } : null,
    messages: body.messages,
    system: null,
    toolHistory: readToolHistory(api, body),
  };
}

/**
 * The tool calls and tool results a request's history holds, in order, the same way in every API:
 * `{ kind: 'call', id, name, arguments }` (arguments as a JSON string) and `{ kind: 'result', id, text }`.
 */
export function readToolHistory(api, body) {
  const history = [];
  const resultText = (content) => typeof content === 'string' ? content : contentText(content) ?? '';
  if (api === 'messages') {
    for (const message of Array.isArray(body.messages) ? body.messages : []) {
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        if (block?.type === 'tool_use') history.push({ kind: 'call', id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) });
        if (block?.type === 'tool_result') history.push({ kind: 'result', id: block.tool_use_id, text: resultText(block.content) });
      }
    }
  } else if (api === 'responses') {
    for (const item of Array.isArray(body.input) ? body.input : []) {
      if (item?.type === 'function_call') history.push({ kind: 'call', id: item.call_id, name: item.name, arguments: item.arguments });
      if (item?.type === 'function_call_output') history.push({ kind: 'result', id: item.call_id, text: resultText(item.output) });
    }
  } else {
    for (const message of Array.isArray(body.messages) ? body.messages : []) {
      for (const call of Array.isArray(message?.tool_calls) ? message.tool_calls : []) history.push({ kind: 'call', id: call.id, name: call.function?.name, arguments: call.function?.arguments });
      if (message?.role === 'tool') history.push({ kind: 'result', id: message.tool_call_id, text: resultText(message.content) });
    }
  }
  return history;
}

/** The tool names a request offers, in order. */
export const offeredToolNames = (request) => (request.toolsOffered ?? []).map((tool) => tool.name).filter((name) => typeof name === 'string');

/** An upstream error answer in the API's own shape: a rate limit (429) or a server error (500). */
export function errorReply(api, kind) {
  const rateLimited = kind === 'rate-limited';
  const status = rateLimited ? 429 : 500;
  const message = rateLimited ? 'Rate limit reached for requests' : 'The server had an error while processing your request';
  const body = api === 'messages'
    ? { type: 'error', error: { type: rateLimited ? 'rate_limit_error' : 'api_error', message } }
    : { error: { message, type: rateLimited ? 'requests' : 'server_error', param: null, code: rateLimited ? 'rate_limit_exceeded' : null } };
  return { status, headers: { 'content-type': 'application/json', ...(rateLimited ? { 'retry-after': '1' } : {}) }, body };
}

const STOP_REASONS = { stop: 'end_turn', tool_calls: 'tool_use', length: 'max_tokens', content_filter: 'refusal' };

/**
 * Writes a scripted reply (`reply` from scriptedReply in mock.mjs: its text, tool calls, Chat Completions finish
 * reason and usage) in `api`'s shapes, and returns how it ended: `ok`, `disconnect` (`fail`: the connection drops
 * after some of the answer) or `no-finish` (the stream ends cleanly before its last event). `compact` writes SSE fields
 * with no space after the colon. `pauseMs` waits that long after the first piece of text, mid-answer.
 */
export async function writeScripted(api, { response, reply, script, id, model, stream, compact, reportsUsage, includeUsage, pauseMs = 0, sleep }) {
  const created = Math.floor(Date.now() / 1000);
  const { usage } = reply;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const calls = reply.calls.map(([index, pieces]) => ({ index, pieces, args: pieces.join(''), id: reply.call(index, '').id }));
  const fail = script === 'fail';
  const unfinished = script === 'no-finish';
  const dataField = compact ? 'data:' : 'data: ';
  const eventField = compact ? 'event:' : 'event: ';
  const pieces = (text) => { const half = Math.ceil(text.length / 2); return [text.slice(0, half), text.slice(half)]; };
  const pause = async (first) => { if (first && pauseMs > 0) await sleep(pauseMs); };
  const drop = async () => {
    // Let the frames so far reach the seller before the connection drops.
    await sleep(50);
    response.socket?.destroy();
    return 'disconnect';
  };
  const whole = async (json) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    if (fail) {
      // Part of the body, then the connection drops.
      response.write(json.slice(0, Math.floor(json.length / 2)));
      return drop();
    }
    response.end(json);
    return 'ok';
  };
  const parse = (text) => { try { return JSON.parse(text); } catch { return undefined; } };

  if (api === 'messages') {
    const stopReason = script === 'capped-tool' ? 'tool_use' : script === 'odd-finish' ? reply.finish : STOP_REASONS[reply.finish] ?? 'end_turn';
    const messageUsage = { input_tokens: usage.prompt_tokens - cached, output_tokens: usage.completion_tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: cached };
    const toolId = (call) => `toolu_scripted_${call.index}`;
    if (!stream) {
      const content = [
        ...(reply.content !== null ? [{ type: 'text', text: reply.content }] : []),
        // A cut call's input is what its arguments parse to, or nothing.
        ...calls.map((call) => ({ type: 'tool_use', id: toolId(call), name: reply.call(call.index, '').function.name, input: parse(call.args) ?? {} })),
      ];
      return whole(JSON.stringify({ id, type: 'message', role: 'assistant', model, content, stop_reason: stopReason, stop_sequence: null, ...(reportsUsage ? { usage: messageUsage } : {}) }));
    }
    const event = (type, data) => `${eventField}${type}\n${dataField}${JSON.stringify({ type, ...data })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    // Anthropic reports the input with message_start, and the output so far (1) until message_delta.
    response.write(event('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { ...messageUsage, output_tokens: 1 } } }));
    let index = 0;
    if (reply.content !== null) {
      response.write(event('content_block_start', { index, content_block: { type: 'text', text: '' } }));
      let first = true;
      for (const piece of pieces(reply.content)) {
        response.write(event('content_block_delta', { index, delta: { type: 'text_delta', text: piece } }));
        await pause(first);
        first = false;
      }
      response.write(event('content_block_stop', { index }));
      index += 1;
    }
    for (const call of calls) {
      response.write(event('content_block_start', { index, content_block: { type: 'tool_use', id: toolId(call), name: reply.call(call.index, '').function.name, input: {} } }));
      for (const piece of call.pieces) response.write(event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: piece } }));
      response.write(event('content_block_stop', { index }));
      index += 1;
    }
    if (fail) return drop();
    if (unfinished) { response.end(); return 'no-finish'; }
    response.write(event('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.completion_tokens } }));
    response.end(event('message_stop', {}));
    return 'ok';
  }

  if (api === 'responses') {
    // A limit or a filter ends the answer incomplete; a cut call its seller called finished (`capped-tool`) is
    // completed, as that seller says.
    const incompleteReason = reply.finish === 'length' ? 'max_output_tokens' : reply.finish === 'content_filter' ? 'content_filter' : null;
    const itemStatus = incompleteReason ? 'incomplete' : 'completed';
    const responseUsage = { input_tokens: usage.prompt_tokens, input_tokens_details: { cached_tokens: cached }, output_tokens: usage.completion_tokens, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: usage.prompt_tokens + usage.completion_tokens };
    const messageItem = (status, text) => ({ id: `msg_scripted`, type: 'message', status, role: 'assistant', content: text === null ? [] : [{ type: 'output_text', text, annotations: [] }] });
    const callItem = (call, status, args) => ({ id: `fc_scripted_${call.index}`, type: 'function_call', status, call_id: call.id, name: reply.call(call.index, '').function.name, arguments: args });
    const output = [
      ...(reply.content !== null ? [messageItem(itemStatus, reply.content)] : []),
      ...calls.map((call) => callItem(call, itemStatus, call.args)),
    ];
    const responseObject = (status, items, extra = {}) => ({
      id, object: 'response', created_at: created, status, model, output: items, error: null, incomplete_details: null,
      ...(status === 'completed' || status === 'incomplete' ? (reportsUsage ? { usage: responseUsage } : {}) : {}), ...extra,
    });
    const final = incompleteReason
      ? responseObject('incomplete', output, { incomplete_details: { reason: incompleteReason } })
      : responseObject('completed', output);
    if (!stream) return whole(JSON.stringify(final));
    let sequence = 0;
    const event = (type, data) => `${eventField}${type}\n${dataField}${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    response.write(event('response.created', { response: responseObject('in_progress', []) }));
    response.write(event('response.in_progress', { response: responseObject('in_progress', []) }));
    let outputIndex = 0;
    if (reply.content !== null) {
      const item = messageItem('in_progress', null);
      response.write(event('response.output_item.added', { output_index: outputIndex, item }));
      response.write(event('response.content_part.added', { item_id: item.id, output_index: outputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }));
      let first = true;
      for (const piece of pieces(reply.content)) {
        response.write(event('response.output_text.delta', { item_id: item.id, output_index: outputIndex, content_index: 0, delta: piece }));
        await pause(first);
        first = false;
      }
      if (!fail && !unfinished) {
        response.write(event('response.output_text.done', { item_id: item.id, output_index: outputIndex, content_index: 0, text: reply.content }));
        response.write(event('response.content_part.done', { item_id: item.id, output_index: outputIndex, content_index: 0, part: { type: 'output_text', text: reply.content, annotations: [] } }));
        response.write(event('response.output_item.done', { output_index: outputIndex, item: messageItem(itemStatus, reply.content) }));
      }
      outputIndex += 1;
    }
    for (const call of calls) {
      const item = callItem(call, 'in_progress', '');
      response.write(event('response.output_item.added', { output_index: outputIndex, item }));
      for (const piece of call.pieces) response.write(event('response.function_call_arguments.delta', { item_id: item.id, output_index: outputIndex, delta: piece }));
      response.write(event('response.function_call_arguments.done', { item_id: item.id, output_index: outputIndex, arguments: call.args }));
      response.write(event('response.output_item.done', { output_index: outputIndex, item: callItem(call, itemStatus, call.args) }));
      outputIndex += 1;
    }
    if (fail) return drop();
    if (unfinished) { response.end(); return 'no-finish'; }
    response.end(event(incompleteReason ? 'response.incomplete' : 'response.completed', { response: final }));
    return 'ok';
  }

  // Chat Completions.
  if (!stream) {
    const message = { role: 'assistant', content: reply.content };
    if (calls.length > 0) message.tool_calls = calls.map((call) => { const { index: _index, ...rest } = reply.call(call.index, call.args); return rest; });
    return whole(JSON.stringify({ id, object: 'chat.completion', created, model, choices: [{ index: 0, finish_reason: reply.finish ?? 'stop', message }], ...(reportsUsage ? { usage } : {}) }));
  }
  const frame = (choices, usageChunk = null) => `${dataField}${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices, usage: usageChunk })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  response.write(frame([{ index: 0, delta: { role: 'assistant', content: calls.length > 0 ? null : '' }, finish_reason: null }]));
  if (reply.content !== null) {
    // In two pieces, so a client reads the text as it streams.
    let first = true;
    for (const piece of pieces(reply.content)) {
      response.write(frame([{ index: 0, delta: { content: piece }, finish_reason: null }]));
      await pause(first);
      first = false;
    }
  }
  for (const call of calls) {
    response.write(frame([{ index: 0, delta: { tool_calls: [reply.call(call.index, '')] }, finish_reason: null }]));
    for (const piece of call.pieces) response.write(frame([{ index: 0, delta: { tool_calls: [{ index: call.index, function: { arguments: piece } }] }, finish_reason: null }]));
  }
  if (fail) return drop();
  if (unfinished) { response.end(); return 'no-finish'; }
  response.write(frame([{ index: 0, delta: {}, finish_reason: reply.finish }]));
  if (reportsUsage && includeUsage) response.write(frame([], usage));
  response.end(`${dataField}[DONE]\n\n`);
  return 'ok';
}
