import { APPLE_MAC_PROOF } from '@antseed/node/worker-e2e';
import type { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import { ProofRequests } from './proof-requests.js';

describe('challenges beyond the ones a worker takes at once', () => {
  const challenge = (nonce: string) => ({ type: APPLE_MAC_PROOF, challenge: { nonce } });

  function worker(): { proofs: ProofRequests; sent: string[] } {
    const sent: string[] = [];
    const ws = { readyState: 1, OPEN: 1, send: (frame: string) => sent.push((JSON.parse(frame) as { nonce: string }).nonce) };
    return { proofs: new ProofRequests(ws as unknown as WebSocket), sent };
  }

  it('wait their turn, each sent once a place frees', async () => {
    const { proofs, sent } = worker();
    const first = proofs.askInTurn(challenge('a'), 1_000, 1, 1);
    const second = proofs.askInTurn(challenge('b'), 1_000, 1, 1);
    await expect(proofs.askInTurn(challenge('c'), 1_000, 1, 1)).rejects.toThrow(/too many challenges/);
    expect(sent).toEqual(['a']);
    proofs.settle('a', 'evidence a');
    await expect(first).resolves.toBe('evidence a');
    expect(sent).toEqual(['a', 'b']);
    proofs.settle('b', 'evidence b');
    await expect(second).resolves.toBe('evidence b');
  });

  it('give up with their deadline, or with the connection', async () => {
    const { proofs, sent } = worker();
    const first = proofs.askInTurn(challenge('a'), 1_000, 1, 2);
    await expect(proofs.askInTurn(challenge('b'), 20, 1, 2)).rejects.toThrow(/too many challenges/);
    const third = proofs.askInTurn(challenge('c'), 1_000, 1, 2);
    const ended = Promise.all([expect(first).rejects.toThrow(/no evidence/), expect(third).rejects.toThrow(/no evidence/)]);
    proofs.close();
    await ended;
    expect(sent).toEqual(['a']);
  });

  it('are never sent once their buyer left', async () => {
    const { proofs, sent } = worker();
    const first = proofs.askInTurn(challenge('a'), 1_000, 1, 2);
    const leaving = new AbortController();
    const second = proofs.askInTurn(challenge('b'), 1_000, 1, 2, undefined, leaving.signal);
    const third = proofs.askInTurn(challenge('c'), 1_000, 1, 2);
    leaving.abort();
    await expect(second).rejects.toThrow(/buyer left/);
    proofs.settle('a', 'evidence a');
    await expect(first).resolves.toBe('evidence a');
    expect(sent).toEqual(['a', 'c']);
    proofs.settle('c', 'evidence c');
    await expect(third).resolves.toBe('evidence c');
  });
});
