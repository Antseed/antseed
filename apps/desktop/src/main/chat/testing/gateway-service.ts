import type { GatewayEndpoint } from '../../gateway/service.js';

/**
 * What the chat engine needs of `gateway/service.js`, which `without-electron.ts`
 * replaces with this: the real one starts the app's gateway and reads its wallet
 * and settings. Test support only.
 */
export const gateway: { origin: string; privacy: 'anonymous' | 'private' } = { origin: '', privacy: 'anonymous' };

export const getGatewayEndpoint = async (): Promise<GatewayEndpoint> => ({ mode: 'local', origin: gateway.origin, apiKey: 'k' });
export const currentPrivacyMode = (): 'anonymous' | 'private' => gateway.privacy;
export const whenPrivacySettled = async (): Promise<void> => {};
