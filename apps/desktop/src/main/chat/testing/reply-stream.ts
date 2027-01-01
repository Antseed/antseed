/** Replies as the three APIs stream them, for the local servers that play a seller in tests. */

type Reply = { text: string; calls?: Array<{ id: string; name: string; arguments: object | null }>; input: number };

/** One record of a Chat Completions stream. */
export const completionsChunk = (value: object) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'm', ...value })}\n\n`;
export const completionsChoice = (choice: object) => completionsChunk({ choices: [{ index: 0, ...choice }] });
export const completionsCalls = (calls: NonNullable<Reply['calls']>) => ({
  tool_calls: calls.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } })),
});

const eventStream = (events: Array<{ type: string; [field: string]: unknown }>) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

/** The ids of its items are 54 characters long. */
export const responsesReply = ({ text, calls, input }: Reply) => eventStream([
  ...(calls?.map((call, index) => ({ type: 'function_call', id: `fc_${index}`.padEnd(54, 'b'), call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) }))
    ?? [{ type: 'message', id: 'msg_'.padEnd(54, 'c'), role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }])
    .flatMap((item, output_index) => [
      { type: 'response.output_item.added', output_index, item: 'content' in item ? { ...item, content: [] } : { ...item, arguments: '' } },
      ...('arguments' in item ? [{ type: 'response.function_call_arguments.done', output_index, item_id: item.id, arguments: item.arguments }] : []),
      { type: 'response.output_item.done', output_index, item },
    ]),
  { type: 'response.completed', response: { id: 'x', status: 'completed', usage: { input_tokens: input, output_tokens: 50, total_tokens: input + 50 } } },
]);

export const messagesReply = ({ text, calls, input }: Reply) => eventStream([
  { type: 'message_start', message: { id: 'x', content: [], usage: { input_tokens: input, output_tokens: 0 } } },
  ...(calls?.map((call) => [{ type: 'tool_use', id: call.id, name: call.name, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(call.arguments) }])
    ?? [[{ type: 'text', text: '' }, { type: 'text_delta', text }]])
    .flatMap(([content_block, delta], index) => [{ type: 'content_block_start', index, content_block }, { type: 'content_block_delta', index, delta }, { type: 'content_block_stop', index }]),
  { type: 'message_delta', delta: { stop_reason: calls ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 50 } },
  { type: 'message_stop' },
]);
