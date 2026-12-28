import assert from 'node:assert/strict'
import test from 'node:test'
import { NativeStreamEnding, requestedAnswers, withNativeEnding, type NativeEnding } from './native-stream-ending.js'
import { summarizeStreamBody } from './response-quality.js'

const json = (value: object): string => `data: ${JSON.stringify(value)}`
const chat = (delta: object, reason?: string | null, index = 0): string => json({ choices: [{ index, delta, ...(reason === undefined ? {} : { finish_reason: reason }) }] })
/** An event with its type in its data, first or last, on its `event:` line, or on both. */
type Typed = (type: string, data?: object) => string
const TYPED: Record<string, Typed> = {
  data: (type, data = {}) => json({ type, ...data }),
  line: (type, data = {}) => `event: ${type}\n${json(data)}`,
  both: (type, data = {}) => `event: ${type}\n${json({ type, ...data })}`,
  end: (type, data = {}) => json({ ...data, type }),
}
const DONE = 'data: [DONE]'
const BIG = 'a'.repeat(100_000)

const read = (body: string, broke: boolean, answers = 1, size = 65_536): ReturnType<NativeStreamEnding['finish']> => {
  const stream = new NativeStreamEnding(() => answers)
  const bytes = Buffer.from(body)
  for (let at = 0; at < bytes.length; at += size) stream.feed(bytes.subarray(at, at + size))
  return stream.finish(broke)
}

/** A stream's events, the index of the one with which its answer is whole, and how many answers were asked for. */
type Stream = [events: string[], last: number, answers?: number]

/** The streams that sellers send, as their providers document them or as seen from them. */
function streams(typed: Typed, big = ''): Record<string, Stream> {
  const image = { b64_json: `aa${big}` }
  const [message, output] = [[{ type: 'text', text: `Hello${big}` }], [{ type: 'message', content: [{ type: 'output_text', text: `Hello${big}` }] }]]
  const [preview, finished, inGroup] = ['partial_image', 'completed', 'partial_succeeded'].map((name) => typed(`image_generation.${name}`, image)) as [string, string, string]
  const groupEnd = typed('image_generation.completed', { usage: {} })
  return {
    'chat': [[chat({ content: 'Hel' }, null), chat({ content: `lo${big}` }, null), chat({}, 'stop'), DONE], 2],
    'chat, no reason in its chunks, no [DONE]': [[chat({ content: 'Hel' }), chat({ content: `lo${big}` }, 'length')], 1],
    'chat, an empty reason on every chunk': [[chat({ content: 'Hel' }, ''), chat({ content: 'lo' }, ''), chat({}, 'stop')], 2],
    'chat, the word null as a reason': [[chat({ content: 'Hel' }, 'null'), chat({}, 'stop')], 1],
    'chat, [DONE] only': [[chat({ content: 'Hello' }, null), DONE], 1],
    'chat, usage last': [[json({ choices: [] }), chat({ content: 'Hello' }, null), chat({}, 'stop'), chat({ content: '' }, null)], 2],
    'chat, tool call': [[chat({ tool_calls: [{ index: 0, function: { arguments: '{"a":"}' } }] }, null), chat({}, 'tool_calls')], 1],
    'chat, two choices': [[chat({ content: 'a' }, null), chat({ content: 'b' }, null, 1), chat({}, 'stop'), chat({}, 'stop', 1), DONE], 3, 2],
    'completion': [[json({ choices: [{ index: 0, text: 'Hel', finish_reason: null }] }), json({ choices: [{ index: 0, text: 'lo', finish_reason: 'stop' }] })], 1],
    'Anthropic': [[typed('message_start', { message: { content: [] } }), typed('content_block_delta', { delta: { type: 'text_delta', text: 'Hello' } }), typed('message_delta', { delta: { stop_reason: 'end_turn' } }), typed('message_stop')], 3],
    'Anthropic, no reason': [[typed('content_block_delta', { delta: { type: 'text_delta', text: 'Hello' } }), typed('message_stop')], 1],
    'Anthropic, in one event': [[json({ type: 'message', content: message, stop_reason: 'end_turn' })], 0],
    'Responses': [[typed('response.created', { response: { status: 'in_progress' } }), typed('response.output_text.delta', { delta: 'Hello' }), typed('response.completed', { response: { status: 'completed', output } })], 2],
    'Responses, an item': [[typed('response.output_item.done', { item: { type: 'image_generation_call', status: 'completed', result: `aa${big}` } }), typed('response.completed', { response: { object: 'response', status: 'completed', output } })], 1],
    'Responses, at the output cap': [[typed('response.output_text.delta', { delta: 'Hel' }), typed('response.incomplete', { response: { status: 'incomplete', output } })], 1],
    'Responses, in one event, at the output cap': [[json({ object: 'response', status: 'incomplete', output })], 0],
    'Responses, in one event': [[json({ object: 'response', status: 'completed', output })], 0],
    'image': [[preview, preview, finished], 2],
    'two images': [[preview, finished, preview, finished], 3, 2],
    'group of images': [[inGroup, inGroup, groupEnd], 2],
    'group of images, one failed': [[inGroup, typed('image_generation.partial_failed', { error: { message: 'boom' } }), groupEnd, DONE], 2, 2],
    'image edit': [[typed('image_edit.partial_image', image), typed('image_edit.completed', image)], 1],
    'speech': [[typed('speech.audio.delta', { audio: 'aa' }), typed('speech.audio.done')], 1],
    'transcript': [[typed('transcript.text.delta', { delta: 'Hello' }), typed('transcript.text.done')], 1],
  }
}

/** What stands between two events and after the last. */
const FRAMINGS: Array<[between: string, after: string]> = [['\n\n', '\n\n'], ['\n\n', '\n'], ['\n\n', ''], ['\r\n\r\n', '\r\n\r\n'], ['\nid: 1\n\n: ping\n\n', '\n\n']]

test('a stream is whole from the end of its answer on, and cut anywhere before that', () => {
  for (const [place, typed] of Object.entries(TYPED)) {
    for (const [name, [events, last, answers]] of Object.entries(streams(typed))) {
      for (const [between, after] of FRAMINGS) {
        const body = events.join(between) + after
        const wholeFrom = events.slice(0, last + 1).join(between).length
        for (let at = 1; at <= body.length; at += 1) {
          for (const broke of [false, true]) {
            const { ending } = read(body.slice(0, at), broke, answers, at % 3 ? 65_536 : 5)
            const got = JSON.stringify(body.slice(0, at))
            if (at >= wholeFrom) assert.equal(ending, 'whole', `${name}, type in ${place}: ${got}`)
            // All of one image, and no sign of the second: the client keeps the one it got.
            else if (name === 'two images' && ending === 'short') assert.ok(!broke && at >= events.slice(0, 2).join(between).length && at <= events.slice(0, 2).join(between).length + between.length + 1, got)
            else assert.equal(ending, 'cut', `${name}, type in ${place}, ${broke ? 'broke' : 'closed'}: ${got}`)
          }
        }
      }
    }
  }
})

test('an event with a large image or text in it is read like any other', () => {
  for (const [place, typed] of Object.entries(TYPED)) {
    for (const [name, [events, last, answers]] of Object.entries(streams(typed, BIG))) {
      const whole = events.slice(0, last + 1).join('\n\n')
      if (whole.length < BIG.length) continue
      for (const [body, ending] of [[whole, 'whole'], [whole.slice(0, -1), 'cut'], [events.slice(0, last).join('\n\n'), 'cut']] as const) {
        if (body !== '') assert.equal(read(body, true, answers).ending, ending, `${name}, type in ${place}`)
      }
    }
  }
  // Wherever its fields are, and whatever its text says.
  const usage = { text_tokens: Array.from({ length: 1000 }, () => 1) }
  const call = json({ choices: [{ finish_reason: 'tool_calls', delta: { tool_calls: [{ index: 1, function: { arguments: BIG } }] }, index: 0 }], usage })
  const quotes = `event: chat.completion.chunk\n${chat({ content: `\\"finish_reason":"no" ${BIG}"finish_reason":"no\\` }, null, 2)}`
  for (const size of [7919, 65_536]) {
    assert.equal(read(call, true, 1, size).ending, 'whole')
    assert.equal(read(quotes, false, 1, size).ending, 'cut')
    assert.equal(read(`${quotes}\n\n${chat({}, 'stop', 2)}\n\n`, true, 1, size).ending, 'whole')
  }
  const two = (reason: string | null): string => json({ choices: [BIG, 'b'].map((content, index) => ({ index, delta: { content }, finish_reason: index ? reason : 'stop' })) })
  assert.equal(read(two('stop'), true, 2).ending, 'whole')
  assert.equal(read(two(null), false, 2).ending, 'cut')
  const many = json({ choices: Array.from({ length: 200 }, (_, index) => ({ index, delta: { content: 'a' }, finish_reason: 'stop' })) })
  assert.deepEqual([200, 2].map((answers) => read(many, false, answers).ending), ['whole', 'whole'])
  assert.equal(read(chat({ content: 'a' }, 'stop'), false, 2).ending, 'short')
  assert.equal(read(`${chat({ content: 'a' }, 'stop')}\n\n${DONE}`, false, 2).ending, 'short', 'the seller says that it is done')
  for (const size of [7, 65_536, 1e7]) assert.equal(read(json({ choices: [{ index: 0, delta: { content: BIG.repeat(size === 7 ? 1 : 50) }, finish_reason: 'stop' }] }), true, 1, size).ending, 'whole')
  for (const start of ['', 'x']) {
    const escapes = start + '"'.repeat(100_000)
    assert.equal(read(json({ b64_json: escapes, revised_prompt: escapes, type: 'image_generation.completed' }), true, 1, 1e6).ending, 'whole')
  }
  // One that is long without its long strings is not read: it may have been the end, unless the connection broke.
  const unread = `${chat({ content: 'Hel' }, null)}\n\ndata: {"numbers":[${'1,'.repeat(3 * 1024 * 1024)}1]}\n\n`
  assert.equal(read(unread, false).ending, 'unknown')
  assert.deepEqual(read(unread.trimEnd(), false), { ending: 'unknown', needsBlankLine: true })
  assert.equal(read(unread.slice(0, -4), false).ending, 'cut')
  assert.equal(read(`${unread}${chat({}, 'stop')}\n\n`, false, 2).ending, 'unknown', 'it may have been the other answer')
  assert.equal(read(unread, true).ending, 'cut')
  assert.equal(read(`${unread}${DONE}\n\n`, true).ending, 'whole')
  assert.equal(read(unread.replace('data: {"n', 'event: message_stop\ndata: {"n'), true).ending, 'whole', 'its name says what it is')
  // Nor is one over 64 MiB with them. One that was cut off is cut whatever its size.
  const image = `event: image_generation.completed\n${json({ b64_json: 'a'.repeat(65 * 1024 * 1024) })}`
  assert.equal(read(`${chat({ content: 'Hel' }, null)}\n\n${image.replace('image_generation.completed', 'chunk')}\n\n`, false).ending, 'unknown')
  for (const [broke, ending] of [[false, 'unknown'], [true, 'cut']] as const) {
    for (const before of ['', `${chat({}, 'stop')}\n\n`]) assert.equal(read(`${before}${image}\n\n`, broke).ending, ending)
  }
  // A long text is no JSON that was left unread.
  assert.equal(read(`${chat({ content: 'Hel' }, null)}\n\ndata: ${'a'.repeat(5e6)}\n\n${DONE}\n\n`, false).ending, 'cut')
  for (const end of [6e6, -2]) {
    for (const before of ['', `${chat({}, 'stop')}\n\n`]) assert.equal(read(before + image.slice(0, end), false).ending, 'cut')
  }
})

test('a stream that says it failed has failed, unless a client had stopped reading', () => {
  const partial = `${chat({ content: 'Hel' }, null)}\n\n`
  const finished = `${partial}${chat({}, 'stop')}\n\n`
  const sellerError = 'event: error\ndata: The seller could not complete the request upstream\n\n'
  for (const error of [sellerError, 'event: error\ndata: {"type":"overloaded","message":"boom"}\n\n', 'event: error\ndata: [upstream] timed out\n\n', 'event: error\ndata: {"error":{"mess\n\n', 'event: error\ndata:\ndata: {"code":5}\n\n', `${json({ error: { message: 'boom' } })}\n\n`, ...['boom', ['boom'], true, 500].map((error) => `${json({ error })}\n\n`), `${json([{ error: { message: 'boom' } }])}\n\n`, `${TYPED['both']!('response.failed')}\n\n`]) {
    for (const broke of [false, true]) {
      for (const before of [partial, partial.trimEnd() + '\n', finished, '']) assert.equal(read(before + error, broke).ending, 'failed', before + error)
      for (const [breaks, size] of [['\n\n', 65_536], ['\n', 65_536], ['\n', 1]] as const) {
        assert.deepEqual(read(`${finished}${DONE}${breaks}${error}`, broke, 1, size), { ending: 'whole', needsBlankLine: false }, 'nothing after [DONE] is read')
      }
    }
  }
  assert.equal(read('data: {"id":"c\n\n', false).ending, 'cut', 'another relay closed the event it was cut in')
  assert.equal(read(`${partial}event: error\ndata: {"error":{"mess`, false).ending, 'cut', 'the error did not come whole')
  assert.equal(read(`${partial}${TYPED['both']!('image_generation.partial_image')}\n\n${DONE}\n\n`, false).ending, 'cut', 'the image never came')
})

test('only a reason that is not taken back ends an answer', () => {
  const start = `${chat({ content: 'Hel' }, null)}\n\n${chat({}, 'tool_calls')}\n\n${chat({ content: 'lo' }, null)}\n\n`
  assert.equal(read(start, false).ending, 'cut')
  assert.equal(read(`${chat({ role: 'assistant' }, null, 1)}\n\n${chat({ content: 'Hello' }, 'stop')}\n\n`, false).ending, 'cut', 'the other choice has only begun')
  assert.equal(read(`${chat({ content: 'Hel' }, null)}\n\ndata: {hello}\n\n`, false).ending, 'cut', 'an event that is no JSON is no end')
  assert.equal(read(json({ type: 'message', content: [], stop_reason: null }), false).ending, 'cut', 'a message with no reason has not ended')
  assert.equal(read(`${start}${chat({}, 'stop')}\n\n`, true).ending, 'whole')
  // Some sellers put a reason on every chunk: when such a stream breaks off, only [DONE], or a reason with no text, tells.
  const texts = [...['content', 'text', 'reasoning_content', 'reasoning', 'refusal'].map((key) => ({ [key]: 'a' })), { tool_calls: [{}] }, { function_call: { arguments: 'a' } }]
  for (const body of texts.map((delta) => `${chat(delta, 'stop')}\n\n`.repeat(2))) {
    assert.equal(read(body, false).ending, 'whole', body)
    assert.equal(read(body, true).ending, 'cut', body)
    for (const end of [DONE, chat({}, 'stop')]) assert.equal(read(`${body}${end}\n\n`, true).ending, 'whole', body)
  }
})

test('an event that was cut off, and shows more of the answer, takes back the end before it', () => {
  const finished = `${chat({ content: 'Hel' }, 'stop')}\n\n`
  const image = `${TYPED['data']!('image_generation.completed', { b64_json: 'aa' })}\n\n`
  for (const [before, cut, ending] of [
    [finished, 'data: {"choices":[{"index":0,"delta":{"content":"l', 'cut'],
    [finished, 'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index"', 'cut'],
    [finished, 'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"","tool_calls":[]},"finish', 'whole'],
    [finished, 'data: {"choices":[],"usage":{"completion_tokens_details":{"text_tokens":1', 'whole'],
    [finished, 'data: {"search_results":[{"content":"a page"}],"choices":[],"usage', 'whole'],
    [`event: image_generation.completed\n${image}`, 'data: {"b64_json":"a', 'cut'],
    [`event: image_generation.completed\n${image.trimEnd()}\n`, 'da', 'whole'],
    [image, 'event: image_generation.completed\ndata: {', 'cut'],
    [image, 'event: image_generation.comp', 'cut'],
    [`event: image_generation.completed\n${image.trimEnd()}\n`, 'event: image_generation.completed\n', 'whole'],
    [`event: image_generation.completed\n${image.trimEnd()}\n`, 'data: [', 'cut'],
    [image, 'data: {"type":"image_generation.completed","b64', 'cut'],
  ] as const) {
    assert.equal(read(before + cut, true).ending, ending, before + cut)
    // Another relay can close the event that it was cut in. With two asked for, the answer had not ended before it.
    if (cut !== 'da') assert.equal(read(`${before}${cut}\n\n`, false, 2).ending, ending === 'whole' ? (cut.includes('{') ? 'cut' : 'short') : ending, before + cut)
  }
})

test('an event can have its name after its data, or nothing but its name', () => {
  for (const type of ['response.completed', 'response.incomplete', 'message_stop']) assert.equal(read(`event: ${type}\ndata: {}\n\n`, true).ending, 'whole')
  for (const end of ['', '\n', '\n\n']) assert.equal(read(`${json({ b64_json: 'aa' })}\nevent: image_generation.completed${end}`, true).ending, 'whole')
})

test('a seller cannot keep the proxy busy with a stream that takes long to read', () => {
  const numbers = Array.from({ length: 1024 * 1024 }, () => 1)
  const strings = Array.from({ length: 3000 }, () => 'a'.repeat(1100))
  const began = performance.now()
  read(`${DONE}\n\n${`${json({ a: 1 })}\n\n`.repeat(200_000)}`, false)
  read(json({ numbers, strings }), false)
  read(json({ numbers, strings }), false, 1, 700)
  read(`${'data: {"content"\n\n'.repeat(100_000)}`, false)
  assert.ok(performance.now() - began < 5000)
})

test('[DONE] is no end after text in place of an event, unless the answer had finished', () => {
  for (const nothing of ['null', '[]', '"keepalive"', `ping\n\n${chat({ content: 'lo' }, null)}`]) {
    assert.equal(read(`${chat({ content: 'Hel' }, null)}\n\ndata: ${nothing}\n\n${DONE}\n\n`, true).ending, 'whole', nothing)
  }
  assert.equal(read(`data: [note]\n\ndata: hi\n\n${DONE}\n\n`, false).ending, 'whole')
  assert.equal(read('data: [note\n\ndata: hi\n\n', false).ending, 'unknown')
  const text = 'data: Internal error\n\n'
  assert.equal(read(`${chat({ content: 'Hel' }, null)}\n\n${text}${DONE} \n\n`, false).ending, 'cut')
  assert.equal(read(`${chat({ content: 'Hel' }, 'stop')}\n\n${text}${DONE} \n\n`, false).ending, 'whole')
  assert.equal(read(`${text}${DONE} \n\n`, false).ending, 'whole', 'a format this does not know')
})

test('a stream with many choices is whole once they all are', () => {
  const events = (count: number, reason: string | null): string => Array.from({ length: count }, (_, index) => `${chat({ content: 'a' }, reason, index)}\n\n`).join('')
  assert.equal(read(events(200, null) + events(199, 'stop'), false, 200).ending, 'cut')
  assert.equal(read(events(200, null) + events(200, 'stop'), false, 200).ending, 'whole')
})

test('a group of images that all failed is a failure, and [DONE] ends speech but no preview', () => {
  const event = TYPED['both']!
  const failed = `${event('image_generation.partial_failed', { error: { message: 'boom' } })}\n\n`
  for (const [last, ending] of [[{ usage: {} }, 'failed'], [{ url: 'https://example.com/a.png' }, 'whole'], [{ b64_json: 'aa' }, 'whole']] as const) {
    assert.equal(read(`${failed}${event('image_generation.completed', last)}\n\n`, false).ending, ending)
  }
  const image = `${event('image_generation.partial_succeeded', { url: 'https://example.com/a.png' })}\n\n`
  assert.equal(read(`${failed}${DONE}\n\n`, false).ending, 'cut')
  for (const images of [failed + image, image + failed]) assert.equal(read(`${images}${DONE}\n\n`, false).ending, 'whole')
  assert.equal(read(`${event('speech.audio.delta', { audio: 'aa' })}\n\n${DONE}\n\n`, true).ending, 'whole')
})

function readAs(contentType: string, body: string, broke: boolean): NativeEnding {
  const reply = new NativeStreamEnding(() => 1, contentType)
  for (const part of ['', '\n', body]) reply.feed(Buffer.from(part))
  const { ending, needsBlankLine } = reply.finish(broke)
  assert.equal(needsBlankLine, false)
  return ending
}

test('a reply that is no SSE stream is whole when its connection broke only if it is whole JSON', () => {
  for (const [body, broken, closed] of [
    ['{"data":[{"b64_json":"aa"}]}', 'whole', 'unknown'], [`{"data":[{"b64_json":"${BIG}"}]}`, 'whole', 'unknown'], ['{"data":[{"b64_json":"aa"}]', 'cut', 'cut'],
    ['{"text":"a"}\n{"text":"b"}\n', 'cut', 'unknown'], ['ID3 {', 'cut', 'unknown'], ['', 'cut', 'unknown'],
    ['[{"text":"a"}]', 'whole', 'unknown'], ['[null]', 'whole', 'unknown'], ['{"text":"a","error":null}', 'whole', 'unknown'], ['[{"text":"a"},', 'cut', 'cut'], ['[1] [2]', 'cut', 'unknown'], ['[Music] Hello', 'cut', 'unknown'], ['{"a":1}{"b":2}', 'cut', 'unknown'],
  ] as const) {
    // JSON can come with the wrong content type, or none, which is taken for SSE.
    for (const contentType of /^[{[]/.test(body) ? ['application/json', 'text/event-stream'] : ['application/json; charset=utf-8']) {
      for (const [broke, ending] of [[true, broken], [false, closed]] as const) assert.equal(readAs(contentType, body, broke), ending, body)
    }
  }
  const [image, numbers] = [`{"b64_json":"${'a'.repeat(6e6)}"}`, `{"n":[${'1,'.repeat(3e6)}1]}`]
  assert.deepEqual([image, numbers].map((body) => readAs('application/json', body, true)), ['whole', 'cut'])
  assert.deepEqual([image, numbers].map((body) => readAs('application/json', body.slice(0, -2), false)), ['cut', 'cut'])
  assert.equal(readAs('application/json', numbers, false), 'unknown')
  assert.equal(readAs('application/json', `{"b64_json":"${'a'.repeat(65 * 1024 * 1024)}`, false), 'unknown')
  // What only begins like JSON is no cut JSON.
  assert.equal(readAs('text/plain', '{"text":"a"}', true), 'whole')
  assert.equal(readAs('text/plain', '{ opens a block', false), 'unknown')
  assert.equal(readAs('audio/pcm', '{\0\x01', false), 'unknown')
  for (const contentType of ['application/x-ndjson', 'application/json-seq', 'application/stream+json']) assert.equal(readAs(contentType, '{"text":"a"}\n', true), 'cut', 'one line of more')
  // JSON before the events of a stream says nothing of them.
  const queued = `{"status":"queued"}\n\n${chat({ content: 'Hel' }, null)}\n\n`
  assert.equal(read(queued, false).ending, 'cut')
  assert.equal(read(`${queued}event: error\ndata: boom\n\n`, false).ending, 'failed')
  assert.equal(read(`${queued}${DONE}\n\n`, true).ending, 'whole')
  assert.equal(read('{"status":"queued"}\n\nevent: err', false).ending, 'cut')
})

test('an error in place of a stream has failed, however the seller writes and labels it', () => {
  const errors = [{ error: { message: 'boom' } }, { error: 'boom' }, { error: ['boom'] }, { error: true, message: 'boom' }, { error: 500 }, { type: 'error', message: 'boom' }]
  for (const body of [...errors, ...errors.map((error) => [error]), [{ text: 'a' }, errors[0]]].map((error) => JSON.stringify(error))) {
    for (const broke of [false, true]) {
      for (const contentType of ['text/event-stream', 'application/json', 'application/problem+json; charset=utf-8']) assert.equal(readAs(contentType, body, broke), 'failed', body)
      // These announce no failure trailer.
      for (const contentType of ['text/plain', 'application/x-ndjson', 'application/octet-stream']) assert.equal(readAs(contentType, body, broke), 'cut', body)
    }
  }
})

test('an SSE stream with another content type is judged like one', () => {
  const partial = `${chat({ content: 'Hel' }, null)}\n\n`
  const image = `${TYPED['line']!('image_generation.completed', { b64_json: BIG })}\n\n`
  for (const [body, closed, broken] of [
    [`${partial}${chat({}, 'stop')}\n\n`, 'whole', 'whole'], [`${partial}${DONE}\n\n`, 'whole', 'whole'], [image, 'whole', 'whole'], [partial, 'cut', 'cut'],
    [partial.slice(0, -8), 'cut', 'cut'], [`${partial}event: error\ndata: boom\n\n`, 'failed', 'failed'], [`${json({ error: 'boom' })}\n\n`, 'failed', 'failed'],
    // These can be a text about something else.
    [`A stream looks like this:\n\n${partial}And so on.`, 'unknown', 'cut'], ['Use this:\ndata: {\n  name: "a"\n}\n\nThat is all.', 'unknown', 'cut'],
    ['data: {\n  name: "a"\n}\n\nThat is all.', 'unknown', 'cut'], ['event: error\n\nWe fixed it.\n', 'unknown', 'cut'],
    ['data: hello\n\n', 'unknown', 'cut'], ['event: a talk\ndata:', 'unknown', 'cut'], ['date: today\nda', 'unknown', 'cut'],
  ] as const) {
    for (const [broke, ending] of [[false, closed], [true, broken]] as const) {
      assert.equal(readAs('application/json', body, broke), ending, body)
      for (const contentType of ['text/plain; charset=utf-8', 'application/octet-stream']) assert.equal(readAs(contentType, body, broke), ending === 'failed' ? 'cut' : ending, body)
    }
  }
})

test('a stream in a format this does not know can end after any event, but not inside one', () => {
  for (const body of ['', ': ping\n\n', 'data: hello', `${json({ text: 'a' })}\n\n `, 'data: {hello}\n\n', `${json({ text: 'a' })}\n${json({ text: 'b' })}`, '{"choices":[]}']) assert.equal(read(body, false).ending, 'unknown', body)
  for (const body of ['data: {"text":"a', `${json({ text: 'a' })}\n\ndata:`, 'event: some', 'da', 'data: [DO', `${json({ text: 'a' })}\n\nevent: error\ndata:\n\n`]) assert.equal(read(body, false).ending, 'cut', body)
  assert.equal(read(json({ text: 'a' }), true).ending, 'cut')
})

test('an event spread over lines is read as one, and nothing inside it as an event', () => {
  const body = 'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}],"items":[\ndata: {"error":{"message":"not top-level"}}\ndata: ]}'
  assert.deepEqual(read(body, true), { ending: 'whole', needsBlankLine: true })
  assert.deepEqual(read(`${chat({ content: 'hi' }, null)}\n\n${DONE}`, true), { ending: 'whole', needsBlankLine: true })
  assert.deepEqual(read(`${body}\n\n`, true), { ending: 'whole', needsBlankLine: false })
  assert.equal(read(body.slice(0, -1), true).ending, 'failed', 'not one piece of JSON, so each line counts')
  const unreadable = body.replace('error', 'note')
  assert.equal(read(unreadable.slice(0, -1), true).ending, 'cut')
  assert.equal(read(`${unreadable}\n${DONE}\n\n`, true).ending, 'cut', 'no client can read it')
  assert.equal(read(`${unreadable.replaceAll('stop', '')}\n${chat({}, 'stop')}\n\n`, true).ending, 'cut')
})

test('only what its protocol ends with ends an answer', () => {
  const typed = TYPED['both']!
  const [text, stop] = [chat({ content: 'Hel' }, null), chat({}, 'stop')]
  const responses = typed('response.output_text.delta', { delta: 'Hel' })
  const anthropic = typed('content_block_delta', { delta: { type: 'text_delta', text: 'Hel' } })
  for (const [events, ending, answers] of [
    // A step of the answer that completed is not the answer.
    [[responses, json({ type: 'response.web_search_call.completed', status: 'completed' })], 'cut'],
    [[responses, json({ type: 'response.output_item.done', status: 'completed', item: {} })], 'cut'],
    ...['failed', 'cancelled', 'in_progress'].map((status) => [[json({ object: 'response', status, error: null })], 'cut'] as const),
    // Neither `[DONE]` nor a part of a transcript ends what has an end of its own.
    [[responses, DONE], 'cut'],
    [[anthropic, DONE], 'cut'],
    [[typed('transcript.text.segment', { text: 'Hel' })], 'cut'],
    // A client cannot read past an event that was cut off, unless the answer had finished.
    [[text, 'data: {"choices":[{"index":0,"delta":{"content":"lo', DONE], 'cut'],
    [[text, 'data: {"choices":[{"ind', DONE], 'cut'],
    [[text, stop, 'data: {"choices":[],"usage":{"tot', DONE], 'whole'],
    // Named keep-alive events with no data do not break a stream; an error event with no data does.
    [[text, 'event: ping\ndata:', stop, DONE], 'whole'],
    [[text, 'event: ping', stop, DONE], 'whole'],
    [[anthropic, 'event: ping\ndata:', typed('message_stop', {})], 'whole'],
    [[text, 'event: error', stop, DONE], 'cut'],
    [[chat({ content: 'a' }, 'stop'), 'data: {"choices":[{"ind', chat({ content: 'b' }, 'stop', 1), DONE], 'cut', 2],
    [[typed('image_generation.partial_succeeded', { b64_json: 'aa' }), typed('image_generation.completed', {})], 'short', 2],
  ] as const) {
    for (const broke of [false, true]) assert.equal(read(`${events.join('\n\n')}\n\n`, broke, answers).ending, ending, events.join('\n'))
  }
})

test('events with no blank line between them are one that no client can read', () => {
  for (const typed of Object.values(TYPED)) {
    for (const [name, [events, last, answers]] of Object.entries(streams(typed))) {
      for (let at = 0; at < last; at += 1) {
        const body = `${events.slice(0, at + 1).join('\n\n')}\n${events.slice(at + 1).join('\n\n')}\n\n`
        for (const broke of [false, true]) assert.equal(read(body, broke, answers).ending, 'cut', `${name}: ${body}`)
      }
    }
  }
  // One of its lines can be the seller's error. One failed image of a group is none.
  const [came, no] = [TYPED['both']!('image_generation.partial_succeeded', { b64_json: 'aa' }), json({ error: { message: 'boom' } })]
  const [said, delta, stop] = [chat({ content: 'hi' }, 'stop'), TYPED['line']!('content_block_delta', { delta: { text: 'Hel' } }), TYPED['line']!('message_stop', {})]
  const [failed, end] = [`event: image_generation.partial_failed\n${no}`, TYPED['both']!('image_generation.completed', {})]
  for (const [events, ending] of [[[came, `${came}\n${no}`, end], 'failed'], [[came, `${no}\n${end}`], 'failed'], [[`${failed}\n${came}`, end], 'cut'], [[failed, `${came}\n${end}`], 'cut'],
    [[`${no}\n${DONE}`], 'failed'], [[said, `data: ping\n${no}`], 'failed'], [[said, `${no}\ndata: {"id":"c","ob`], 'failed'],
    // The type of an event can be only in its name.
    [[`${delta}\nevent: ping\ndata: {}`, stop], 'cut'],
    [[`${delta}\nevent: ping`, stop], 'cut'],
    ...['event: ping\ndata: {}', 'event: ping', 'event: ping\ndata:'].map((ping) => [[said, `event: error\ndata: boom\n${ping}`], 'failed'] as const),
    [[said, 'data: {"id":"c","ob\nevent: error\ndata: boom'], 'failed'],
    ...['{note}', '[note]', '{"id":"c","ob', '{'].map((line) => [[`data: ${line}\n${no}`, said], 'failed'] as const)] as const) {
    for (const broke of [false, true]) assert.equal(read(`${events.join('\n\n')}\n\n`, broke, 2).ending, ending, events.join('\n'))
  }
})

test('a native stream\'s summary takes its ending from what the client got', () => {
  const summary = summarizeStreamBody('text/event-stream', Buffer.from(`${chat({ content: 'Hello' }, null)}\n\n${chat({}, 'stop')}`))
  assert.equal(summary.streamState, 'unfinished', 'it has no blank line after its last event')
  assert.equal(withNativeEnding(summary, 'whole').streamState, 'answered')
  assert.deepEqual(withNativeEnding(summary, 'short'), withNativeEnding(summary, 'whole'))
  assert.equal(withNativeEnding(summary, 'cut').streamState, 'unfinished')
  assert.equal(withNativeEnding(summary, 'failed').hasError, true)
  const nothing = summarizeStreamBody('text/event-stream', Buffer.from(`${DONE}\n\n`))
  assert.equal(withNativeEnding(nothing, 'whole').streamState, 'no_events')
})

test('how many answers a request asks for is read from JSON and from a form', () => {
  const form = '--x\r\nContent-Disposition: form-data; name="n"\r\n\r\n3\r\n--x--\r\n'
  for (const [path, contentType, body, answers] of [
    ['/v1/images/generations', 'application/json', '{"n":2}', 2],
    ['/v1/images/edits', 'multipart/form-data; boundary=x', form, 3],
    ['/v1/images/generations', 'application/json', '{}', 1],
    ['/v1/chat/completions', 'application/json', '{"n":2}', 2],
    ['/v1/chat/completions', 'application/json', '{}', 1],
    ['/v1/chat/completions/', 'application/json', '{"n":2}', 2],
    ['/v1/images/generations/', 'application/json', '{"n":2}', 2],
    ['/v1/audio/speech', 'application/json', '{"n":2}', 1],
  ] as const) {
    assert.equal(requestedAnswers({ path, headers: { 'content-type': contentType }, body: Buffer.from(body) }), answers, `${path} ${body}`)
  }
})
