import { describe, expect, it } from 'vitest';
import {
  CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1,
  SWEEP_EIP1271_CAPABILITY,
  peerRelaysEip1271Sweeps,
  peerRelaysSweeps,
} from './messages.js';

describe('sweep relay capability helpers', () => {
  it('defines a valid EIP-1271 sweep capability string', () => {
    expect(SWEEP_EIP1271_CAPABILITY).toBe('payments.relays-sweeps-eip1271.v1');
    expect(SWEEP_EIP1271_CAPABILITY.length).toBeLessThanOrEqual(64);
    expect(SWEEP_EIP1271_CAPABILITY).toMatch(/^[a-z0-9][a-z0-9.-]*$/);
  });

  it('detects EIP-1271 sweep relay support from top-level and metadata capabilities', () => {
    expect(peerRelaysEip1271Sweeps({ capabilities: [SWEEP_EIP1271_CAPABILITY] })).toBe(true);
    expect(peerRelaysEip1271Sweeps({ metadata: { capabilities: [SWEEP_EIP1271_CAPABILITY] } })).toBe(true);
  });

  it('returns false for legacy sweep relayers and peers without capabilities', () => {
    expect(peerRelaysEip1271Sweeps({ capabilities: [CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1] })).toBe(false);
    expect(peerRelaysEip1271Sweeps({ metadata: { capabilities: [CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1] } })).toBe(false);
    expect(peerRelaysEip1271Sweeps({})).toBe(false);
    expect(peerRelaysSweeps({ capabilities: [CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1] })).toBe(true);
  });
});
