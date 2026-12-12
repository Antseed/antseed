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

describe('request errors shared with the stream classifier', () => {
  const respond = (statusCode: number, body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) => ({
    requestId: 'r1',
    statusCode,
    headers,
    body: new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body)),
  });
  /** True when the seller's own error reaches the client unwrapped, as one the user can act on. */
  const passesThrough = (response: ReturnType<typeof respond>): boolean => {
    const adapted = adaptPeerFaultErrorResponse(response, 'openai-chat-completions');
    expect(adapted.headers['x-antseed-fault-attribution']).toBe('peer');
    return new TextDecoder().decode(adapted.body) === new TextDecoder().decode(response.body);
  };

  it.each([
    'context_length_exceeded',
    'model_context_window_exceeded',
    'invalid_prompt',
    'string_above_max_length',
    'invalid_value',
    'missing_required_parameter',
    'invalid_image_format',
    'image_parse_error',
  ])('passes a canonical request code %s through, like the stream classifier', (code) => {
    expect(passesThrough(respond(400, { error: { code, message: 'bad input' } }))).toBe(true);
  });

  it('reads the code and the type separately: a canonical type decides when the code is private', () => {
    expect(passesThrough(respond(400, { error: { code: 'vendor_custom_rule', type: 'invalid_request_error', message: 'Rejected' } }))).toBe(true);
    expect(passesThrough(respond(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Rejected' } }))).toBe(true);
    expect(passesThrough(respond(400, { error: 'invalid_request' }))).toBe(true);
  });

  it('wraps unknown, seller-caused and contradictory errors as peer failures', () => {
    expect(passesThrough(respond(400, { error: { code: 'vendor_custom_rule', message: 'Rejected' } }))).toBe(false);
    expect(passesThrough(respond(503, { error: { type: 'overloaded_error', message: 'Overloaded' } }))).toBe(false);
    expect(passesThrough(respond(400, { error: { code: 'context_length_exceeded', type: 'server_error', message: 'Mixed' } }))).toBe(false);
    // A free-form message is never read.
    expect(passesThrough(respond(500, { error: { message: 'invalid_request_error: prompt too long' } }))).toBe(false);
  });

  it.each([
    [401, 'invalid_api_key'],
    [401, 'authentication_error'],
    [403, 'permission_error'],
    [404, 'model_not_found'],
  ] as const)("wraps the seller's own %s %s under invalid_request_error as a peer failure, never as the buyer's mistake", (status, code) => {
    const response = respond(status, { error: { type: 'invalid_request_error', code, message: 'Upstream key rejected' } });
    expect(passesThrough(response)).toBe(false);
    const adapted = JSON.parse(new TextDecoder().decode(adaptPeerFaultErrorResponse(response, 'openai-chat-completions').body));
    expect(adapted.error.antseed_fault).toBe('peer');
    expect(adapted.error.peer_status).toBe(status);
    expect(adapted.error.code).toBe(code);
    // As a type, the same identifiers are the seller's too.
    expect(passesThrough(respond(status, { error: { type: code, message: 'Upstream key rejected' } }))).toBe(false);
  });

  it('reads an integer HTTP status in the error code', () => {
    expect(passesThrough(respond(400, { error: { code: 400, message: 'Bad input' } }))).toBe(true);
    expect(passesThrough(respond(500, { error: { code: 422, message: 'Unprocessable' } }))).toBe(true);
    for (const [status, code] of [[429, 429], [503, 503], [502, 500], [400, 404], [400, 418]] as const) {
      expect(passesThrough(respond(status, { error: { code, message: 'Upstream said no' } })), `${status}/${code}`).toBe(false);
    }
    // Not an integer: no code at all.
    expect(passesThrough(respond(500, { error: { code: 400.5, message: 'Odd' } }))).toBe(false);
  });

  it('keeps HTTP-only rules: 413 and 422, the upload timeout, video holds only on 409', () => {
    expect(passesThrough(respond(413, { error: { code: 'vendor_custom_rule', message: 'Too large' } }))).toBe(true);
    expect(passesThrough(respond(422, { error: { message: 'Unprocessable' } }))).toBe(true);
    expect(passesThrough(respond(504, { error: { code: 'upstream_upload_timeout', message: 'Upload too slow' } }))).toBe(true);
    // The upload timeout is HTTP-only: the stream classifier treats a timeout as the seller's.
    expect(passesThrough(respond(504, { error: { code: 'timeout', message: 'Timed out' } }))).toBe(false);
    expect(passesThrough(respond(409, { error: { code: 'video_jobs_uncollected', message: 'Hold' } }))).toBe(true);
  });

  it('keeps payment and free-tier handling ahead of the request classification', () => {
    const payment = respond(402, { error: 'payment_required' });
    expect(adaptPeerFaultErrorResponse(payment, 'openai-chat-completions')).toBe(payment);
    const freeTier = adaptPeerFaultErrorResponse(respond(429, { error: { code: 'free_tier_exhausted', type: 'invalid_request_error' }, limit: 10, windowMs: 86_400_000 }), 'openai-chat-completions');
    const body = JSON.parse(new TextDecoder().decode(freeTier.body));
    expect(body.error.code).toBe('free_tier_exhausted');
    expect(body.error.type).toBe('rate_limit_error');
    expect(body.free_tier.limit).toBe(10);
  });
});
