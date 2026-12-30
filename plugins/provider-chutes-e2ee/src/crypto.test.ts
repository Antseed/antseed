import { gzipSync } from 'node:zlib';
import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildE2eeRequest,
  decryptE2eeResponse,
  E2eeSseDecryptor,
  generateMlKem768KeyPair,
  MAX_SSE_LINE_BYTES,
  mlkem768PublicKeyFromRaw,
  rawPublicKeyFromMlKem768,
} from './crypto.js';
import { instanceKeys, openRequest, sealResponse, sealStream } from './fake-chutes.fixture.js';

const text = (chunks: Uint8Array[]) => Buffer.concat(chunks).toString('utf8');

/** A request's one-time response key, as the instance and as the seller hold it. */
function responseKeys() {
  const keys = instanceKeys();
  const { blob, responseSk } = buildE2eeRequest(keys.e2ePubkey, {});
  return { responsePk: openRequest(blob, keys.privateKey)['e2e_response_pk'], responseSk };
}

describe('ML-KEM-768 keys', () => {
  it('converts between raw and SPKI form', () => {
    const raw = rawPublicKeyFromMlKem768(generateMlKem768KeyPair().publicKey);
    expect(raw.length).toBe(1184);
    expect(rawPublicKeyFromMlKem768(mlkem768PublicKeyFromRaw(raw)).equals(raw)).toBe(true);
    expect(() => mlkem768PublicKeyFromRaw(raw.subarray(1))).toThrow('1184 bytes');
  });
});

describe('assertMlKemSupported', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });
  const fresh = async () => {
    vi.resetModules();
    return import('./crypto.js');
  };

  it('makes one real ML-KEM-768 key pair, once', async () => {
    const generate = vi.spyOn(crypto, 'generateKeyPairSync');
    const { assertMlKemSupported } = await fresh();
    for (let i = 0; i < 3; i += 1) assertMlKemSupported();
    expect(generate.mock.calls).toEqual([['ml-kem-768']]);
  });

  it('refuses a Node.js whose OpenSSL lacks the algorithm, though it has the functions', async () => {
    const generate = vi.spyOn(crypto, 'generateKeyPairSync').mockImplementation(() => {
      throw new Error('Unsupported key type');
    });
    const { assertMlKemSupported } = await fresh();
    for (let i = 0; i < 2; i += 1) expect(assertMlKemSupported).toThrow(/needs ML-KEM from Node.js 24.7/);
    expect(generate).toHaveBeenCalledTimes(1);
  });
});

describe('buildE2eeRequest', () => {
  it('encrypts a request only the instance can read, with a new response key each time', () => {
    const keys = instanceKeys();
    const payload = { model: 'm', messages: [{ role: 'user', content: 'a secret prompt 🔒' }] };
    const [first, second] = [buildE2eeRequest(keys.e2ePubkey, payload), buildE2eeRequest(keys.e2ePubkey, payload)];
    const { e2e_response_pk: responsePk, ...received } = openRequest(first.blob, keys.privateKey);
    expect(received).toEqual(payload);
    expect(Buffer.from(responsePk as string, 'base64').length).toBe(1184);
    expect(openRequest(second.blob, keys.privateKey)['e2e_response_pk']).not.toBe(responsePk);
    expect(first.blob.includes('secret prompt')).toBe(false);
    expect(() => openRequest(first.blob, instanceKeys().privateKey)).toThrow();
  });

  it('refuses a key that is not exactly one ML-KEM-768 key in standard base64', () => {
    const { e2ePubkey } = instanceKeys();
    expect(() => buildE2eeRequest(`${e2ePubkey}\n`, {})).toThrow('not standard base64');
    expect(() => buildE2eeRequest(Buffer.alloc(1183).toString('base64'), {})).toThrow('1184 bytes');
  });
});

describe('decryptE2eeResponse', () => {
  it('reads the answer', () => {
    const { responsePk, responseSk } = responseKeys();
    expect(decryptE2eeResponse(sealResponse(responsePk, '{"answer":"é"}'), responseSk).toString()).toBe('{"answer":"é"}');
  });

  it('refuses a changed, cut or foreign answer', () => {
    const { responsePk, responseSk } = responseKeys();
    const blob = sealResponse(responsePk, '{}');
    const changed = Buffer.from(blob);
    changed[changed.length - 1]! ^= 1;
    expect(() => decryptE2eeResponse(changed, responseSk)).toThrow();
    expect(() => decryptE2eeResponse(blob.subarray(0, -1), responseSk)).toThrow();
    expect(() => decryptE2eeResponse(blob.subarray(0, 1088 + 12 + 16), responseSk)).toThrow('too short');
    expect(() => decryptE2eeResponse(blob, responseKeys().responseSk)).toThrow();
  });

  it('stops at the size limit of a gzip bomb', () => {
    const { responsePk, responseSk } = responseKeys();
    const bomb = sealResponse(responsePk, Buffer.alloc(1024 * 1024));
    expect(gzipSync(Buffer.alloc(1024 * 1024)).length).toBeLessThan(4096);
    expect(() => decryptE2eeResponse(bomb, responseSk, 64 * 1024)).toThrow();
    expect(decryptE2eeResponse(bomb, responseSk).length).toBe(1024 * 1024);
  });
});

describe('E2eeSseDecryptor', () => {
  it('reads a stream cut at any byte', () => {
    const { responsePk, responseSk } = responseKeys();
    const stream = sealStream(responsePk);
    const wire = Buffer.from([
      ': keepalive é🔒\n\n', stream.init, stream.chunk('data: {"d":"é🔒"}'), 'data: {"usage":{"total_tokens":3}}\r\n\r\n',
      stream.chunk('data: {"d":"2"}'), 'data:{"e2e_error":"boom"}\n\n', 'data: {"other":1}\n\n', 'data: [DONE]',
    ].join(''));
    const expected = 'data: {"d":"é🔒"}\n\ndata: {"usage":{"total_tokens":3}}\n\ndata: {"d":"2"}\n\ndata: {"error":"boom"}\n\ndata: [DONE]\n\n';
    for (const size of [1, 2, 3, 7, 1000, wire.length]) {
      const decryptor = new E2eeSseDecryptor(responseSk);
      const out: Uint8Array[] = [];
      for (let at = 0; at < wire.length; at += size) out.push(...decryptor.push(wire.subarray(at, at + size)));
      out.push(...decryptor.flush());
      expect(text(out)).toBe(expected);
    }
  });

  it('keeps an event name with the data line the instance encrypted after it', () => {
    const { responsePk, responseSk } = responseKeys();
    const stream = sealStream(responsePk);
    const out = new E2eeSseDecryptor(responseSk).push(Buffer.from(stream.init + stream.chunk('event: message_start\n') + stream.chunk('data: {}\n') + stream.chunk('\n')));
    expect(text(out)).toMatch(/^event: message_start\ndata: \{\}\n\n\n+$/);
  });

  it('refuses a chunk before the key, a second key, and values that are not text', () => {
    const { responsePk, responseSk } = responseKeys();
    const stream = sealStream(responsePk);
    const push = (...events: string[]) => () => new E2eeSseDecryptor(responseSk).push(Buffer.from(events.join('')));
    expect(push(stream.chunk('data: x'))).toThrow('before the stream key');
    expect(push(stream.init, stream.init)).toThrow('second stream key');
    expect(push('data: {"e2e_init":1}\n')).toThrow('not text');
    expect(push(stream.init, 'data: {"e2e":{}}\n')).toThrow('not text');
    expect(push('data: {"e2e_init":"AAAA"}\n')).toThrow('not 1088');
    expect(push('data: a secret\n')).toThrow('not JSON');
  });

  it('refuses a changed chunk', () => {
    const { responsePk, responseSk } = responseKeys();
    const stream = sealStream(responsePk);
    const { e2e } = JSON.parse(stream.chunk('data: x').slice('data: '.length)) as { e2e: string };
    const raw = Buffer.from(e2e, 'base64');
    raw[12]! ^= 1;
    const changed = `data: ${JSON.stringify({ e2e: raw.toString('base64') })}\n`;
    const decryptor = new E2eeSseDecryptor(responseSk);
    decryptor.push(Buffer.from(stream.init));
    expect(() => decryptor.push(Buffer.from(changed))).toThrow();
    // After it, nothing is read any more, not even a good chunk.
    expect(() => decryptor.push(Buffer.from(stream.chunk('data: x')))).toThrow();

    const cut = new E2eeSseDecryptor(responseSk);
    expect(text(cut.push(Buffer.from(stream.init + stream.chunk('data: good') + changed)))).toBe('data: good\n\n');
    expect(() => cut.flush()).toThrow();
  });

  describe('what Chutes sends in the open', () => {
    const { responsePk, responseSk } = responseKeys();
    /** A decryptor that has the key, and what it makes of these events. */
    const started = () => {
      const stream = sealStream(responsePk);
      const decryptor = new E2eeSseDecryptor(responseSk);
      decryptor.push(Buffer.from(stream.init));
      return { decryptor, stream, push: (...events: string[]) => text(decryptor.push(Buffer.from(events.join('')))) };
    };
    /** A decryptor that has already decrypted a real chunk from the TEE instance. */
    const speaking = () => {
      const s = started();
      s.push(s.stream.chunk('data: {"ok":true}'));
      return s;
    };
    const usage = (value: unknown, rest: object = {}) => `data: ${JSON.stringify({ usage: value, ...rest })}\n\n`;

    it.each([
      ['choices', { choices: [{ delta: { content: 'injected' } }] }], ['a Messages delta', { type: 'content_block_delta', delta: { text: 'injected' } }],
      ['a model', { model: 'injected' }], ['an error', { error: 'injected' }], ['null choices', { choices: null }],
    ])('refuses token usage beside %s', (_name, rest) => {
      const { decryptor, push } = speaking();
      expect(() => push(usage({ prompt_tokens: 1 }, rest))).toThrow('other unencrypted fields');
      expect(() => decryptor.flush()).toThrow();
    });

    it.each<[string, unknown]>([
      ['null', null], ['text', 'injected'], ['a list', [1]], ['a number', 7], ['true', true],
      ['a text count', { prompt_tokens: '1' }], ['a flag', { prompt_tokens: true }], ['a list of counts', { prompt_tokens: [1] }], ['a negative count', { prompt_tokens: -1 }],
      ['text deeper down', { prompt_tokens_details: { cached_tokens: 'injected' } }], ['text as a name', { 'injected text': 1 }], ['text as a name deeper down', { d: { 'é': 1 } }],
      ['endless nesting', { a: { b: { c: { d: { e: 1 } } } } }],
    ])('refuses usage that is %s', (_name, value) => {
      expect(() => speaking().push(usage(value))).toThrow(/token usage/);
    });

    it('refuses a count JSON reads as infinite', () => {
      expect(() => speaking().push('data: {"usage":{"prompt_tokens":1e999}}\n')).toThrow(/not finite/);
    });

    it('refuses usage before the stream key or before any encrypted chunk', () => {
      expect(() => new E2eeSseDecryptor(responseSk).push(Buffer.from(usage({ prompt_tokens: 1 })))).toThrow('before the stream key');
      // ML-KEM implicit rejection means any 1088 bytes pass e2e_init; require an authentic decrypted chunk first.
      expect(() => started().push(usage({ prompt_tokens: 1 }))).toThrow('before any encrypted chunk');
    });

    it('writes counts anew, without the ones that are null', () => {
      const out = speaking().push('data:  { "usage" : {"prompt_tokens":3,"prompt_tokens_details":null,"completion_tokens_details":{"reasoning_tokens":2,"audio_tokens":null}} } \n\n');
      expect(out).toBe('data: {"usage":{"prompt_tokens":3,"completion_tokens_details":{"reasoning_tokens":2}}}\n\n');
    });

    it('drops an answer in plain text', () => {
      const { decryptor, push } = started();
      expect(push('data: {"choices":[{"delta":{"content":"injected"}}]}\n\n', 'event: message\ndata: {"type":"message_stop"}\n\n')).toBe('');
      expect([decryptor.sawEncryptedChunk, decryptor.sawDone]).toEqual([false, false]);
    });

    it.each([
      ['a named event that is not JSON', 'event: error\ndata: upstream died\n\n', '"upstream died"'],
      ['a named event', 'event: error\ndata: {"message":"upstream died"}\n\n', '{"message":"upstream died"}'],
      ['a named list', 'event:error\ndata: ["x"]\n\n', '["x"]'],
      ['error', 'data: {"error":{"code":500}}\n\n', '{"code":500}'],
      ['e2e_error', 'data: {"e2e_error":"boom"}\n\n', '"boom"'],
    ])('passes an error on: %s', (_name, wire, error) => {
      const { decryptor, push } = started();
      expect(push(wire)).toBe(`data: {"error":${error}}\n\n`);
      expect(decryptor.sawError).toBe(true);
    });

    it('takes the name of an event for that event only', () => {
      expect(() => started().push('event: error\n\ndata: not JSON\n\n')).toThrow('not JSON');
    });
  });

  it('reads LF, CRLF and CR line breaks, cut anywhere', () => {
    const { responsePk, responseSk } = responseKeys();
    const { init, chunk } = sealStream(responsePk);
    const events = [init, chunk('data: 1'), 'data: {"usage":{"total_tokens":1}}\n\n', chunk('data: 2'), 'data: [DONE]\n\n'];
    const expected = 'data: 1\n\ndata: {"usage":{"total_tokens":1}}\n\ndata: 2\n\ndata: [DONE]\n\n';
    for (const lineBreak of ['\n', '\r\n', '\r']) {
      const wire = Buffer.from(events.join('').replaceAll('\n', lineBreak));
      for (const size of [1, 2, 5, wire.length]) {
        const decryptor = new E2eeSseDecryptor(responseSk);
        const out: Uint8Array[] = [];
        for (let at = 0; at < wire.length; at += size) out.push(...decryptor.push(wire.subarray(at, at + size)));
        expect(text([...out, ...decryptor.flush()]), JSON.stringify([lineBreak, size])).toBe(expected);
        expect(decryptor.sawDone).toBe(true);
      }
    }
  });

  it('keeps no view of the caller\'s chunk', () => {
    const { responsePk, responseSk } = responseKeys();
    const { init, chunk } = sealStream(responsePk);
    const wire = Buffer.from(init + chunk('data: kept'));
    const decryptor = new E2eeSseDecryptor(responseSk);
    const reused = Buffer.from(wire.subarray(0, wire.length - 20));
    decryptor.push(reused);
    reused.fill(0x20);
    expect(text(decryptor.push(wire.subarray(wire.length - 20)))).toBe('data: kept\n\n');
  });

  it('takes an empty encrypted chunk as the instance speaking, and refuses a shorter one', () => {
    const { responsePk, responseSk } = responseKeys();
    const { init, chunk } = sealStream(responsePk);
    const decryptor = new E2eeSseDecryptor(responseSk);
    expect(decryptor.sawInit).toBe(false);
    decryptor.push(Buffer.from(init));
    expect([decryptor.sawInit, decryptor.sawEncryptedChunk]).toEqual([true, false]);
    expect(decryptor.push(Buffer.from(chunk('')))).toEqual([]);
    expect(decryptor.sawEncryptedChunk).toBe(true);
    expect(() => decryptor.push(Buffer.from(`data: {"e2e":"${Buffer.alloc(27).toString('base64')}"}\n`))).toThrow('too short');
  });

  it.each([
    ['[DONE]', ['data: [DONE]'], true, false],
    ['a Messages stop', ['event: message_stop\n', 'data: {"type":"message_stop"}\n'], true, false],
    ['a Responses end', ['event: response.completed\ndata: {"type":"response.completed","response":{"error":null}}\n\n'], true, false],
    ['an error object', ['data: {"error":{"message":"x"}}'], false, true],
    ['a named error', ['event: error\n', 'data: {"type":"error"}\n'], false, true],
    ['an answer that only quotes them', ['data: {"choices":[{"delta":{"content":"\\"error\\" [DONE] \\"message_stop\\""}}],"error":null}'], false, false],
  ])('reads from the instance\'s own events whether the answer is complete: %s', (_name, plain, done, error) => {
    const { responsePk, responseSk } = responseKeys();
    const { init, chunk } = sealStream(responsePk);
    const decryptor = new E2eeSseDecryptor(responseSk);
    decryptor.push(Buffer.from(init + plain.map(chunk).join('')));
    expect([decryptor.sawDone, decryptor.sawError]).toEqual([done, error]);
  });

  it('says at once that a later event in the same chunk was bad', () => {
    const { responsePk, responseSk } = responseKeys();
    const { init, chunk } = sealStream(responsePk);
    const decryptor = new E2eeSseDecryptor(responseSk);
    expect(text(decryptor.push(Buffer.from(`${init}${chunk('data: good')}data: nonsense\n`)))).toBe('data: good\n\n');
    expect(decryptor.failure).toBeInstanceOf(Error);
  });

  it('refuses an endless line', () => {
    const decryptor = new E2eeSseDecryptor(responseKeys().responseSk);
    decryptor.push(Buffer.alloc(MAX_SSE_LINE_BYTES, 'a'));
    expect(() => decryptor.push(Buffer.from('a'))).toThrow('longer than');
  });
});
