import {Wallet} from 'ethers';
import {signUtf8} from '@antseed/protocol/signing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {claimMessage} from './claim';
import worker, {type Env} from './index';

// Throwaway keys, used nowhere else.
const wallet = new Wallet(`0x${'11'.repeat(32)}`);
const other = new Wallet(`0x${'22'.repeat(32)}`);
const address = wallet.address.toLowerCase();
const ctx = {waitUntil: () => {}, passThroughOnException: () => {}} as unknown as ExecutionContext;
const env: Env = {GITHUB_REPO: 'example/example', GA4_MEASUREMENT_ID: 'G-TEST', GA4_API_SECRET: 'test-secret'};

/** Stands in for GA4. */
const ga = vi.fn<(url: string, init: {body: string}) => Promise<Response>>();
const log = vi.spyOn(console, 'log');
beforeEach(() => {
  ga.mockReset().mockImplementation(async () => new Response(null, {status: 204}));
  log.mockReset().mockImplementation(() => {});
  vi.stubGlobal('fetch', ga);
});
afterEach(() => vi.unstubAllGlobals());

function claim(code = 'kr-01', signer = wallet, overrides: Record<string, unknown> = {}) {
  const from = signer.address.toLowerCase();
  return {code, wallet: from, signature: signUtf8(signer, claimMessage(code, from)), cliVersion: '0.1.0', ...overrides};
}
async function post(body: unknown, on: Env = env): Promise<{status: number; body: unknown}> {
  const request = new Request('https://download.example/claim', {
    method: 'POST',
    headers: {'user-agent': 'test-agent', 'cf-connecting-ip': '192.0.2.1'},
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const response = await worker.fetch(request as Parameters<typeof worker.fetch>[0], on, ctx);
  return {status: response.status, body: await response.json()};
}

describe('POST /claim', () => {
  it('checks the message the CLI signs', () => {
    expect(claimMessage('kr-01', address)).toBe(`antseed-campaign-claim-v1|kr-01|${address}`);
  });

  it('sends a signed claim to GA4: the code, the wallet and the CLI version, nothing else', async () => {
    expect(await post(claim())).toEqual({status: 200, body: {status: 'recorded'}});
    expect(ga).toHaveBeenCalledTimes(1);
    const [url, init] = ga.mock.calls[0]!;
    expect(url).toBe('https://www.google-analytics.com/mp/collect?measurement_id=G-TEST&api_secret=test-secret');
    expect(JSON.parse(init.body)).toEqual({
      client_id: address,
      events: [{name: 'campaign_claim', params: {campaign_code: 'kr-01', wallet: address, cli_version: '0.1.0'}}],
    });
    expect(Object.keys(init).sort()).toEqual(['body', 'method', 'signal']);
  });

  it('logs the code, never the wallet', async () => {
    await post(claim());
    expect(log.mock.calls).toEqual([[JSON.stringify({event: 'campaign_claim', campaign_code: 'kr-01', sent: 1})]]);
  });

  it('refuses a claim the wallet did not sign', async () => {
    const forWallet = signUtf8(other, claimMessage('kr-01', address));
    expect((await post(claim('kr-01', wallet, {signature: forWallet}))).status).toBe(401);
    // A real signature, moved to another code.
    expect((await post(claim('kr-02', wallet, {signature: claim('kr-01').signature}))).status).toBe(401);
    expect(ga).not.toHaveBeenCalled();
  });

  it('refuses malformed and oversized bodies', async () => {
    for (const body of ['', 'null', '[]', '{', claim('KR-01'), claim("x' y"), claim('kr-01', wallet, {wallet: wallet.address}), claim('kr-01', wallet, {signature: '00'})]) {
      expect((await post(body)).status).toBe(400);
    }
    expect((await post(claim('kr-01', wallet, {cliVersion: 'x'.repeat(2000)}))).status).toBe(413);
    expect(ga).not.toHaveBeenCalled();
  });

  it('stops reading a body without a declared length once it is too large', async () => {
    let pulled = 0;
    const body = new ReadableStream({
      pull(controller) {
        pulled += 1;
        if (pulled > 1000) controller.close();
        else controller.enqueue(new Uint8Array(512));
      },
    });
    const request = new Request('https://download.example/claim', {method: 'POST', body, duplex: 'half'} as RequestInit);
    const response = await worker.fetch(request as Parameters<typeof worker.fetch>[0], env, ctx);
    expect(response.status).toBe(413);
    expect(pulled).toBeLessThan(10);
  });

  it('answers 503, so the CLI keeps the code, when GA4 is not configured, fails or is down', async () => {
    expect((await post(claim(), {...env, GA4_API_SECRET: undefined})).status).toBe(503);
    expect(ga).not.toHaveBeenCalled();
    ga.mockImplementation(async () => new Response(null, {status: 500}));
    expect((await post(claim())).status).toBe(503);
    ga.mockImplementation(async () => { throw new Error('down'); });
    expect(await post(claim())).toEqual({status: 503, body: {error: 'unavailable'}});
  });

  it('takes only POST, and leaves the other routes as they were', async () => {
    const call = (path: string, method: string) =>
      worker.fetch(new Request(`https://download.example${path}`, {method, redirect: 'manual'}) as Parameters<typeof worker.fetch>[0], env, ctx);
    expect((await call('/claim', 'GET')).status).toBe(405);
    expect((await call('/vpr/mac-arm64', 'POST')).status).toBe(405);
    expect((await call('/', 'GET')).status).toBe(302);
  });
});
