import assert from 'node:assert/strict'
import { test } from 'node:test'
import { topLevelResponse } from './top-level-json.js'

const read = (text: string) => topLevelResponse(Buffer.from(text))

test('the id and storage of a long response are read as JSON.parse reads them, and nothing else', () => {
  const cases: Array<[response: Record<string, unknown>, read: Record<string, unknown>]> = [
    [{ id: 'resp_1', store: false, output: [] }, { id: 'resp_1', store: false, output: [] }],
    // Names inside an item or a string are not the response's own.
    [{ output: [{ id: 'item', store: false, content: [{ text: '"id":"text"},{' }] }], id: 'resp_1' }, { output: [], id: 'resp_1' }],
    [{ usage: { a: { b: [1] } }, 'k"{[\\"': '\\\\"', n: -1.5e3, zero: 0, none: null, é: '😀"', id: 'é"]}\\', output: [['\\'], ['"']] }, { id: 'é"]}\\', output: [] }],
    [{ metadata: { quotes: '\\"\\\\"' }, output: [{}, [], '', 1], store: null, id: 7 }, { output: [], store: null, id: 7 }],
    [{ id: { id: 'no' }, output: [], store: true }, { id: {}, output: [], store: true }],
  ]
  for (const [response, fields] of cases) {
    for (const text of [JSON.stringify(response), ` \n${JSON.stringify(response, null, 2)}\r\n\t`]) assert.deepEqual(read(text), fields, text)
  }
  // Of a repeated name the last counts, and a name may be escaped.
  assert.deepEqual(read('{"id":"a","output":{},"st\\u006Fre":false,"output":[1],"id":"b"}'), { id: 'b', output: [], store: false })
})

test('nothing is read of what is no whole response', () => {
  const whole = JSON.stringify({ id: 'resp_1', output: [{ text: 'a "quoted" \\ word' }], store: true, n: 12 })
  assert.equal(read(whole)?.['id'], 'resp_1')
  for (let length = 0; length < whole.length; length += 1) assert.equal(read(whole.slice(0, length)), null, whole.slice(0, length))
  for (const text of [
    `${whole}}`, `${whole} x`, `${whole}${whole}`, `[${whole}]`, '"resp_1"', '{}', '}{"id":"resp_1","output":[]}', ']{"id":"resp_1","output":[]}',
    // Brackets that don't match, however deep.
    '{"output":[1},"id":"resp_1"}', '{"id":"resp_1","output":[{"a":1]]}', '{"id":"resp_1","output":[{"a":[1}]}]}', '{"output":[],"id":"resp_1","usage":{"a":[}]}}',
    `{"id":"resp_1","output":${'['.repeat(2_000)}${']'.repeat(2_000)}}`,
    '{"id":"resp_1" "output":[]}', '{id:"resp_1","output":[]}', '{"id":"resp_1","output":[],}', '{"id" "resp_1","output":[]}', '{"id":"resp_1","output":[],"n":01}', '{"id":resp_1,"output":[]}', '{"id":"\\x","output":[]}',
    // No response at all.
    '{"id":"msg_1","content":"Hello"}', '{"id":"resp_1","output":{}}', '{"id":"resp_1","output":"text"}', '{"id":"resp_1","response":{"output":[]}}',
  ]) assert.equal(read(text), null, text.slice(0, 80))
})

test('a response with very many fields leaves next to nothing behind', () => {
  const wide = Buffer.from(`{"id":"resp_1",${Array.from({ length: 350_000 }, (_, n) => `"k${n}":[]`).join()},"output":[]}`)
  assert.ok(wide.length > 4 * 1024 * 1024)
  assert.deepEqual(topLevelResponse(wide), { id: 'resp_1', output: [] })
})
