import assert from 'node:assert/strict'
import { test } from 'node:test'
import { topLevelJson } from './top-level-json.js'

const read = (text: string) => topLevelJson(Buffer.from(text))

test('the top level of a long JSON object is read as JSON.parse reads it, with what is nested left out', () => {
  const cases: Array<[object: Record<string, unknown>, top: Record<string, unknown>]> = [
    [{}, {}],
    [{ id: 'resp_1', store: false, output: [] }, { id: 'resp_1', store: false, output: [] }],
    // Names inside an item or a string are not the object's own.
    [{ output: [{ id: 'item', store: false, content: [{ text: '"id":"text"},{' }] }], id: 'resp_1' }, { output: [], id: 'resp_1' }],
    [{ usage: { a: { b: [1] } }, id: 'a"]}\\', 'k"{[\\"': '\\\\"', n: -1.5e3, none: null, é: '😀"' }, { usage: {}, id: 'a"]}\\', 'k"{[\\"': '\\\\"', n: -1.5e3, none: null, é: '😀"' }],
    [{ metadata: { quotes: '\\"\\\\"' }, output: [['\\'], ['"']], id: 'last' }, { metadata: {}, output: [], id: 'last' }],
  ]
  for (const [object, top] of cases) {
    for (const text of [JSON.stringify(object), ` \n${JSON.stringify(object, null, 2)}\n`]) assert.deepEqual(read(text), top, text)
  }
})

test('what is no whole JSON object has no top level', () => {
  const whole = JSON.stringify({ id: 'resp_1', output: [{ text: 'a "quoted" \\ word' }], store: true })
  for (let length = 0; length < whole.length; length += 1) assert.equal(read(whole.slice(0, length)), null, whole.slice(0, length))
  for (const text of [`${whole}}`, `${whole} x`, `${whole}${whole}`, `[${whole}]`, '"resp_1"', '}{"id":"resp_1"}', ']{"id":"resp_1"}', '{"id":"resp_1"}}{', '{"output":[1},"id":"resp_1"}', '{"id":"resp_1" "output":[]}', '{id:"resp_1"}']) {
    assert.equal(read(text), null, text)
  }
})
