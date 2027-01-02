import { vi } from 'vitest';

/** The buyer's connection as a seller sees it, which records what is sent on it. Cast it to `PeerConnection` where one is needed. */
export const sellerConnection = () => ({ on: vi.fn(), send: vi.fn(), hasRemoteCapability: vi.fn(() => false) });
