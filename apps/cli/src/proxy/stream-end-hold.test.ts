import assert from 'node:assert/strict'
import test from 'node:test'
import type { ServiceApiProtocol } from '@antseed/api-adapter'
import { StreamEndHold } from './stream-end-hold.js'

const CHAT = 'openai-chat-completions'
const MESSAGES = 'anthropic-messages'
const RESPONSES = 'openai-responses'
const text = 'data: {"choices":[{"index":0,"delta":{"content":"caf\u00e9"},"finish_reason":null}]}\n\n'

/** What passes of `body`, cut into pieces of `size` bytes, before the stream has ended, and what was held. */
function run(api: ServiceApiProtocol | null, body: Uint8Array, size: number) {
  const hold = new StreamEndHold(api)
  const passed: Uint8Array[] = []
  for (let i = 0; i < body.length; i += size) passed.push(hold.push(body.subarray(i, i + size)))
  return { passed: Buffer.concat(passed), held: Buffer.from(hold.release()) }
}

test('holds the last frame of the client\'s API and all after it, byte for byte, however the stream is cut', () => {
  const cases: Array<[label: string, api: ServiceApiProtocol | null, passes: string, held: string]> = [
    ['Chat', CHAT, text, 'data: [DONE]\n\n'],
    ['Chat, no space and padding', CHAT, text, 'data:  [DONE] \n\n'],
    ['Chat, no blank line after it', CHAT, text, 'data: [DONE]'],
    ['Chat, more text after it', CHAT, text, `data: [DONE]\n\n${text}data: [DONE]\n\n`],
    ['completions', 'openai-completions', text, 'data: [DONE]\n\n'],
    ['one object per line', CHAT, text.trimEnd() + '\n' + text.trimEnd() + '\n', 'data: [DONE]\n'],
    ['comments', CHAT, `: open\n${text}: keepalive\n\n`, 'data: [DONE]\n\n: late\n\n'],
    ['Messages, by name', MESSAGES, 'event: ping\ndata: {"type":"ping"}\n\n', 'event: message_stop\ndata: {}\n\n'],
    ['Messages, by type', MESSAGES, 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n', 'data: {"type":"message_stop"}\n\n'],
    ['Messages, name after the data', MESSAGES, 'data: {}\n', 'event: message_stop\n\n'],
    ['Messages, [DONE] is not its last frame', MESSAGES, `data: [DONE]\n\n${text}`, 'event: message_stop\ndata: {"type":"message_stop"}\n\n'],
    ['Responses', RESPONSES, 'data: [DONE]\n\nevent: message_stop\ndata: {}\n\n', 'event: response.completed\ndata: {"type":"response.completed"}\n\ndata: [DONE]\n\n'],
    ['Responses, incomplete, over several lines', RESPONSES, 'data: {"type":"response.created"}\n\n', 'data: {\ndata: "type":"response.incomplete"\ndata: }\n\n'],
    ['Responses, a failure is no end to hold', RESPONSES, 'event: response.failed\ndata: {"type":"response.failed"}\n\n', ''],
    ['text that only mentions an end', RESPONSES, 'data: {"type":"response.output_text.delta","delta":"[DONE] message_stop response.completed"}\n\n', ''],
    ['another API', null, 'event: image_generation.partial_image\ndata: {"b64_json":"AAAA"}\n\n', 'data: [DONE]\n\n'],
  ]
  for (const [label, api, passes, held] of cases) {
    for (const eol of ['\n', '\r\n', '\r']) {
      const [expectedPass, expectedHeld] = [passes, held].map((part) => Buffer.from(part.replaceAll('\n', eol)))
      for (const size of [1, 2, 7, 1 << 20]) {
        const got = run(api, Buffer.concat([expectedPass!, expectedHeld!]), size)
        assert.equal(got.passed.toString(), expectedPass!.toString(), `${label}, ${JSON.stringify(eol)}, ${size}`)
        assert.equal(got.held.toString(), expectedHeld!.toString(), `${label}, ${JSON.stringify(eol)}, ${size}`)
      }
    }
  }
})

test('passes an event on as soon as it is whole, also bytes that are no text', () => {
  const hold = new StreamEndHold(CHAT)
  assert.equal(Buffer.from(hold.push(Buffer.from(text + text.slice(0, 20)))).toString(), text)
  assert.equal(Buffer.from(hold.push(Buffer.from(text.slice(20)))).toString(), text)
  assert.equal(Buffer.from(hold.push(Buffer.from(': keepalive\n'))).toString(), ': keepalive\n')
  const binary = Buffer.from([0xff, 0xfe, 0x00, 0x0a, 0x0a])
  assert.deepEqual(Buffer.from(hold.push(binary)), binary)
})

test('forgets what it held when the stream failed', () => {
  const hold = new StreamEndHold(CHAT)
  assert.equal(hold.push(Buffer.from('data: [DONE]\n\ndata: {"half')).length, 0)
  hold.drop()
  const error = 'data: {"error":{"message":"The seller did not finish the answer"}}\n\n'
  assert.equal(Buffer.from(hold.push(Buffer.from(error))).toString(), error)
  assert.equal(hold.release().length, 0)
})
