import { describe, expect, it } from 'vitest'
import { parseStrictJson, STRICT_JSON_MAX_DEPTH } from './strict-json.js'
import { parseJson } from './seller-config-rules.js'
import { decodeAttestRequest, decodeAttestResponse } from './shared.js'

describe('parseStrictJson', () => {
  it.each([
    'null', 'true', '-1.5e3', '""', '[]', '{}',
    ' { "a" : [ 1 , { "a" : "}{][" } ] , "b" : "a\\"b\\\\" } \n',
    '{"a":{"x":1},"b":{"x":1}}',
    '["same","same",{"same":"same"}]',
    '{"k\\\\":1,"k":2}',
  ])('reads %s like JSON.parse', (text) => {
    expect(parseStrictJson(text)).toStrictEqual(JSON.parse(text))
  })

  it.each([
    '{"store":false,"store":true}',
    '{"store":false,"\\u0073tore":true}',
    '{"a":[{"b":{"store":false , "x":[{}], "st\\u006fre" : true}}]}',
    '{"":1,"":2}',
  ])('rejects a repeated key: %s', (text) => {
    expect(() => JSON.parse(text)).not.toThrow()
    expect(() => parseStrictJson(text)).toThrow(/repeats the key/)
  })

  it.each(['__proto__', 'constructor', 'prototype', '\\u005f_proto__'])('rejects the key %s at any depth', (key) => {
    expect(() => parseStrictJson(`{"a":[{"${key}":{"store":true}}]}`)).toThrow(/forbidden key/)
    expect(parseStrictJson(`{"a":"${key}"}`)).toBeTruthy()
  })

  it.each(['', '{} {}', '{}x', '[1,]', "{'a':1}", '{"a":1,}', '\uFEFF{}', '{"a":NaN}', '{"a"', '"\n"', '/**/{}'])('rejects invalid JSON: %j', (text) => {
    expect(() => parseStrictJson(text)).toThrow(SyntaxError)
  })

  it('limits nesting', () => {
    const nested = (depth: number) => '['.repeat(depth) + ']'.repeat(depth)
    expect(() => parseStrictJson(nested(STRICT_JSON_MAX_DEPTH))).not.toThrow()
    expect(() => parseStrictJson(nested(STRICT_JSON_MAX_DEPTH + 1))).toThrow(/nested more than 64/)
    expect(() => parseStrictJson(nested(100_000))).toThrow(/nested more than 64/)
  })
})

describe('strict parsing where a counterparty or an operator writes the JSON', () => {
  const bytes = (text: string) => new TextEncoder().encode(text)
  const nonce = Buffer.alloc(32).toString('base64')

  it('rejects a seller config or compose file with a repeated key', () => {
    expect(() => parseJson('{"seller":{},"seller":{}}', 'seller config')).toThrow(/seller config is refused: .*repeats the key "seller"/)
  })

  it('rejects an attestation request or response with a repeated key', () => {
    expect(() => decodeAttestRequest(bytes(`{"nonce":"${nonce}","caps":[],"caps":["seller-bound"]}`))).toThrow(/repeats the key/)
    expect(() => decodeAttestResponse(bytes('{"evidence":{"seller-bound":"AA==","seller-\\u0062ound":"AQ=="}}'))).toThrow(/repeats the key/)
    expect(() => decodeAttestResponse(bytes('{"evidence":{"__proto__":"AA=="}}'))).toThrow(/forbidden key/)
  })
})
