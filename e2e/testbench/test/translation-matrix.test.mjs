import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LIVE_SCRIPTS, MAX_TOKENS, PENDING, SCRIPTS, askCases, caseFilter, expectations, holdPending, matrixCases } from '../scenarios/features/translation-matrix.mjs';
import { MOCK_MESSAGES_KEPT, MOCK_SCRIPTS, MOCK_USAGE, startMock } from '../lib/mock.mjs';

const failed = (checks) => checks.filter(([, ok]) => !ok).map(([label]) => label);

// Entries of the shape `PENDING` takes, for the tests of how a held check works: the branch itself holds none.
const HELD = {
  'messages-json-structured': { checks: ['the upstream was asked for the same JSON schema', 'the text is a JSON object of the schema'], waitsFor: 'structured output' },
  'responses-stream-structured': { checks: ['the upstream was asked for the same JSON schema', 'output_text is a JSON object of the schema'], waitsFor: 'structured output' },
  'responses-json-structured': { checks: ['the upstream was asked for the same JSON schema', 'output_text is a JSON object of the schema'], waitsFor: 'structured output' },
  'messages-json-odd-finish': { checks: ['stop_reason end_turn'], waitsFor: 'a finished answer for an odd finish reason' },
};

describe('translation matrix', () => {
  it('runs every mock script, and only the live set on a real upstream', () => {
    // Room for a reasoning model to answer the cases it must not cut.
    assert.ok(MAX_TOKENS >= 256);
    assert.deepEqual([...SCRIPTS].sort(), [...MOCK_SCRIPTS].sort());
    const all = matrixCases();
    // Three clients, streamed and not, minus the two stream-only scripts unstreamed.
    assert.equal(all.length, 3 * (2 * SCRIPTS.length - 2));
    assert.equal(new Set(all.map((entry) => entry.id)).size, all.length);
    const live = matrixCases({ live: true });
    assert.equal(live.length, 3 * 2 * LIVE_SCRIPTS.length);
    assert.ok(live.every((entry) => LIVE_SCRIPTS.includes(entry.script)));
    // Every pending entry names a real case.
    for (const id of Object.keys(PENDING)) assert.ok(all.some((entry) => entry.id === id), id);
  });

  it('finds what the upstream was sent for every case of a run longer than the mock keeps messages for', async () => {
    const planned = matrixCases();
    assert.ok(planned.length > MOCK_MESSAGES_KEPT);
    const mock = await startMock({ models: ['m'] });
    try {
      // Every client posts straight to the mock: what matters here is which requests it still holds the messages of.
      const post = async (prompt, stream) => {
        const response = await fetch(`${mock.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', stream, messages: [{ role: 'user', content: prompt }] }) });
        await response.text();
        return {};
      };
      const ask = { messages: post, chat: post, responses: post };
      // A copy, as the testbench's control API returns it.
      const served = async () => structuredClone(mock.state.requests.filter((entry) => entry.method === 'POST'));
      const cases = await askCases(planned, { live: false, ask, served });
      const missing = cases.filter((entry) => !JSON.stringify(entry.upstream?.messages ?? '').includes(`[req:${entry.id}]`)).map((entry) => entry.id);
      assert.deepEqual(missing, []);
    } finally {
      await mock.stop();
    }
  });

  it('selects cases by client, script, mode or id, and refuses a value that names nothing', () => {
    const ids = (select, live = false) => matrixCases({ live, select }).map((entry) => entry.id);
    assert.deepEqual(ids('messages,tool,parallel'), ['messages-stream-tool', 'messages-stream-parallel', 'messages-json-tool', 'messages-json-parallel']);
    assert.deepEqual(ids('chat-json-length, responses,stream,fail'), ['chat-json-length', 'responses-stream-fail']);
    assert.deepEqual(ids('structured,json', true), ['messages-json-structured', 'chat-json-structured', 'responses-json-structured']);
    assert.deepEqual(ids('fail', true), []);
    assert.equal(caseFilter('')({ id: 'x' }), true);
    assert.throws(() => caseFilter('messages,tools'), /names no client, script, mode or case: tools/);
    assert.throws(() => caseFilter('chat-stream-nope'), /chat-stream-nope/);
    // A stream-only script has no unstreamed case.
    assert.throws(() => caseFilter('chat-json-no-finish'), /chat-json-no-finish/);
    assert.deepEqual(ids('chat-stream-no-finish'), ['chat-stream-no-finish']);
  });

  it('holds a live answer only to what any model produces', () => {
    // A real model's parallel calls: its own ids and cities, more than two, with real usage.
    const calls = [{ id: 'a', name: 'get_weather', input: { city: 'Paris' }, status: 'completed' }, { id: 'b', name: 'get_weather', input: { city: 'Rome' }, status: 'completed' }, { id: 'c', name: 'get_weather', input: { city: 'Roma' }, status: 'completed' }];
    const parallel = { status: 'completed', incompleteReason: null, text: '', itemTypes: ['function_call'], messages: [], calls, usage: { input_tokens: 80, output_tokens: 40 } };
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'parallel', stream: true, seen: parallel, live: true })), []);
    // The mock's exact expectations do not hold for it.
    assert.ok(failed(expectations({ client: 'responses', script: 'parallel', stream: true, seen: parallel })).includes('two function_calls, each with its own id and arguments'));
    // One call where two were asked for fails live too.
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'parallel', stream: true, seen: { ...parallel, calls: calls.slice(0, 1) }, live: true })), ['two or more completed function_calls, each with its own id and a city']);

    // A call needs an id its result can name: a missing or empty one fails, live and on the mock.
    const tool = { status: 'completed', incompleteReason: null, text: '', itemTypes: ['function_call'], messages: [], calls: [{ id: 'call_scripted_0', name: 'get_weather', input: { city: 'Paris' }, status: 'completed' }], usage: { input_tokens: 10, output_tokens: 8 } };
    for (const id of [undefined, '']) {
      const noId = { ...tool, calls: [{ ...tool.calls[0], id }] };
      assert.deepEqual(failed(expectations({ client: 'responses', script: 'tool', stream: false, seen: noId, live: true })), ['a completed function_call to the offered tool, with a city']);
      assert.deepEqual(failed(expectations({ client: 'responses', script: 'tool', stream: false, seen: noId })), ['a completed function_call to the offered tool, with a city', 'one completed function_call with its arguments']);
    }

    const structured = { stopReason: 'end_turn', text: '{"city":"Paris","temperature_c":14.5}', blockTypes: ['text'], calls: [], usage: { input_tokens: 30, output_tokens: 12 } };
    assert.deepEqual(failed(expectations({ client: 'messages', script: 'structured', stream: false, seen: structured, live: true })), []);
    assert.deepEqual(failed(expectations({ client: 'messages', script: 'structured', stream: false, seen: { ...structured, text: 'It is 14 degrees.' }, live: true })), ['the text is a JSON object of the schema']);
    // The schema allows no other key, and a number JSON can write but no model means is not a temperature.
    assert.deepEqual(failed(expectations({ client: 'messages', script: 'structured', stream: false, seen: { ...structured, text: '{"city":"Paris","temperature_c":14,"extra":1}' }, live: true })), ['the text is a JSON object of the schema']);
    assert.deepEqual(failed(expectations({ client: 'messages', script: 'structured', stream: false, seen: { ...structured, text: '{"city":"Paris","temperature_c":1e999}' }, live: true })), ['the text is a JSON object of the schema']);

    // A reasoning model can spend its whole limit before it writes any message.
    const reasoned = { status: 'incomplete', incompleteReason: 'max_output_tokens', text: '', itemTypes: ['reasoning'], messages: [], calls: [], usage: { input_tokens: 20, output_tokens: 16 } };
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'length', stream: true, seen: reasoned, live: true })), []);
    // When a message was written, it is the last item, and incomplete.
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'length', stream: true, seen: { ...reasoned, text: 'Paris', itemTypes: ['reasoning', 'message'], messages: [{ status: 'incomplete' }] }, live: true })), []);
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'length', stream: true, seen: { ...reasoned, text: 'Paris', itemTypes: ['reasoning', 'message'], messages: [{ status: 'completed' }] }, live: true })), ['the last item, if a message, is incomplete']);
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'length', stream: true, seen: { ...reasoned, text: 'Paris', itemTypes: ['message', 'reasoning'], messages: [{ status: 'incomplete' }] }, live: true })), ['the last item, if a message, is incomplete']);
    // On the mock, the cut text is still exactly one incomplete message.
    assert.ok(failed(expectations({ client: 'responses', script: 'length', stream: true, seen: reasoned })).includes('the text that came before the cut, in an incomplete message'));

    const cut = { finishReason: 'length', text: 'Paris began as a', calls: [], usage: { prompt_tokens: 20, completion_tokens: 16 } };
    assert.deepEqual(failed(expectations({ client: 'chat', script: 'length', stream: true, seen: cut, live: true })), []);
    assert.deepEqual(failed(expectations({ client: 'chat', script: 'length', stream: true, seen: { ...cut, finishReason: 'stop' }, live: true })), ['finish_reason length']);
  });

  it('holds a failed stream to the error its API reports mid-stream', () => {
    const thrown = (name, status) => ({ error: { name, status, message: 'stream error' } });
    // Mid-stream, there is no HTTP status: a status means the request failed before the stream began.
    assert.deepEqual(failed(expectations({ client: 'messages', script: 'fail', stream: true, seen: thrown('APIError', null) })), []);
    assert.deepEqual(failed(expectations({ client: 'messages', script: 'fail', stream: true, seen: thrown('APIError', 402) })), ['the SDK throws the stream\'s error event']);
    assert.deepEqual(failed(expectations({ client: 'chat', script: 'no-finish', stream: true, seen: thrown('SyntaxError', null) })), []);
    assert.deepEqual(failed(expectations({ client: 'chat', script: 'fail', stream: true, seen: thrown('InternalServerError', 500) })), ['the SDK throws mid-stream']);
    // A Responses failure names one of the API's error codes, with a message.
    const failedResponse = (error) => ({ status: 'failed', incompleteReason: null, responseError: error, text: '', itemTypes: [], messages: [], calls: [], usage: null });
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'fail', stream: true, seen: failedResponse({ code: 'server_error', message: 'upstream stream error' }) })), []);
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'fail', stream: true, seen: failedResponse({ code: 'bogus', message: '' }) })), ['ends as response.failed with an error the Responses API defines, never completed']);
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'fail', stream: true, seen: failedResponse({ code: 'server_error', message: '' }) })), ['ends as response.failed with an error the Responses API defines, never completed']);
  });

  it('holds a whole answer with a finish reason outside the Chat Completions set to a finished answer', () => {
    // The text arrived whole and no call was made, so the answer ended normally: end_turn, and completed.
    const messages = { stopReason: 'end_turn', text: 'Scripted answer.', blockTypes: ['text'], calls: [], usage: { input_tokens: 10, output_tokens: 8 } };
    const messagesCheck = (stopReason) => failed(expectations({ client: 'messages', script: 'odd-finish', stream: false, seen: { ...messages, stopReason } }));
    assert.deepEqual(messagesCheck('end_turn'), []);
    // A stop_reason the API defines is not enough: these say the answer was cut or is waiting on a tool.
    assert.deepEqual(messagesCheck('max_tokens'), ['stop_reason end_turn']);
    assert.deepEqual(messagesCheck('tool_use'), ['stop_reason end_turn']);
    const responses = { status: 'completed', incompleteReason: null, text: 'Scripted answer.', itemTypes: ['message'], messages: [{ status: 'completed' }], calls: [], usage: { input_tokens: 10, output_tokens: 8 } };
    const responsesCheck = (over) => failed(expectations({ client: 'responses', script: 'odd-finish', stream: true, seen: { ...responses, ...over } }));
    assert.deepEqual(responsesCheck({}), []);
    assert.deepEqual(responsesCheck({ status: 'incomplete', incompleteReason: 'max_output_tokens' }), ['completed']);
  });

  it('holds a Messages tool call cut at its limit to the block and the keys its seller sent', () => {
    const cutCall = { id: 'toolu_1', name: 'get_weather', input: {} };
    const cut = { stopReason: 'max_tokens', text: '', blockTypes: ['tool_use'], calls: [cutCall], usage: { input_tokens: 10, output_tokens: 8 } };
    const check = (calls) => failed(expectations({ client: 'messages', script: 'length-tool', stream: true, seen: { ...cut, calls } }));
    assert.deepEqual(check([cutCall]), []);
    assert.deepEqual(check([{ ...cutCall, input: { city: 'Par' } }]), []);
    // The cut block is kept, as the Messages API keeps it.
    assert.deepEqual(check([]), ['one tool_use block for the offered tool, under an id', 'an input with only keys its seller sent']);
    assert.deepEqual(check([{ ...cutCall, id: '' }]), ['one tool_use block for the offered tool, under an id']);
    // A key the seller never sent is invented.
    assert.deepEqual(check([{ ...cutCall, input: { raw: '{"city":"Par' } }]), ['an input with only keys its seller sent']);
    assert.deepEqual(check([{ ...cutCall, input: '{"city":"Par' }]), ['an input with only keys its seller sent']);
  });

  it('holds a Responses answer\'s items to their name, id and status', () => {
    const usage = { input_tokens: 10, output_tokens: 8 };
    const cutCall = { id: 'call_scripted_0', name: 'get_weather', status: 'incomplete', arguments: '{"city":"Par', input: undefined };
    const cut = { status: 'incomplete', incompleteReason: 'max_output_tokens', text: '', itemTypes: ['function_call'], messages: [], calls: [cutCall], usage };
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'length-tool', stream: true, seen: cut })), []);
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'capped-tool', stream: false, seen: { ...cut, calls: [{ ...cutCall, name: undefined }], usage: { input_tokens: 10, output_tokens: MAX_TOKENS } } })), ['the cut call names the offered tool, under a call_id']);
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'length-tool', stream: false, seen: { ...cut, calls: [{ ...cutCall, id: '' }] } })), ['the cut call names the offered tool, under a call_id']);
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'length-tool', stream: false, seen: { ...cut, calls: [{ ...cutCall, arguments: '{}' }] } })), ['the cut arguments as sent']);
    // A finished answer's message is completed too.
    const text = { status: 'completed', incompleteReason: null, text: 'Scripted answer.', itemTypes: ['message'], messages: [{ status: 'completed' }], calls: [], usage };
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'text', stream: true, seen: text })), []);
    assert.deepEqual(failed(expectations({ client: 'responses', script: 'text', stream: true, seen: { ...text, messages: [{ status: 'incomplete' }] } })), ['every message is completed']);
  });

  it('holds every mock answer to the usage the mock reported', () => {
    const tool = { stopReason: 'tool_use', text: '', blockTypes: ['tool_use'], calls: [{ id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } }] };
    const usage = { input_tokens: MOCK_USAGE.prompt_tokens, output_tokens: MOCK_USAGE.completion_tokens };
    assert.deepEqual(failed(expectations({ client: 'messages', script: 'tool', stream: true, seen: { ...tool, usage } })), []);
    assert.deepEqual(failed(expectations({ client: 'messages', script: 'tool', stream: true, seen: { ...tool, usage: { input_tokens: 8, output_tokens: 10 } } })), ['the usage']);
    // Live, a real model's usage is its own.
    assert.deepEqual(failed(expectations({ client: 'messages', script: 'tool', stream: true, seen: { ...tool, usage: { input_tokens: 8, output_tokens: 10 } }, live: true })), []);
    // A call its seller called finished at the cap reports the whole cap as output.
    const capped = { id: 'chatcmpl-chat-json-capped-tool', model: 'mock-model', finishReason: 'tool_calls', text: '', calls: [{ id: 'call_scripted_0', name: 'get_weather', arguments: '{"city":"Par' }] };
    assert.deepEqual(failed(expectations({ client: 'chat', script: 'capped-tool', stream: false, id: 'chat-json-capped-tool', model: 'mock-model', seen: { ...capped, usage: { prompt_tokens: MOCK_USAGE.prompt_tokens, completion_tokens: MAX_TOKENS } } })), []);
    assert.deepEqual(failed(expectations({ client: 'chat', script: 'capped-tool', stream: false, id: 'chat-json-capped-tool', model: 'mock-model', seen: { ...capped, usage: { prompt_tokens: MOCK_USAGE.prompt_tokens, completion_tokens: MOCK_USAGE.completion_tokens } } })), ['the usage']);
  });

  it('holds a passed-through Chat Completions answer to the seller\'s own id and model', () => {
    const seen = { id: 'chatcmpl-chat-json-text', model: 'mock-model', finishReason: 'stop', text: 'Scripted answer.', calls: [], usage: { prompt_tokens: 10, completion_tokens: 8 } };
    const check = (over) => failed(expectations({ client: 'chat', script: 'text', stream: false, id: 'chat-json-text', model: 'mock-model', seen: { ...seen, ...over } }));
    assert.deepEqual(check({}), []);
    assert.deepEqual(check({ id: 'chatcmpl-rewritten' }), ['the seller\'s id and model']);
    assert.deepEqual(check({ model: 'another-model' }), ['the seller\'s id and model']);
  });

  it('holds a pending check live too, so a defect it names never fails a live run', () => {
    // Live, a structured answer the upstream was never asked for is free text: the same defect as on the mock.
    const messages = { stopReason: 'end_turn', text: 'It is 14 degrees.', blockTypes: ['text'], calls: [], usage: { input_tokens: 30, output_tokens: 12 } };
    const held = holdPending('messages-json-structured', expectations({ client: 'messages', script: 'structured', stream: false, seen: messages, live: true }), { live: true, pending: HELD });
    assert.deepEqual(failed(held.checks), []);
    assert.deepEqual(held.pending.checks, [{ label: 'the text is a JSON object of the schema', ok: false }]);
    const responses = { status: 'completed', incompleteReason: null, text: 'It is 14 degrees.', itemTypes: ['message'], messages: [{ status: 'completed' }], calls: [], usage: { input_tokens: 30, output_tokens: 12 } };
    for (const id of ['responses-stream-structured', 'responses-json-structured']) {
      assert.deepEqual(failed(holdPending(id, expectations({ client: 'responses', script: 'structured', stream: id.includes('stream'), seen: responses, live: true }), { live: true, pending: HELD }).checks), []);
    }
    // A case with nothing pending keeps every check.
    const chat = expectations({ client: 'chat', script: 'structured', stream: false, seen: { finishReason: 'stop', text: 'It is 14 degrees.', calls: [], usage: { prompt_tokens: 30, completion_tokens: 12 } }, live: true });
    assert.deepEqual(holdPending('chat-json-structured', chat, { live: true, pending: HELD }), { checks: chat, pending: null });
  });

  it('fails a pending entry on the mock once its held checks pass, and names only checks its case makes', () => {
    // Fixed: an odd finish reason reaches a Messages client as one its API defines.
    const fixed = { stopReason: 'end_turn', text: 'Scripted answer.', blockTypes: ['text'], calls: [], usage: { input_tokens: 10, output_tokens: 8 } };
    const results = expectations({ client: 'messages', script: 'odd-finish', stream: false, seen: fixed });
    const ready = holdPending('messages-json-odd-finish', results, { pending: HELD });
    assert.equal(ready.pending.passes, true);
    assert.deepEqual(failed(ready.checks), ['held checks pass, remove it from PENDING']);
    // Live, a passing held check proves nothing about the mock's case, and still broken it stays held.
    assert.deepEqual(failed(holdPending('messages-json-odd-finish', results, { live: true, pending: HELD }).checks), []);
    const broken = holdPending('messages-json-odd-finish', expectations({ client: 'messages', script: 'odd-finish', stream: false, seen: { ...fixed, stopReason: 'vendor_specific_reason' } }), { pending: HELD });
    assert.equal(broken.pending.passes, false);
    assert.deepEqual(failed(broken.checks), []);

    // Every label a PENDING entry holds is a check its case makes on the mock, so no entry is dead.
    const cases = new Map(matrixCases().map((entry) => [entry.id, entry]));
    const upstream = { maxTokens: MAX_TOKENS, limitField: 'max_tokens', tools: null, responseFormat: null, messages: [] };
    for (const [id, entry] of [...Object.entries(PENDING), ...Object.entries(HELD)]) {
      const { client, script, stream } = cases.get(id);
      const labels = expectations({ client, script, stream, seen: { text: '', calls: [], blockTypes: [], messages: [], itemTypes: [] }, upstream }).map(([label]) => label);
      for (const label of entry.checks) assert.ok(labels.includes(label), `${id}: ${label}`);
    }
  });

  it('checks what the upstream was sent only against the mock', () => {
    const prompt = '[script:structured] [req:chat-json-structured] What is the weather in Paris?';
    const forecast = { type: 'object', properties: { city: { type: 'string' }, temperature_c: { type: 'number' } }, required: ['city', 'temperature_c'], additionalProperties: false };
    const format = { type: 'json_schema', json_schema: { name: 'forecast', schema: forecast, strict: true } };
    const seen = { id: 'chatcmpl-chat-json-structured', model: 'mock-model', finishReason: 'stop', text: '{"city":"Paris","temperature_c":21}', calls: [], usage: { prompt_tokens: 10, completion_tokens: 8 } };
    const upstream = { maxTokens: MAX_TOKENS, limitField: 'max_completion_tokens', tools: null, responseFormat: format, messages: [{ role: 'user', content: prompt }] };
    const chat = (over, extra = {}) => failed(expectations({ client: 'chat', script: 'structured', stream: false, id: 'chat-json-structured', model: 'mock-model', prompt, seen, upstream: { ...upstream, ...over }, ...extra }));
    assert.deepEqual(chat({}), []);
    assert.deepEqual(chat({ responseFormat: null }), ['the upstream was asked for the same JSON schema']);
    assert.deepEqual(chat({ responseFormat: null }, { live: true }), []);
    // Passed through: the same schema under the same name and strictness, the same limit field, no tools added.
    assert.deepEqual(chat({ responseFormat: { ...format, json_schema: { ...format.json_schema, strict: false } } }), ['the upstream was asked for the same JSON schema']);
    assert.deepEqual(chat({ limitField: 'max_tokens' }), ['the upstream got max_completion_tokens and the tools as sent']);
    assert.deepEqual(chat({ tools: [] }), ['the upstream got max_completion_tokens and the tools as sent']);
    assert.deepEqual(chat({ messages: [{ role: 'user', content: 'What is the weather in Paris?' }] }), ['the upstream got the prompt as its last user message']);

    // A translated request keeps the offered tool and the prompt, in parts or not.
    const weather = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] };
    const toolPrompt = '[script:tool] [req:messages-json-tool] What is the weather in Paris? Use the get_weather tool.';
    const tool = { stopReason: 'tool_use', text: '', blockTypes: ['tool_use'], calls: [{ id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } }], usage: { input_tokens: 10, output_tokens: 8 } };
    const offered = [{ type: 'function', function: { name: 'get_weather', description: 'The weather in a city', parameters: { required: ['city'], properties: { city: { type: 'string' } }, type: 'object' } } }];
    const toolUpstream = { maxTokens: MAX_TOKENS, limitField: 'max_tokens', tools: offered, responseFormat: null, messages: [{ role: 'user', content: [{ type: 'text', text: toolPrompt }] }] };
    const messages = (over) => failed(expectations({ client: 'messages', script: 'tool', stream: false, prompt: toolPrompt, seen: tool, upstream: { ...toolUpstream, ...over } }));
    assert.deepEqual(messages({}), []);
    assert.deepEqual(messages({ tools: null }), ['the upstream was offered the one tool as sent']);
    assert.deepEqual(messages({ tools: [{ ...offered[0], function: { ...offered[0].function, name: 'lookup' } }] }), ['the upstream was offered the one tool as sent']);
    assert.deepEqual(messages({ tools: [{ ...offered[0], function: { ...offered[0].function, parameters: { type: 'object' } } }] }), ['the upstream was offered the one tool as sent']);
    assert.deepEqual(messages({ messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }] }), ['the upstream got the prompt as its last user message']);

    // A Responses schema keeps its name and strictness.
    const structured = { status: 'completed', incompleteReason: null, text: '{"city":"Paris","temperature_c":21}', itemTypes: ['message'], messages: [{ status: 'completed' }], calls: [], usage: { input_tokens: 10, output_tokens: 8 } };
    const responses = (responseFormat) => failed(expectations({ client: 'responses', script: 'structured', stream: false, prompt, seen: structured, upstream: { ...upstream, limitField: 'max_tokens', responseFormat } }));
    assert.deepEqual(responses(format), []);
    assert.deepEqual(responses({ ...format, json_schema: { ...format.json_schema, name: 'response' } }), ['the upstream was asked for the same JSON schema']);
    assert.deepEqual(responses({ ...format, json_schema: { ...format.json_schema, strict: false } }), ['the upstream was asked for the same JSON schema']);
  });
});
