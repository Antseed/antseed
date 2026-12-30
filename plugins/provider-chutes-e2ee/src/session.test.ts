import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE, API_KEY, CHUTE_ID, FakeChutes, fakeInstance, instanceKeys, MODEL, passGpu, verifyChutesQuote } from './fake-chutes.fixture.js';
import { ChutesApiError, ChutesModelError, ChutesNoVerifiedInstanceError, ChutesSessionManager, DEFAULT_VERIFY_TTL_MS, type ChutesSessionConfig } from './session.js';

const OTHER_CHUTE = '99999999-9999-4999-8999-999999999999';
let chutes: FakeChutes;
let now: number;

beforeEach(() => {
  chutes = new FakeChutes();
  now = Date.parse('2026-12-01T00:00:00Z');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const manager = (config: Partial<ChutesSessionConfig> = {}) => new ChutesSessionManager({
  apiBase: API_BASE,
  apiKey: API_KEY,
  fetchFn: chutes.fetch,
  verifyQuote: verifyChutesQuote,
  verifyGpu: passGpu,
  now: () => now,
  ...config,
});

describe('resolveChuteId', () => {
  it('finds the chute of exactly this name, and remembers it for five minutes', async () => {
    const sessions = manager();
    expect(await sessions.resolveChuteId(MODEL)).toBe(CHUTE_ID);
    expect(await sessions.resolveChuteId(MODEL)).toBe(CHUTE_ID);
    expect(chutes.calls.length).toBe(1);
    const [call] = chutes.calls;
    expect(call!.url.search).toBe(`?include_public=true&name=${encodeURIComponent(MODEL)}`);
    expect(call!.redirect).toBe('error');
    now += 5 * 60_000;
    await sessions.resolveChuteId(MODEL);
    expect(chutes.calls.length).toBe(2);
  });

  it('refuses a chute outside confidential hardware, and a name no chute has', async () => {
    await expect(manager().resolveChuteId('example/Unknown')).rejects.toThrow('no chute named');
    chutes.tee = false;
    await expect(manager().resolveChuteId(MODEL)).rejects.toThrow('does not run in confidential hardware');
  });

  it('refuses a name two confidential chutes have, until the seller pins one', async () => {
    const named = (chute_id: unknown, over: object = {}) => ({ name: MODEL, chute_id, tee: true, ...over });
    chutes.lookupItems = [named(CHUTE_ID), named(OTHER_CHUTE)];
    const attempt = manager().resolveChuteId(MODEL);
    await expect(attempt).rejects.toBeInstanceOf(ChutesModelError);
    await expect(attempt).rejects.toThrow(/2 public confidential chutes named .*CHUTES_E2EE_CHUTE_IDS_JSON/);
    expect(await manager({ chuteIdOverrides: { [MODEL.toLowerCase()]: OTHER_CHUTE } }).resolveChuteId(MODEL)).toBe(OTHER_CHUTE);

    // A namesake outside confidential hardware, or whose name only looks alike, is no candidate.
    chutes.lookupItems = [named(OTHER_CHUTE, { tee: false }), named(OTHER_CHUTE, { tee: 'true' }), named(OTHER_CHUTE, { name: MODEL.toUpperCase() }), named(CHUTE_ID)];
    expect(await manager().resolveChuteId(MODEL)).toBe(CHUTE_ID);
    for (const id of ['../../admin', '', 7, undefined]) {
      chutes.lookupItems = [named(id)];
      await expect(manager().resolveChuteId(MODEL)).rejects.toBeInstanceOf(ChutesModelError);
    }
  });

  it('shares one lookup between requests that arrive together, and repeats a failed one', async () => {
    const sessions = manager();
    chutes.lookupItems = [];
    const failed = await Promise.allSettled([sessions.resolveChuteId(MODEL), sessions.resolveChuteId(MODEL)]);
    expect(failed.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(chutes.calls.length).toBe(1);
    chutes.lookupItems = undefined;
    expect(await Promise.all(Array.from({ length: 5 }, () => sessions.resolveChuteId(MODEL)))).toEqual(Array(5).fill(CHUTE_ID));
    expect(chutes.calls.length).toBe(2);
  });

  it('finds a pinned chute by the service name too, the model name first', async () => {
    const sessions = manager({ chuteIdOverrides: { service: OTHER_CHUTE, [MODEL.toLowerCase()]: CHUTE_ID } });
    expect(await sessions.resolveChuteId('example/Else', 'Service')).toBe(OTHER_CHUTE);
    expect(await sessions.resolveChuteId(MODEL, 'service')).toBe(CHUTE_ID);
    expect(chutes.calls).toEqual([]);
  });

  it('looks up neither a chute id nor a model mapped to one', async () => {
    const sessions = manager({ chuteIdOverrides: { [MODEL.toLowerCase()]: OTHER_CHUTE } });
    expect(await sessions.resolveChuteId(CHUTE_ID)).toBe(CHUTE_ID);
    expect(await sessions.resolveChuteId(MODEL)).toBe(OTHER_CHUTE);
    expect(chutes.calls).toEqual([]);
  });
});

describe('acquireSession', () => {
  it('verifies an instance once and uses each of its nonces once', async () => {
    const sessions = manager();
    const used = [];
    for (let i = 0; i < 5; i += 1) used.push(await sessions.acquireSession(CHUTE_ID));
    expect(used.map(({ nonce }) => nonce)).toEqual(['nonce-1', 'nonce-2', 'nonce-3', 'nonce-4', 'nonce-5']);
    expect(used[0]).toMatchObject({ instanceId: 'instance-1', e2ePubkey: chutes.instances[0]!.keys.e2ePubkey });
    expect(chutes.count('/e2e/instances/')).toBe(3);
    expect(chutes.count('/evidence')).toBe(1);
  });

  it('lists new nonces five seconds before Chutes expires them, or when told they are refused', async () => {
    const sessions = manager();
    await sessions.acquireSession(CHUTE_ID);
    now += 50_000;
    expect((await sessions.acquireSession(CHUTE_ID)).nonce).toBe('nonce-3');
    sessions.invalidateNonces(CHUTE_ID);
    expect((await sessions.acquireSession(CHUTE_ID)).nonce).toBe('nonce-5');
    expect(chutes.count('/evidence')).toBe(1);
  });

  it('lists the nonces again when they expired while the instances were checked', async () => {
    const sessions = manager({ verifyGpu: async () => {
      now += 60_000;
      return { ok: true, detail: 'slow' };
    } });
    expect((await sessions.acquireSession(CHUTE_ID)).nonce).toBe('nonce-3');
  });

  it('spreads requests over the verified instances', async () => {
    chutes.instances = [fakeInstance('a'), fakeInstance('b')];
    const sessions = manager();
    const ids = [];
    for (let i = 0; i < 4; i += 1) ids.push((await sessions.acquireSession(CHUTE_ID)).instanceId);
    expect(ids).toEqual(['a', 'b', 'a', 'b']);
  });

  it('checks an instance again once its last check is too old', async () => {
    const sessions = manager();
    await sessions.acquireSession(CHUTE_ID);
    now += DEFAULT_VERIFY_TTL_MS;
    await sessions.acquireSession(CHUTE_ID);
    expect(chutes.count('/evidence')).toBe(2);
  });

  it('checks an instance again when it lists another key', async () => {
    const sessions = manager();
    await sessions.acquireSession(CHUTE_ID);
    chutes.instances[0]!.keys = instanceKeys();
    sessions.invalidateNonces(CHUTE_ID);
    expect((await sessions.acquireSession(CHUTE_ID)).e2ePubkey).toBe(chutes.instances[0]!.keys.e2ePubkey);
    expect(chutes.count('/evidence')).toBe(2);
  });

  const flipLast = (base64: unknown) => {
    const bytes = Buffer.from(base64 as string, 'base64');
    bytes[bytes.length - 1]! ^= 1;
    return bytes.toString('base64');
  };

  it.each<[string, () => Partial<ChutesSessionConfig>, RegExp]>([
    ['a listed key the evidence does not bind', () => {
      chutes.instances[0]!.listedPubkey = instanceKeys().e2ePubkey;
      return {};
    }, /does not bind/],
    ['an unapproved VM image', () => ({ approvedMeasurements: [] }), /no approved Chutes VM image/],
    ['a GPU NVIDIA does not vouch for', () => ({ verifyGpu: async () => ({ ok: false, detail: 'not confidential' }) }), /GPU attestation failed/],
    ['a changed attestation signature', () => {
      chutes.tamper = (raw) => ({ ...raw, signature: flipLast(raw['signature']) });
      return {};
    }, /signature does not verify/],
    ['a workload of another launch', () => {
      chutes.tamper = (raw) => ({ ...raw, workload: { ...(raw['workload'] as object), config_id: 'another' } });
      return {};
    }, /another launch config/],
  ])('never hands out %s', async (_name, arrange, reason) => {
    const sessions = manager(arrange());
    const attempt = sessions.acquireSession(CHUTE_ID);
    await expect(attempt).rejects.toBeInstanceOf(ChutesNoVerifiedInstanceError);
    await expect(attempt).rejects.toThrow(reason);
  });

  it('uses only the instances that verify, and tries the others again after a pause', async () => {
    chutes.instances = [fakeInstance('bad'), fakeInstance('good')];
    chutes.tamper = (raw) => (raw['instance_id'] === 'bad' ? { ...raw, quote: 'AAAA' } : raw);
    const sessions = manager();
    const ids = new Set<string>();
    for (let i = 0; i < 5; i += 1) ids.add((await sessions.acquireSession(CHUTE_ID)).instanceId);
    expect([...ids]).toEqual(['good']);
    expect(chutes.count('/evidence')).toBe(1);

    chutes.tamper = (raw) => raw;
    now += 60_000;
    for (let i = 0; i < 2; i += 1) ids.add((await sessions.acquireSession(CHUTE_ID)).instanceId);
    expect(ids).toEqual(new Set(['good', 'bad']));
  });

  it('does not repeat a failed check for every request', async () => {
    const sessions = manager({ approvedMeasurements: [] });
    for (let i = 0; i < 3; i += 1) await expect(sessions.acquireSession(CHUTE_ID)).rejects.toThrow(/no approved Chutes VM image/);
    expect(chutes.count('/evidence')).toBe(1);
  });

  it('asks the instances themselves when Chutes limits chute-wide evidence, until its Retry-After', async () => {
    chutes.chuteEvidenceStatus = 429;
    chutes.chuteEvidenceHeaders = { 'retry-after': '120' };
    const sessions = manager();
    expect((await sessions.acquireSession(CHUTE_ID)).instanceId).toBe('instance-1');
    expect(chutes.count(`/chutes/${CHUTE_ID}/evidence`)).toBe(1);
    expect(chutes.count('/instances/instance-1/evidence')).toBe(1);

    chutes.chuteEvidenceStatus = 200;
    for (const [passed, expected] of [[119_000, 1], [2_000, 2]] as const) {
      now += passed;
      chutes.instances = [fakeInstance(`new-${passed}`)];
      sessions.invalidateNonces(CHUTE_ID);
      await sessions.acquireSession(CHUTE_ID);
      expect(chutes.count(`/chutes/${CHUTE_ID}/evidence`)).toBe(expected);
    }
  });

  it('asks an instance missing from the chute-wide answer itself, with a nonce of its own', async () => {
    chutes.instances = [fakeInstance('old'), fakeInstance('new')];
    chutes.startedSince.add('new');
    const sessions = manager();
    const ids = [(await sessions.acquireSession(CHUTE_ID)).instanceId, (await sessions.acquireSession(CHUTE_ID)).instanceId];
    expect(ids).toEqual(['old', 'new']);
    const nonces = chutes.calls.filter(({ url }) => url.pathname.endsWith('/evidence')).map(({ url }) => url.searchParams.get('nonce'));
    expect(nonces.length).toBe(2);
    expect(new Set(nonces).size).toBe(2);
    expect(nonces.every((nonce) => /^[0-9a-f]{64}$/.test(nonce!))).toBe(true);
  });

  it('shares one refill between requests that arrive together', async () => {
    chutes.noncesPerListing = 10;
    const sessions = manager();
    const all = await Promise.all(Array.from({ length: 10 }, () => sessions.acquireSession(CHUTE_ID)));
    expect(new Set(all.map(({ nonce }) => nonce)).size).toBe(10);
    expect(chutes.count('/e2e/instances/')).toBe(1);
    expect(chutes.count('/evidence')).toBe(1);
  });

  it('asks for no chute whose id is not a UUID', async () => {
    for (const id of ['../../admin', `${CHUTE_ID}/x`, '', 'instance']) await expect(manager().acquireSession(id)).rejects.toBeInstanceOf(ChutesModelError);
    expect(chutes.calls).toEqual([]);
  });

  it('never takes one chute\'s verified instance for another\'s', async () => {
    // With a plain separator, chute "a" + instance "b:c" and chute "a:b" + instance "c" would share a key.
    const sessions = manager();
    const key = (chuteId: string, instanceId: string) => (sessions as unknown as { _key(id: string, i: object): string })._key(chuteId, { instanceId, e2ePubkey: 'k' });
    for (const separator of [':', '|', '/', ' ']) expect(key('a', `b${separator}c`)).not.toBe(key(`a${separator}b`, 'c'));
  });

  describe('nonce lifetime', () => {
    it('drops the nonces of a short listing before Chutes does, never later', async () => {
      chutes.nonceExpiresIn = 10;
      const sessions = manager();
      expect((await sessions.acquireSession(CHUTE_ID)).nonce).toBe('nonce-1');
      now += 4_999;
      expect((await sessions.acquireSession(CHUTE_ID)).nonce).toBe('nonce-2');
      sessions.invalidateNonces(CHUTE_ID);
      expect((await sessions.acquireSession(CHUTE_ID)).nonce).toBe('nonce-3');
      now += 5_000;
      expect((await sessions.acquireSession(CHUTE_ID)).nonce).toBe('nonce-5');
    });

    it.each([1, 5, 0, -1, '55', Number.MAX_VALUE * -1, true, {}])('uses no nonce that lasts %j seconds', async (ttl) => {
      chutes.nonceExpiresIn = ttl;
      await expect(manager().acquireSession(CHUTE_ID)).rejects.toThrow('used up or expired');
      expect(chutes.count('/e2e/instances/')).toBe(3);
    });

    it('takes the usual 55 seconds when Chutes does not say, and at most five minutes when it does', async () => {
      for (const [ttl, usable] of [[undefined, 50_000], [null, 50_000], [86_400, 295_000]] as const) {
        chutes = new FakeChutes();
        chutes.nonceExpiresIn = ttl;
        const sessions = manager({ fetchFn: chutes.fetch });
        await sessions.acquireSession(CHUTE_ID);
        now += usable - 1;
        expect((await sessions.acquireSession(CHUTE_ID)).nonce, String(ttl)).toBe('nonce-2');
        sessions.invalidateNonces(CHUTE_ID);
        await sessions.acquireSession(CHUTE_ID);
        now += usable;
        expect((await sessions.acquireSession(CHUTE_ID)).nonce, String(ttl)).toBe('nonce-5');
      }
    });
  });

  it('serves everyone waiting when each listing has a single nonce', async () => {
    chutes.noncesPerListing = 1;
    const sessions = manager();
    for (const waiting of [4, 12]) {
      const all = await Promise.all(Array.from({ length: waiting }, () => sessions.acquireSession(CHUTE_ID)));
      expect(new Set(all.map(({ nonce }) => nonce)).size).toBe(waiting);
    }
    expect(chutes.count('/evidence')).toBe(1);
  });

  describe('when Chutes answers evidence requests with an error', () => {
    beforeEach(() => {
      chutes.chuteEvidenceStatus = 429;
      chutes.instances = Array.from({ length: 12 }, (_, i) => fakeInstance(`instance-${i}`));
    });
    const caught = (sessions: ChutesSessionManager) => sessions.acquireSession(CHUTE_ID).then(() => undefined, (err: unknown) => err);
    const perInstance = () => chutes.calls.filter(({ url }) => url.pathname.startsWith('/instances/')).length;

    it('says when to come back once every instance is rate limited, and leaves them alone until then', async () => {
      chutes.instances = [fakeInstance('a'), fakeInstance('b')];
      chutes.instanceEvidence = (id) => new Response('{}', { status: 429, headers: { 'retry-after': id === 'a' ? '90' : '40' } });
      const sessions = manager();
      expect(await caught(sessions)).toMatchObject({ name: 'ChutesNoVerifiedInstanceError', retryAfterSeconds: 40 });
      now += 30_000;
      expect(await caught(sessions)).toMatchObject({ retryAfterSeconds: 10 });
      expect(perInstance()).toBe(2);
      // `b` may be asked again, and `a` not yet.
      now += 10_000;
      chutes.instanceEvidence = () => undefined;
      expect(await sessions.acquireSession(CHUTE_ID)).toMatchObject({ instanceId: 'b' });
      expect(perInstance()).toBe(3);
    });

    it('gives no time to come back when an instance failed for another reason', async () => {
      chutes.instances = [fakeInstance('a'), fakeInstance('b')];
      chutes.instanceEvidence = (id) => (id === 'a' ? new Response('{}', { status: 429, headers: { 'retry-after': '90' } }) : Response.json({ quote: 'AAAA' }));
      const err = await caught(manager());
      expect(err).toBeInstanceOf(ChutesNoVerifiedInstanceError);
      expect((err as ChutesNoVerifiedInstanceError).retryAfterSeconds).toBeUndefined();
    });

    it.each([401, 403])('stops at an instance\'s HTTP %i, which is about the key', async (status) => {
      chutes.instanceEvidence = () => new Response('{}', { status });
      const sessions = manager();
      const err = await caught(sessions);
      expect(err).toBeInstanceOf(ChutesApiError);
      expect(err).toMatchObject({ status });
      expect(perInstance()).toBeLessThanOrEqual(4);
      expect(chutes.count('/e2e/instances/')).toBe(1);
      // It says nothing about the instances, so a fixed key works at once.
      chutes.instanceEvidence = () => undefined;
      await sessions.acquireSession(CHUTE_ID);
    });

    it.each([401, 403])('asks no instance after a chute-wide HTTP %i', async (status) => {
      chutes.chuteEvidenceStatus = status;
      const sessions = manager();
      expect(await caught(sessions)).toMatchObject({ name: 'ChutesApiError', status });
      expect(perInstance()).toBe(0);
      chutes.chuteEvidenceStatus = 200;
      await sessions.acquireSession(CHUTE_ID);
      expect(perInstance()).toBe(0);
    });

    it('asks at most four instances at a time', async () => {
      let open = 0;
      let most = 0;
      chutes.instanceEvidence = async () => {
        most = Math.max(most, open += 1);
        await new Promise((resolve) => setTimeout(resolve, 2));
        open -= 1;
        return new Response('{}', { status: 404 });
      };
      expect(await caught(manager())).toBeInstanceOf(ChutesNoVerifiedInstanceError);
      expect([most, perInstance()]).toEqual([4, 12]);
    });

    it.each<[string, number, () => Response | undefined, Partial<ChutesSessionConfig>]>([
      ['five seconds after Chutes did not answer', 5_000, () => new Response('{}', { status: 503 }), {}],
      ['five seconds after NVIDIA did not answer', 5_000, () => undefined, { verifyGpu: async () => ({ ok: false, transient: true, detail: 'unreachable' }) }],
      ['half a minute after its evidence failed', 30_000, () => Response.json({ quote: 'AAAA' }), {}],
    ])('checks an instance again %s', async (_name, pause, answer, config) => {
      chutes.instances = [fakeInstance()];
      chutes.instanceEvidence = answer;
      const sessions = manager(config);
      await caught(sessions);
      now += pause - 1;
      await caught(sessions);
      expect(perInstance()).toBe(1);
      now += 1;
      await caught(sessions);
      expect(perInstance()).toBe(2);
    });
  });

  it('logs a category and nothing Chutes sent in content-free mode', async () => {
    const secret = 'text Chutes chose';
    const lines: string[] = [];
    vi.mocked(console.warn).mockImplementation((line: string) => void lines.push(line));
    vi.stubEnv('ANTSEED_CONTENT_FREE_LOGS', '1');
    try {
      chutes.chuteEvidenceStatus = 500;
      chutes.instances = ['rejected', 'limited', 'broken', 'offline'].map((name) => fakeInstance(`${name}-id`));
      chutes.instanceEvidence = (id) => {
        if (id === 'limited-id') return new Response(secret, { status: 429 });
        if (id === 'broken-id') return new Response(secret, { status: 502 });
        if (id === 'offline-id') throw new TypeError(secret);
        return Response.json({ tee_type: 'tdx', quote: 'AAAA', instance_id: secret });
      };
      await expect(manager().acquireSession(CHUTE_ID)).rejects.toBeInstanceOf(ChutesNoVerifiedInstanceError);
      expect(lines.sort()).toEqual([
        '[chutes-e2ee] an instance is not used: http_429', '[chutes-e2ee] an instance is not used: http_502',
        '[chutes-e2ee] an instance is not used: network_error', '[chutes-e2ee] an instance is not used: verification_failed',
        '[chutes-e2ee] asking instances for their evidence one by one: http_500',
      ]);
      expect(lines.join()).not.toMatch(/-id|text Chutes chose/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses a chute that lists no usable instance', async () => {
    chutes.instances = [];
    await expect(manager().acquireSession(CHUTE_ID)).rejects.toThrow('lists no instance');
    chutes.instances = [{ ...fakeInstance(), listedPubkey: 'AAAA' }];
    await expect(manager().acquireSession(CHUTE_ID)).rejects.toThrow('lists no instance');
    expect(chutes.count('/evidence')).toBe(0);
  });
});
