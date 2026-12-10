import { describe, expect, it } from 'vitest';
import { transformRequest } from '../src/request-transform.js';
import type { SerializedHttpRequest, ServiceApiProtocol } from '../src/types.js';

const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';
const MESSAGES = 'anthropic-messages';

function serialize(from: ServiceApiProtocol, body: Record<string, unknown>): SerializedHttpRequest {
  return {
    requestId: 'req-instruction-roles',
    method: 'POST',
    path: from === RESPONSES ? '/v1/responses' : '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify(body)),
  };
}

function translate(
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const result = transformRequest(serialize(from, body), { from, to });
  expect(result).not.toBeNull();
  return JSON.parse(new TextDecoder().decode(result!.request.body)) as Record<string, unknown>;
}

const inputText = (text: string) => ({ type: 'input_text', text });
const userItem = (text: string) => ({ type: 'message', role: 'user', content: [inputText(text)] });
const developerItem = (text: string) => ({ type: 'message', role: 'developer', content: [inputText(text)] });
const assistantItem = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });

describe('instructions sent as Chat Completions messages', () => {
  it('become the system prompt of a Messages request', () => {
    const body = translate(CHAT, MESSAGES, {
      model: 'm',
      messages: [
        { role: 'developer', content: 'Answer in French.' },
        { role: 'user', content: 'hi' },
      ],
    });

    expect(body.system).toBe('Answer in French.');
    expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
  });

  it.each([
    ['system', 'developer'],
    ['developer', 'system'],
  ])('keep %s then %s in the order they were sent', (first, second) => {
    const body = translate(CHAT, MESSAGES, {
      model: 'm',
      messages: [
        { role: first, content: 'One.' },
        { role: second, content: 'Two.' },
        { role: 'user', content: 'hi' },
      ],
    });

    expect(body.system).toBe('One.\n\nTwo.');
  });

  it('read text from content parts', () => {
    const body = translate(CHAT, MESSAGES, {
      model: 'm',
      messages: [
        { role: 'developer', content: [{ type: 'text', text: 'One.' }, { type: 'text', text: 'Two.' }] },
        { role: 'user', content: 'hi' },
      ],
    });

    expect(body.system).toBe('One.\nTwo.');
  });

  it('stay instructions when they arrive between turns, in the order they were sent', () => {
    const body = translate(CHAT, RESPONSES, {
      model: 'm',
      messages: [
        { role: 'developer', content: 'First rule.' },
        { role: 'user', content: 'one' },
        { role: 'assistant', content: 'two' },
        { role: 'developer', content: 'Second rule.' },
        { role: 'user', content: 'three' },
      ],
    });

    expect(body.instructions).toBeUndefined();
    expect(body.input).toEqual([
      developerItem('First rule.\n\nSecond rule.'),
      userItem('one'),
      assistantItem('two'),
      userItem('three'),
    ]);
  });

  it('leave a tool result right after its call', () => {
    const body = translate(CHAT, MESSAGES, {
      model: 'm',
      messages: [
        { role: 'user', content: 'run it' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'shell', arguments: '{}' } }],
        },
        { role: 'developer', content: 'Permissions changed.' },
        { role: 'tool', tool_call_id: 'call_1', content: 'done' },
      ],
    });

    expect(body.system).toBe('Permissions changed.');
    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'run it' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'shell', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'done' }] },
    ]);
  });

  it('stay the turn to answer when they end the request after an assistant turn', () => {
    const body = translate(CHAT, MESSAGES, {
      model: 'm',
      messages: [
        { role: 'system', content: 'Rule.' },
        { role: 'user', content: 'one' },
        { role: 'assistant', content: 'two' },
        { role: 'developer', content: 'Summarize.' },
      ],
    });

    expect(body.system).toBe('Rule.');
    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'one' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'two' }] },
      { role: 'user', content: [{ type: 'text', text: 'Summarize.' }] },
    ]);
  });

  it('stay the turn to answer when the request holds nothing else', () => {
    const body = translate(CHAT, MESSAGES, { model: 'm', messages: [{ role: 'system', content: 'Write a greeting.' }] });

    expect(body.system).toBeUndefined();
    expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Write a greeting.' }] }]);
  });

  it.each([
    ['developer', ''],
    ['system', ' \n'],
  ])('add nothing when they carry no text (%s %j)', (role, text) => {
    const body = translate(CHAT, MESSAGES, {
      model: 'm',
      messages: [{ role, content: text }, { role: 'user', content: 'hi' }],
    });

    expect(body.system).toBeUndefined();
    expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
  });
});

describe('instructions sent as Responses input items', () => {
  const instructed = {
    model: 'm',
    instructions: 'Base.',
    input: [
      developerItem('Stay in the sandbox.'),
      { role: 'system', content: 'Read only.' },
      userItem('hi'),
    ],
  };
  const joined = 'Base.\n\nStay in the sandbox.\n\nRead only.';

  it('follow the instructions in one leading system message of a Chat request', () => {
    const body = translate(RESPONSES, CHAT, instructed);

    expect(body.messages).toEqual([
      { role: 'system', content: joined },
      { role: 'user', content: 'hi' },
    ]);
  });

  it('follow the instructions in the system prompt of a Messages request', () => {
    const body = translate(RESPONSES, MESSAGES, instructed);

    expect(body.system).toBe(joined);
    expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
  });

  it('read text from a string or from content parts', () => {
    const body = translate(RESPONSES, MESSAGES, {
      model: 'm',
      input: [
        { role: 'developer', content: 'Stay in the sandbox.' },
        { type: 'message', role: 'system', content: [inputText('Read only.'), inputText('No network.')] },
        userItem('hi'),
      ],
    });

    expect(body.system).toBe('Stay in the sandbox.\n\nRead only.\nNo network.');
    expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
  });

  it('stay instructions when they arrive between turns, in the order they were sent', () => {
    const body = translate(RESPONSES, CHAT, {
      model: 'm',
      input: [
        developerItem('First rule.'),
        userItem('one'),
        assistantItem('two'),
        { role: 'system', content: 'Second rule.' },
        userItem('three'),
      ],
    });

    expect(body.messages).toEqual([
      { role: 'system', content: 'First rule.\n\nSecond rule.' },
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'three' },
    ]);
  });

  it('leave a tool result right after its call', () => {
    const body = translate(RESPONSES, CHAT, {
      model: 'm',
      input: [
        userItem('run it'),
        { type: 'function_call', call_id: 'call_1', name: 'shell', arguments: '{}' },
        developerItem('Permissions changed.'),
        { type: 'function_call_output', call_id: 'call_1', output: 'done' },
      ],
    });

    expect(body.messages).toEqual([
      { role: 'system', content: 'Permissions changed.' },
      { role: 'user', content: 'run it' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'shell', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'done' },
    ]);
  });

  it('stay the turn to answer when they end the request after an assistant turn', () => {
    const body = translate(RESPONSES, MESSAGES, {
      model: 'm',
      instructions: 'Base.',
      input: [
        developerItem('Rule.'),
        userItem('one'),
        assistantItem('two'),
        developerItem('Summarize.'),
      ],
    });

    expect(body.system).toBe('Base.\n\nRule.');
    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'one' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'two' }] },
      { role: 'user', content: [{ type: 'text', text: 'Summarize.' }] },
    ]);
  });

  it('stay the turn to answer when the request holds nothing else', () => {
    const body = translate(RESPONSES, MESSAGES, { model: 'm', input: [developerItem('Write a greeting.')] });

    expect(body.system).toBeUndefined();
    expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Write a greeting.' }] }]);
  });

  it.each([
    ['after an assistant turn', [userItem('one'), assistantItem('two'), userItem('   '), developerItem('Summarize.')], [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'Summarize.' },
    ]],
    ['in a request with nothing else', [developerItem('Write a greeting.'), userItem('')], [
      { role: 'user', content: 'Write a greeting.' },
    ]],
  ])('count an empty or blank message as no turn and drop it (%s)', (_, input, chatMessages) => {
    const msgBody = translate(RESPONSES, MESSAGES, { model: 'm', input });
    expect(msgBody.system).toBeUndefined();
    expect(msgBody.messages).toEqual(chatMessages.map(({ role, content }) => ({ role, content: [{ type: 'text', text: content }] })));

    const chatBody = translate(RESPONSES, CHAT, { model: 'm', input });
    expect(chatBody.messages).toEqual(chatMessages);
  });

  it('drop a blank trailing assistant turn when an instruction joins the head', () => {
    const input = [userItem('one'), assistantItem('   '), developerItem('Be brief.')];

    const msgBody = translate(RESPONSES, MESSAGES, { model: 'm', input });
    expect(msgBody.system).toBe('Be brief.');
    expect(msgBody.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'one' }] }]);

    const chatBody = translate(RESPONSES, CHAT, { model: 'm', input });
    expect(chatBody.messages).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'one' },
    ]);
  });

  it.each([
    ['a user turn', [userItem('hi')]],
    ['a tool result', [
      userItem('run it'),
      { type: 'function_call', call_id: 'call_1', name: 'shell', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'done' },
    ]],
  ])('join the instructions when they end the request after %s', (_, turns) => {
    const body = translate(RESPONSES, MESSAGES, { model: 'm', input: [...turns, developerItem('Be brief.')] });

    expect(body.system).toBe('Be brief.');
    expect(body.messages).toEqual(translate(RESPONSES, MESSAGES, { model: 'm', input: turns }).messages);
  });

  it('end pending reasoning so it does not leak onto a later assistant turn', () => {
    const body = translate(RESPONSES, CHAT, {
      model: 'm',
      input: [
        userItem('one'),
        {
          type: 'reasoning',
          id: 'rs_1',
          summary: [],
          content: [{ type: 'reasoning_text', text: 'stale thought' }],
          encrypted_content: 'antseed.reasoning.v1:m',
        },
        developerItem('Rule.'),
        assistantItem('two'),
        userItem('three'),
      ],
    });

    expect(body.messages).toEqual([
      { role: 'system', content: 'Rule.' },
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'three' },
    ]);
  });

  it('lose an image, which a system prompt cannot carry, without inventing a user turn', () => {
    const body = translate(RESPONSES, MESSAGES, {
      model: 'm',
      input: [
        {
          type: 'message',
          role: 'developer',
          content: [inputText('Match this style.'), { type: 'input_image', image_url: 'https://example.com/a.png' }],
        },
        userItem('hi'),
      ],
    });

    expect(body.system).toBe('Match this style.');
    expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
  });

  it.each(['', ' \n'])('add nothing when they carry no text (%j)', (text) => {
    const body = translate(RESPONSES, CHAT, {
      model: 'm',
      instructions: text,
      input: [developerItem(text), userItem('hi')],
    });

    expect(body.messages).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('add no turn when the ones that end the request carry no text', () => {
    const turns = [userItem('one'), assistantItem('two')];
    const body = translate(RESPONSES, MESSAGES, { model: 'm', input: [...turns, developerItem(' \n')] });

    expect(body.messages).toEqual(translate(RESPONSES, MESSAGES, { model: 'm', input: turns }).messages);
  });

  it('keep the image of one that ends the request, without its blank text', () => {
    const image = { type: 'input_image', image_url: 'https://example.com/a.png' };
    const turns = [userItem('one'), assistantItem('two')];
    const body = translate(RESPONSES, MESSAGES, {
      model: 'm',
      input: [...turns, { type: 'message', role: 'developer', content: [inputText(' '), image] }],
    });

    expect(body.messages).toEqual(translate(RESPONSES, MESSAGES, {
      model: 'm',
      input: [...turns, { type: 'message', role: 'user', content: [image] }],
    }).messages);
  });
});
