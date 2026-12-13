import { describe, expect, it } from 'vitest';
import { classifyUpstreamError, classifyUpstreamErrorDetails } from '../src/index.js';

const REQUEST_IDS = [
  'invalid_request_error',
  'invalid_request',
  'context_length_exceeded',
  'model_context_window_exceeded',
  'max_tokens_exceeded',
  'request_too_large',
  'content_policy_violation',
  'invalid_prompt',
  'string_above_max_length',
  'bad_request',
  'unsupported_parameter',
  'invalid_value',
  'missing_required_parameter',
  'invalid_image',
  'invalid_image_format',
  'invalid_image_url',
  'image_too_large',
  'image_parse_error',
  'validation_error',
];

const SELLER_IDS = [
  'overloaded',
  'overloaded_error',
  'server_is_overloaded',
  'server_error',
  'api_error',
  'internal_error',
  'rate_limit_exceeded',
  'rate_limit_error',
  'slow_down',
  'timeout',
  'timeout_error',
  'service_unavailable',
  'unavailable',
  'insufficient_quota',
  'billing_error',
  'credit_balance_exhausted',
  'capacity_exceeded',
  'engine_overloaded',
  'model_overloaded',
  'bad_gateway',
  'gateway_timeout',
  'invalid_api_key',
  'authentication_error',
  'permission_error',
  'model_not_found',
];

describe('classifyUpstreamError', () => {
  it.each(REQUEST_IDS)('canonical request id %s is request-caused as a code or a type', (id) => {
    expect(classifyUpstreamError({ code: id, type: null })).toBe('request');
    expect(classifyUpstreamError({ code: null, type: id })).toBe('request');
  });

  it.each(SELLER_IDS)('canonical seller id %s is seller-caused as a code or a type', (id) => {
    expect(classifyUpstreamError({ code: id, type: null })).toBe('seller');
    expect(classifyUpstreamError({ code: null, type: id })).toBe('seller');
  });

  it('defaults unfamiliar and missing identifiers to unknown', () => {
    expect(classifyUpstreamError({ code: null, type: null })).toBe('unknown');
    expect(classifyUpstreamError({ code: '', type: '  ' })).toBe('unknown');
    for (const code of ['vendor_custom_rule', 'custom_policy_code', 'custom_audio_code', 'custom_program_code', 'error']) {
      expect(classifyUpstreamError({ code, type: null }), code).toBe('unknown');
    }
    expect(classifyUpstreamError({ code: 'vendor_custom_rule', type: 'vendor_custom_type' })).toBe('unknown');
  });

  it('keeps a canonical type or code when the other identifier is unfamiliar', () => {
    expect(classifyUpstreamError({ code: 'vendor_custom_rule', type: 'invalid_request_error' })).toBe('request');
    expect(classifyUpstreamError({ code: 'context_length_exceeded', type: 'vendor_custom_type' })).toBe('request');
    expect(classifyUpstreamError({ code: 'vendor_capacity', type: 'overloaded_error' })).toBe('seller');
    expect(classifyUpstreamError({ code: 'server_is_overloaded', type: 'vendor_custom_type' })).toBe('seller');
  });

  it('agrees when both identifiers point the same way', () => {
    expect(classifyUpstreamError({ code: 'context_length_exceeded', type: 'invalid_request_error' })).toBe('request');
    expect(classifyUpstreamError({ code: 'rate_limit_exceeded', type: 'rate_limit_error' })).toBe('seller');
  });

  it('treats contradictory strong signals as unknown', () => {
    expect(classifyUpstreamError({ code: 'context_length_exceeded', type: 'api_error' })).toBe('unknown');
    expect(classifyUpstreamError({ code: 'server_is_overloaded', type: 'invalid_request_error' })).toBe('unknown');
  });

  it('recognizes a missing model inside a generic invalid request wrapper', () => {
    expect(classifyUpstreamError({ code: 'model_not_found', type: 'invalid_request_error' })).toBe('seller');
    expect(classifyUpstreamError({ code: 'model_not_found', type: 'context_length_exceeded' })).toBe('unknown');
  });

  it.each(['invalid_api_key', 'authentication_error', 'permission_error'])(
    "the seller's own credential, account or model id %s under invalid_request_error is never request-caused",
    (code) => {
      // The seller's upstream access failed: unknown, so it is never passed on as the buyer's own mistake.
      expect(classifyUpstreamError({ code, type: 'invalid_request_error' })).toBe('unknown');
      expect(classifyUpstreamError({ code, type: null })).toBe('seller');
    },
  );

  it('classifies an HTTP status used as the error code', () => {
    expect(classifyUpstreamError({ code: '429', type: null })).toBe('seller');
    expect(classifyUpstreamError({ code: '408', type: null })).toBe('seller');
    for (const status of ['500', '502', '503', '504', '529', '599']) {
      expect(classifyUpstreamError({ code: status, type: null }), status).toBe('seller');
    }
    for (const status of ['400', '413', '422']) {
      expect(classifyUpstreamError({ code: status, type: null }), status).toBe('request');
    }
    for (const status of ['401', '403', '404', '409', '418', '200', '600', '999']) {
      expect(classifyUpstreamError({ code: status, type: null }), status).toBe('unknown');
    }
    // Exact three-digit integers only.
    for (const code of ['5000', '50', '503.0', '-503', '0x1f7', '503 Service Unavailable']) {
      expect(classifyUpstreamError({ code, type: null }), code).toBe('unknown');
    }
    // A status contradicting a listed type stays unknown.
    expect(classifyUpstreamError({ code: '400', type: 'server_error' })).toBe('unknown');
    expect(classifyUpstreamError({ code: '503', type: 'overloaded_error' })).toBe('seller');
  });

  it('normalizes case and surrounding whitespace', () => {
    expect(classifyUpstreamError({ code: '  Context_Length_Exceeded ', type: null })).toBe('request');
    expect(classifyUpstreamError({ code: null, type: 'OVERLOADED_ERROR' })).toBe('seller');
  });

  it('matches exact identifiers only and never reads free-form text', () => {
    // Substrings and look-alikes of canonical ids are not canonical.
    expect(classifyUpstreamError({ code: 'context_length_exceeded_soon', type: null })).toBe('unknown');
    expect(classifyUpstreamError({ code: 'not_overloaded', type: null })).toBe('unknown');
    expect(classifyUpstreamError({ code: 'the server is overloaded, try again', type: null })).toBe('unknown');
    // A message is not part of the identity, even when one is passed along.
    const withMessage = { code: null, type: null, message: 'Invalid request: prompt is too long' };
    expect(classifyUpstreamError(withMessage)).toBe('unknown');
  });
});

describe('classifyUpstreamErrorDetails', () => {
  it('recognizes canonical rate limits as a code or a type', () => {
    for (const id of ['rate_limit_exceeded', 'rate_limit_error', 'slow_down', ' Rate_Limit_Error ']) {
      expect(classifyUpstreamErrorDetails({ code: id, type: null }).rateLimited, id).toBe(true);
      expect(classifyUpstreamErrorDetails({ code: null, type: id }).rateLimited, id).toBe(true);
    }
    expect(classifyUpstreamErrorDetails({ code: 'vendor_quota_rule', type: 'rate_limit_error' }).rateLimited).toBe(true);
  });

  it('treats an HTTP 429 code as a rate limit, and no other status', () => {
    expect(classifyUpstreamErrorDetails({ code: '429', type: null }).rateLimited).toBe(true);
    expect(classifyUpstreamErrorDetails({ code: '429', type: 'rate_limit_error' }).rateLimited).toBe(true);
    for (const status of ['503', '500', '408', '400']) {
      expect(classifyUpstreamErrorDetails({ code: status, type: null }).rateLimited, status).toBe(false);
    }
    expect(classifyUpstreamErrorDetails({ code: '429', type: 'invalid_request_error' }).rateLimited).toBe(false);
  });

  it('does not treat other seller errors, request errors, unknown or contradictory errors as rate limits', () => {
    expect(classifyUpstreamErrorDetails({ code: 'server_is_overloaded', type: null }).rateLimited).toBe(false);
    expect(classifyUpstreamErrorDetails({ code: 'insufficient_quota', type: null }).rateLimited).toBe(false);
    expect(classifyUpstreamErrorDetails({ code: 'context_length_exceeded', type: null }).rateLimited).toBe(false);
    expect(classifyUpstreamErrorDetails({ code: 'vendor_custom_rule', type: null }).rateLimited).toBe(false);
    expect(classifyUpstreamErrorDetails({ code: 'rate_limit_exceeded', type: 'invalid_request_error' }).rateLimited).toBe(false);
  });

  it('returns the cause and the rate limit in one pass, agreeing with classifyUpstreamError', () => {
    const identities = [
      { code: 'rate_limit_exceeded', type: null },
      { code: null, type: 'rate_limit_error' },
      { code: '429', type: null },
      { code: '429', type: 'invalid_request_error' },
      { code: 'server_is_overloaded', type: null },
      { code: 'context_length_exceeded', type: 'invalid_request_error' },
      { code: 'vendor_custom_rule', type: null },
      { code: null, type: null },
    ];
    for (const identity of identities) {
      expect(classifyUpstreamErrorDetails(identity).cause, JSON.stringify(identity)).toBe(classifyUpstreamError(identity));
    }
    expect(classifyUpstreamErrorDetails({ code: 'rate_limit_exceeded', type: null })).toEqual({ cause: 'seller', rateLimited: true });
    expect(classifyUpstreamErrorDetails({ code: '429', type: 'invalid_request_error' })).toEqual({ cause: 'unknown', rateLimited: false });
  });
});
