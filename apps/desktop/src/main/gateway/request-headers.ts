import { ANTSEED_REQUIRE_TEE_HEADER, ANTSEED_TEE_LEVEL_HEADER } from '@antseed/node';
import type { GatewayPrivacyMode } from '../../shared/gateway-types.js';

/** What makes every request sent with an endpoint ask for TEE sellers of at least this level. */
export type TeeRequestLevel = { requireTee?: boolean; teeLevel?: 'sealed' | 'private' };

/** The level a mode's requests ask for; nothing for Anonymous, or a remote gateway whose console owns the policy. */
export function teeRequestLevel(mode: GatewayPrivacyMode | null): TeeRequestLevel {
  return mode === 'sealed' || mode === 'private' ? { requireTee: true, teeLevel: mode } : {};
}

/** The headers `gatewayRequestHeaders` may set to ask for a level, for callers that must not let another value through. */
export const TEE_REQUEST_HEADERS = [ANTSEED_REQUIRE_TEE_HEADER, ANTSEED_TEE_LEVEL_HEADER] as const;

/**
 * Headers every request to the gateway carries: the key as a bearer token,
 * and for a Sealed or Private run the TEE level. Sent with each request of the
 * run, it holds even if the key's policy is relaxed while the run goes on.
 */
export function gatewayRequestHeaders(endpoint: { apiKey: string } & TeeRequestLevel): Record<string, string> {
  return {
    authorization: `Bearer ${endpoint.apiKey}`,
    ...(endpoint.requireTee || endpoint.teeLevel
      ? { [ANTSEED_REQUIRE_TEE_HEADER]: '1', [ANTSEED_TEE_LEVEL_HEADER]: endpoint.teeLevel ?? 'sealed' }
      : {}),
  };
}
