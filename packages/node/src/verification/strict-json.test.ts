import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseStrictJson } from './strict-json.js';

describe('strict JSON', () => {
  it('is the same parser the verifier plugin uses', () => {
    const verifier = readFileSync(new URL('../../../antseed-verifier/src/strict-json.ts', import.meta.url), 'utf8');
    expect(readFileSync(new URL('./strict-json.ts', import.meta.url), 'utf8')).toBe(verifier);
  });

  it('refuses a repeated key, also when it is written with an escape', () => {
    expect(parseStrictJson('{"a":{"store":false},"b":[{"store":false}]}')).toEqual({ a: { store: false }, b: [{ store: false }] });
    expect(() => parseStrictJson('{"store":false,"store":true}')).toThrow();
    expect(() => parseStrictJson('{"a":[{"store":false,"\\u0073tore":true}]}')).toThrow();
  });
});
