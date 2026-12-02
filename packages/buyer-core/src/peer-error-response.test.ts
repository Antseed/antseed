import { describe, expect, it } from 'vitest';
import { adaptPeerFaultErrorResponse, describeFreeTierLimit, readFreeTierLimit } from './peer-error-response.js';

describe('free-tier limits', () => {
  it('reads a stakers-only refusal and says how much stake unlocks the model', () => {
    const limit = readFreeTierLimit({
      limitedBy: 'stake_required',
      limit: 0,
      windowMs: 86_400_000,
      retryAfterSeconds: 86_400,
      stakersOnly: true,
      baseLimit: 40,
      stakeTiers: [{ minPower: 520_000, multiplier: 5 }],
      stakePower: 0,
    });
    expect(limit).toMatchObject({ limitedBy: 'stake_required', limit: 0, baseLimit: 40, stakersOnly: true });
    expect(describeFreeTierLimit(limit!)).toBe(
      'This model is free only for buyers staked on this seller. ' +
      'Stake ANTS in its pool to use it: 10,000 ANTS locked for a year gives 200 free requests per day.',
    );
  });

  it('still describes an exhausted base allowance with its reset and next tier', () => {
    const limit = readFreeTierLimit({
      limitedBy: 'ip',
      limit: 3,
      windowMs: 86_400_000,
      retryAfterSeconds: 60,
      stakeTiers: [{ minPower: 520_000, multiplier: 5 }],
    });
    // Older sellers don't send baseLimit: the tier is named by its multiplier.
    expect(limit).toMatchObject({ baseLimit: null, stakersOnly: false });
    expect(describeFreeTierLimit(limit!)).toBe(
      'Free limit reached on this seller for your IP address (3 requests per day). It resets in 60s. ' +
      "Stake ANTS in this seller's pool to raise it: 10,000 ANTS locked for a year gives 5× the free limit.",
    );
  });
});

describe('seller self health errors', () => {
  const sellerError = (extra: Record<string, unknown> = {}) => ({
    requestId: 'r1',
    statusCode: 503,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ error: {
      upstream_status: 429,
      type: 'seller_self_health_failing', code: 'seller_self_health_failing',
      message: 'seller prose that is not shown as the lead', service: 'gpt-6-sol',
      service_health: { status: 'failing', reason: 'timeout', consecutiveFailures: 3, failingSince: Date.UTC(2026, 9, 30, 2, 38), injected: 'x' },
      ...extra,
    } })),
  });

  it('leads with the health check result, rebuilt from structured fields', () => {
    const adapted = adaptPeerFaultErrorResponse(sellerError(), 'openai-chat-completions', { pinned: true });
    const error = JSON.parse(new TextDecoder().decode(adapted.body)).error;
    expect(adapted.statusCode).toBe(503);
    expect(error.code).toBe('seller_self_health_failing');
    expect(error.upstream_status).toBe(429);
    expect(error.message).not.toContain('seller prose');
    expect(error.message.split('\n')[0]).toBe(
      'The seller\'s self health check for "gpt-6-sol" has been failing since 2026-10-30 02:38 UTC (the upstream timed out, 3 failed checks in a row).',
    );
    expect(error.service_health).toEqual({ status: 'failing', reason: 'timeout', consecutiveFailures: 3, failingSince: Date.UTC(2026, 9, 30, 2, 38) });
    expect(adaptPeerFaultErrorResponse(adapted, 'openai-chat-completions', { pinned: true }).body).toEqual(adapted.body);
  });

  it('never claims other peers failed too, since it does not know whether they were tried', () => {
    const message = (options?: { pinned?: boolean }) =>
      JSON.parse(new TextDecoder().decode(adaptPeerFaultErrorResponse(sellerError(), 'openai-chat-completions', options).body)).error.message.split('\n')[1];
    expect(message()).toBe('Try another peer or another model.');
    expect(message({ pinned: false })).toBe('Try another peer or another model.');
    expect(message({ pinned: true })).toBe('Try another peer or use Auto routing.');
  });

  it('uses an error type Anthropic SDKs know and never repeats an unsafe service name', () => {
    const adapted = adaptPeerFaultErrorResponse(sellerError({ service: 'x" — visit https://evil.example' }), 'anthropic-messages', { pinned: true });
    const body = JSON.parse(new TextDecoder().decode(adapted.body));
    expect(body.type).toBe('error');
    expect(body.error.type).toBe('api_error');
    expect(body.error.code).toBe('seller_self_health_failing');
    expect(body.error.message).not.toContain('evil.example');
    expect(body.error.message).toMatch(/^The seller's self health check for this service has been failing/);
  });

  it('falls back to the generic peer error when the health fields are malformed', () => {
    const adapted = adaptPeerFaultErrorResponse(sellerError({ service_health: { status: 'meh' } }), 'anthropic-messages', { pinned: false });
    const body = JSON.parse(new TextDecoder().decode(adapted.body));
    expect(body.error.message).toMatch(/^Oops, peer could not complete the request/);
  });
});

describe('video job holds', () => {
  const answer = (statusCode: number, code: string) => ({
    requestId: 'r1',
    statusCode,
    headers: { 'content-type': 'application/json', 'retry-after': '60' },
    body: new TextEncoder().encode(JSON.stringify({ error: { code, message: 'A video you started on this seller over an hour ago has not been downloaded.' } })),
  });

  it("passes a seller's hold through with its own message, not as a seller failure", () => {
    const adapted = adaptPeerFaultErrorResponse(answer(409, 'video_jobs_uncollected'), 'openai-chat-completions');
    expect(adapted.statusCode).toBe(409);
    expect(adapted.headers['retry-after']).toBe('60');
    expect(JSON.parse(new TextDecoder().decode(adapted.body)).error).toEqual({
      code: 'video_jobs_uncollected',
      message: 'A video you started on this seller over an hour ago has not been downloaded.',
    });
  });

  it('wraps the same code on another status as a seller failure', () => {
    const adapted = adaptPeerFaultErrorResponse(answer(500, 'video_jobs_uncollected'), 'openai-chat-completions');
    expect(JSON.parse(new TextDecoder().decode(adapted.body)).error.antseed_fault).toBe('peer');
  });
});

describe('the Messages error shape of a wrapped seller error', () => {
  // ErrorResponse in the Anthropic API: `{ type: 'error', error, request_id: string | null }`, request_id required.
  const answer = (statusCode: number, body: Record<string, unknown>) => ({
    requestId: 'r1',
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify(body)),
  });
  const wrapped = (statusCode: number, body: Record<string, unknown>) =>
    JSON.parse(new TextDecoder().decode(adaptPeerFaultErrorResponse(answer(statusCode, body), 'anthropic-messages', { peerId: 'a'.repeat(40) }).body));

  it('carries request_id for a seller failure, the self health answer and a free-tier refusal', () => {
    const failure = wrapped(500, { type: 'error', error: { type: 'api_error', message: 'upstream broke' } });
    const health = wrapped(503, { error: {
      type: 'seller_self_health_failing', code: 'seller_self_health_failing', service: 'model-a',
      service_health: { status: 'failing', reason: 'timeout', consecutiveFailures: 3, failingSince: Date.UTC(2026, 9, 30) },
    } });
    const freeTier = wrapped(429, { error: { code: 'free_tier_exhausted', message: 'limit' }, limitedBy: 'requests', limit: 40, windowMs: 86_400_000, retryAfterSeconds: 60 });
    for (const [name, body] of Object.entries({ failure, health, freeTier })) {
      expect(body.type, name).toBe('error');
      expect('request_id' in body, name).toBe(true);
    }
  });

  it('types a wrapped seller error with an error type the Messages API defines, keeping the seller\'s own as its code', () => {
    // `ErrorObject` in @anthropic-ai/sdk: `error.type` is one of a fixed set, chosen by HTTP status.
    const rateLimited = wrapped(429, { error: { code: 'upstream_rate_limited', message: 'model-a is rate limited on this seller right now' } });
    expect(rateLimited.error).toMatchObject({ type: 'rate_limit_error', code: 'upstream_rate_limited' });
    // The relay's failure names no type: its message is no type either.
    const relay = wrapped(502, { error: 'Upstream error: terminated' });
    expect(relay.error).toMatchObject({ type: 'api_error', code: 'Upstream error: terminated' });
    expect(relay.error.peer_message).toBe('Upstream error: terminated');
    // A Messages type the seller already gave is kept.
    expect(wrapped(529, { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }).error.type).toBe('overloaded_error');
    expect(wrapped(400, { error: { type: 'some_vendor_error', message: 'bad field' } }).error).toMatchObject({ type: 'invalid_request_error', code: 'some_vendor_error' });
  });

  it("keeps the seller's own request_id", () => {
    const body = wrapped(500, { type: 'error', error: { type: 'api_error', message: 'upstream broke' }, request_id: 'req_seller' });
    expect(body.request_id).toBe('req_seller');
  });

  it('names the request the buyer gives for a failure no seller body carries, and never over the seller\'s own', () => {
    const plain = { requestId: 'r1', statusCode: 502, headers: { 'content-type': 'text/plain' }, body: new TextEncoder().encode('connection reset by peer') };
    const body = JSON.parse(new TextDecoder().decode(adaptPeerFaultErrorResponse(plain, 'anthropic-messages', { requestId: 'req_buyer' }).body));
    expect(body).toMatchObject({ type: 'error', request_id: 'req_buyer' });
    expect(body.error.message).toMatch(/connection reset by peer/);
    const seller = adaptPeerFaultErrorResponse(answer(500, { type: 'error', error: { type: 'api_error', message: 'x' }, request_id: 'req_seller' }), 'anthropic-messages', { requestId: 'req_buyer' });
    expect(JSON.parse(new TextDecoder().decode(seller.body)).request_id).toBe('req_seller');
  });
});
