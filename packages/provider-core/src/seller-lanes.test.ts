import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SellerLanes,
  promptBoundaries,
  sellerLanesFromEnv,
  type LaneAdmission,
  type LaneRequest,
} from './seller-lanes.js';

/** `tokens` tokens of text at 4 characters a token. */
const text = (tokens: number, seed = 'x') => seed.repeat(tokens * 4);
/** A chat prompt of a session: a 1000-token system prompt, a first user turn, then `extra` more exchanges. */
const turn = (session: string, extra: number, tokens = 3000) => {
  const messages: unknown[] = [{ role: 'system', content: text(1000, 's') }, { role: 'user', content: `${session} ${text(tokens, 'u')}` }];
  for (let i = 0; i < extra; i += 1) messages.push({ role: 'assistant', content: text(300, 'a') }, { role: 'user', content: `${session}:${i} ${text(800, 'v')}` });
  return { model: 'm', messages };
};
const warm = (buyer: string, matchedTokens = 4000): LaneRequest => ({ buyer, warm: true, matchedTokens });
const cold = (buyer: string): LaneRequest => ({ buyer, warm: false, matchedTokens: 0 });
/** An admission acquire() gave at once. */
const now = (result: LaneAdmission | Promise<LaneAdmission>): LaneAdmission => {
  expect(result).not.toBeInstanceOf(Promise);
  return result as LaneAdmission;
};
/** A queue wait acquire() gave. */
const waits = (result: LaneAdmission | Promise<LaneAdmission>): Promise<LaneAdmission> => {
  expect(result).toBeInstanceOf(Promise);
  return result as Promise<LaneAdmission>;
};
/** Fill `count` slots with cold requests, one buyer each (`f0`, `f1`, ...): their admissions. */
const fill = (lanes: SellerLanes, count: number, prefix = 'f') => Array.from({ length: count }, (_, i) => {
  const admission = now(lanes.acquire(cold(`${prefix}${i}`)));
  expect(admission.admitted).toBe(true);
  return admission;
});
const settle = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };
/** Records the label of each waiter as it gets a slot, and keeps its admission. */
const watcher = () => {
  const order: string[] = [];
  const held = new Map<string, LaneAdmission>();
  const watch = (label: string, result: LaneAdmission | Promise<LaneAdmission>) => {
    void Promise.resolve(result).then((admission) => {
      if (admission.admitted) { order.push(label); held.set(label, admission); }
    });
  };
  return { order, held, watch };
};
/** Lanes whose `mu` is at its floor (400 ms): eight quick successful requests on four slots. */
const fastLanes = (announced: number) => {
  const lanes = new SellerLanes(announced);
  for (let round = 0; round < 8; round += 1) for (const admission of fill(lanes, announced)) lanes.release(admission, 200);
  expect(lanes.mu).toBe(400);
  return lanes;
};

describe('SellerLanes', () => {
  // The lanes read the monotonic clock (`performance.now`), which vitest fakes only when asked.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => { vi.useRealTimers(); });

  describe('warm classification', () => {
    it('is warm on the buyer\'s own completed prefix of >= 2048 tokens covering >= half of the prompt', () => {
      const lanes = new SellerLanes(10);
      lanes.recordCompleted('a', promptBoundaries(turn('s1', 1)));
      expect(lanes.classify('a', promptBoundaries(turn('s1', 2)))).toEqual({ warm: true, matchedTokens: expect.any(Number) });
      expect(lanes.classify('a', promptBoundaries(turn('s1', 2))).matchedTokens).toBeGreaterThanOrEqual(2048);
      // Another buyer with the same prompt, and the same buyer in another session, are cold.
      expect(lanes.classify('b', promptBoundaries(turn('s1', 2))).warm).toBe(false);
      expect(lanes.classify('a', promptBoundaries(turn('s2', 0))).warm).toBe(false);
    });

    it('never indexes a prefix under 2048 tokens', () => {
      const lanes = new SellerLanes(10);
      const short = { model: 'm', messages: [{ role: 'user', content: text(1500) }] };
      lanes.recordCompleted('a', promptBoundaries(short));
      const longer = { model: 'm', messages: [{ role: 'user', content: text(1500) }, { role: 'user', content: text(10) }] };
      expect(lanes.classify('a', promptBoundaries(longer))).toEqual({ warm: false, matchedTokens: 0 });
    });

    it('needs the match to cover half of the prompt', () => {
      const lanes = new SellerLanes(10);
      const base = [{ role: 'user', content: text(3000) }];
      lanes.recordCompleted('a', promptBoundaries({ model: 'm', messages: base }));
      // 3000 matched of ~6000: warm. 3000 matched of ~9000: cold, though the match is reported.
      expect(lanes.classify('a', promptBoundaries({ model: 'm', messages: [...base, { role: 'user', content: text(2990) }] })).warm).toBe(true);
      const tooLong = lanes.classify('a', promptBoundaries({ model: 'm', messages: [...base, { role: 'user', content: text(6000) }] }));
      expect(tooLong.warm).toBe(false);
      expect(tooLong.matchedTokens).toBeGreaterThan(3000);
    });

    it('forgets a prefix after 5 minutes', () => {
      const lanes = new SellerLanes(10);
      lanes.recordCompleted('a', promptBoundaries(turn('s1', 1)));
      vi.advanceTimersByTime(5 * 60_000 - 1);
      expect(lanes.classify('a', promptBoundaries(turn('s1', 2))).warm).toBe(true);
      vi.advanceTimersByTime(1);
      expect(lanes.classify('a', promptBoundaries(turn('s1', 2))).warm).toBe(false);
    });

    it('evicts the least recently completed prefix past 50,000 entries', () => {
      const lanes = new SellerLanes(10);
      const prompt = (i: number) => ({ hashes: [`h${i}`], tokens: [2100], promptTokens: 2100 });
      lanes.recordCompleted('a', prompt(0));
      lanes.recordCompleted('a', prompt(1));
      for (let i = 2; i < 50_001; i += 1) lanes.recordCompleted('b', prompt(i));
      // 50,001 entries: the oldest (buyer a's prompt 0) is gone, prompt 1 is still there.
      expect(lanes.classify('a', prompt(0)).warm).toBe(false);
      expect(lanes.classify('a', prompt(1)).warm).toBe(true);
    });

    it('ignores cache_control, which clients move to the newest message each turn', () => {
      const lanes = new SellerLanes(10);
      const user = (content: string, marked: boolean) => ({
        role: 'user',
        content: [{ type: 'text', text: content, ...(marked ? { cache_control: { type: 'ephemeral' } } : {}) }],
      });
      const first = { model: 'm', system: text(200, 's'), messages: [user(text(3000, 'u'), true)] };
      lanes.recordCompleted('a', promptBoundaries(first));
      const second = {
        model: 'm',
        system: text(200, 's'),
        messages: [user(text(3000, 'u'), false), { role: 'assistant', content: text(300, 'a') }, user(text(500, 'v'), true)],
      };
      expect(lanes.classify('a', promptBoundaries(second)).warm).toBe(true);
    });

    it('indexes at most 16 boundaries of a prompt, so one huge prompt evicts no other buyer', () => {
      const lanes = new SellerLanes(10);
      const index = (lanes as unknown as { _index: Map<string, number> })._index;
      // About 500 messages: its first boundary past 2048 tokens and its last 15.
      lanes.recordCompleted('a', promptBoundaries(turn('s1', 250)));
      expect(index.size).toBe(16);
      expect(lanes.classify('a', promptBoundaries(turn('s1', 251)))).toMatchObject({ warm: true });
      const prompt = (i: number) => ({ hashes: [`h${i}`], tokens: [2100], promptTokens: 2100 });
      for (let i = 0; i < 49_000; i += 1) lanes.recordCompleted('b', prompt(i));
      const huge = {
        hashes: Array.from({ length: 60_000 }, (_, i) => `x${i}`),
        tokens: Array.from({ length: 60_000 }, (_, i) => 2100 + i),
        promptTokens: 62_100,
      };
      lanes.recordCompleted('c', huge);
      expect(index.size).toBe(16 + 49_000 + 16);
      expect(lanes.classify('b', prompt(0)).warm).toBe(true);
      expect(lanes.classify('c', huge).warm).toBe(true);
    });

    it('reads Anthropic system prompts and Responses input, and nothing from a non-chat body', () => {
      expect(promptBoundaries({ model: 'm', system: 'be brief', messages: [{ role: 'user', content: 'hi' }] })!.hashes).toHaveLength(2);
      expect(promptBoundaries({ model: 'm', input: [{ role: 'user', content: 'hi' }] })!.hashes).toHaveLength(1);
      expect(promptBoundaries({ model: 'm', input: 'hi' })!.promptTokens).toBe(1);
      expect(promptBoundaries({ model: 'm', prompt: 'a cat' })).toBeNull();
      expect(promptBoundaries([1, 2])).toBeNull();
      expect(promptBoundaries(null)).toBeNull();
      // The model is part of every boundary; an empty model gives way to the service.
      expect(promptBoundaries({ model: 'a', input: 'hi' })!.hashes[0]).not.toBe(promptBoundaries({ model: 'b', input: 'hi' })!.hashes[0]);
      expect(promptBoundaries({ model: '', service: 's', input: 'hi' })!.hashes).toEqual(promptBoundaries({ service: 's', input: 'hi' })!.hashes);
    });

    it('reads Responses instructions: a follow-up under the same ones is warm, under new ones cold', () => {
      const lanes = new SellerLanes(10);
      const request = (instructions: string, turns: unknown[] = []) =>
        promptBoundaries({ model: 'm', instructions, input: [{ role: 'user', content: 'hi' }, ...turns] });
      lanes.recordCompleted('a', request(text(3000, 'i')));
      const followUp = [{ role: 'assistant', content: 'ok' }, { role: 'user', content: 'more' }];
      expect(lanes.classify('a', request(text(3000, 'i'), followUp)).warm).toBe(true);
      expect(lanes.classify('a', request(text(3000, 'j'), followUp)).warm).toBe(false);
    });

    it('hashes no prompt of more than 2048 items, so a huge message list costs nothing and stays cold', () => {
      const items = (count: number) => new Array<number>(count).fill(0);
      expect(promptBoundaries({ model: 'm', messages: items(2048) })!.hashes).toHaveLength(2048);
      expect(promptBoundaries({ model: 'm', system: 's', messages: items(2048) })).toBeNull();
      expect(promptBoundaries({ model: 'm', instructions: 's', input: items(2048) })).toBeNull();
      expect(promptBoundaries({ model: 'm', messages: items(5000) })).toBeNull();
      expect(() => promptBoundaries({ model: 'm', input: items(150_000) })).not.toThrow();
      expect(promptBoundaries({ model: 'm', input: items(150_000) })).toBeNull();
    });
  });

  describe('admission and the warm queue', () => {
    it('admits every request at once while a slot is free, with no reserve', () => {
      const lanes = new SellerLanes(3);
      for (const buyer of ['a', 'b', 'c']) expect(now(lanes.acquire(cold(buyer))).admitted).toBe(true);
      expect(lanes.active).toBe(3);
    });

    it('holds a warm request at the limit for up to 5000 ms', async () => {
      const lanes = new SellerLanes(1);
      fill(lanes, 1);
      const held = waits(lanes.acquire(warm('w')));
      vi.advanceTimersByTime(4999);
      await settle();
      expect(lanes.stats.warmQueueTimeouts).toBe(0);
      vi.advanceTimersByTime(1);
      expect(await held).toEqual({ admitted: false, refusal: 'warm_full', heldMs: 5000 });
      expect(lanes.queued).toBe(0);
    });

    it('refuses a warm request at once when max(4, C_eff) warm requests already wait', () => {
      const lanes = new SellerLanes(2);
      fill(lanes, 2);
      for (let i = 0; i < 4; i += 1) waits(lanes.acquire(warm(`w${i}`)));
      expect(now(lanes.acquire(warm('w4')))).toEqual({ admitted: false, refusal: 'warm_full', heldMs: 0 });
      expect(lanes.stats.refusedWarmFull).toBe(1);
      lanes.close();
    });

    it('gives one buyer\'s burst of warm waiters only part of the queue, so another buyer still finds a place', () => {
      const lanes = new SellerLanes(2);
      fill(lanes, 2);
      // max(4, C_eff) = 4 places: a buyer already waiting gets one while two stay free and it holds fewer than twice them.
      for (let i = 0; i < 3; i += 1) waits(lanes.acquire(warm('a')));
      expect(now(lanes.acquire(warm('a')))).toEqual({ admitted: false, refusal: 'warm_full', heldMs: 0 });
      waits(lanes.acquire(warm('b')));
      expect(now(lanes.acquire(warm('c'))).admitted).toBe(false);
      expect(lanes.stats.refusedWarmFull).toBe(2);
      lanes.close();
    });

    it('gives a service at its own limit only its own share of the warm queue, and counts that queue over all services', () => {
      const lanes = new SellerLanes(8);
      fill(lanes, 8);
      // Two of its slots in use, so one 429 cuts this service to 3 and leaves the relay's limit at 8.
      lanes.upstreamStatus(429, { service: 'capped', sharedCapacity: false });
      expect(lanes.serviceCap('capped')).toBe(3);
      // max(4, 8) = 8 places in all, and max(4, 3) = 4 for the capped service.
      for (let i = 0; i < 4; i += 1) waits(lanes.acquire({ ...warm(`o${i}`), service: 'other' }));
      // Four waiters of another service take none of its places.
      for (let i = 0; i < 4; i += 1) waits(lanes.acquire({ ...warm(`c${i}`), service: 'capped' }));
      expect(now(lanes.acquire({ ...warm('more'), service: 'other' })).admitted).toBe(false);
      lanes.close();

      const capped = new SellerLanes(8);
      fill(capped, 8);
      capped.upstreamStatus(429, { service: 'capped', sharedCapacity: false });
      for (let i = 0; i < 4; i += 1) waits(capped.acquire({ ...warm(`c${i}`), service: 'capped' }));
      // Its own places are full, the relay's are not.
      expect(now(capped.acquire({ ...warm('c4'), service: 'capped' })).admitted).toBe(false);
      waits(capped.acquire({ ...warm('o'), service: 'other' }));
      capped.close();
    });

    it('leaves another buyer a place among those of a service at its own limit', () => {
      const lanes = new SellerLanes(8);
      fill(lanes, 8);
      lanes.upstreamStatus(429, { service: 'capped', sharedCapacity: false });
      const capped = (buyer: string) => lanes.acquire({ ...warm(buyer), service: 'capped' });
      // Four places: with one left, a buyer that already waits gets no more, though the relay's queue has room.
      for (let i = 0; i < 3; i += 1) waits(capped('a'));
      expect(now(capped('a'))).toEqual({ admitted: false, refusal: 'warm_full', heldMs: 0 });
      waits(capped('b'));
      waits(lanes.acquire({ ...warm('a'), service: 'other' }));
      lanes.close();
    });

    it('never queues a request that may not wait', () => {
      const lanes = new SellerLanes(1);
      const first = now(lanes.acquire(cold('a'), undefined, 0));
      expect(first.admitted).toBe(true);
      expect(now(lanes.acquire(cold('b'), undefined, 0))).toEqual({ admitted: false, refusal: 'cold_full', heldMs: 0 });
      expect(now(lanes.acquire(warm('b'), undefined, 0))).toEqual({ admitted: false, refusal: 'warm_full', heldMs: 0 });
      expect(lanes.queued).toBe(0);
    });

    it('gives a running request its slot back over the limit, and starts nothing else until it is under it again', async () => {
      const lanes = new SellerLanes(1);
      const holder = now(lanes.acquire(cold('a')));
      let started = false;
      const waiting = waits(lanes.acquire(warm('b')));
      void waiting.then(() => { started = true; });
      const resumed = lanes.resume(cold('c'));
      expect(lanes.active).toBe(2);
      lanes.release(holder);
      await null;
      expect({ active: lanes.active, started }).toEqual({ active: 1, started: false });
      lanes.release(resumed);
      expect(await waiting).toMatchObject({ admitted: true });
      expect(lanes.active).toBe(1);
    });

    it('waits no longer than it is told is left, and says what an admission leaves', async () => {
      const lanes = new SellerLanes(1);
      const [slot] = fill(lanes, 1);
      const short = waits(lanes.acquire(warm('a'), undefined, 400));
      const longer = waits(lanes.acquire(warm('b')));
      vi.advanceTimersByTime(400);
      expect(await short).toMatchObject({ admitted: false, refusal: 'warm_full' });
      lanes.release(slot, 200);
      expect(await longer).toMatchObject({ admitted: true, waitLeftMs: 4600 });
      lanes.close();
      expect(now(new SellerLanes(1).acquire(cold('c')))).toMatchObject({ waitLeftMs: 3000 });
      // A request that turned warm since keeps what it had left.
      expect(now(new SellerLanes(1).acquire(warm('d'), undefined, 1200))).toMatchObject({ waitLeftMs: 1200 });
    });

    it('wakes warm waiters by fewest slots in use, then earliest turn, a served buyer going to the back', async () => {
      const lanes = new SellerLanes(3);
      const slots = [now(lanes.acquire(cold('a'))), now(lanes.acquire(cold('x'))), now(lanes.acquire(cold('y')))];
      const { order, watch } = watcher();
      watch('a1', waits(lanes.acquire(warm('a'))));
      vi.advanceTimersByTime(10);
      watch('b1', waits(lanes.acquire(warm('b'))));
      vi.advanceTimersByTime(10);
      watch('b2', waits(lanes.acquire(warm('b'))));
      vi.advanceTimersByTime(10);
      watch('c1', waits(lanes.acquire(warm('c'))));
      // a holds a slot and b does not: b first though a waited longer; then c (b was served); then a, whose slot
      // freed, before b's second waiter (b was served).
      for (const admission of [slots[1], slots[2], slots[0]]) { lanes.release(admission, 200); await settle(); }
      expect(order).toEqual(['b1', 'c1', 'a1']);
      lanes.close();
    });

    it('within a buyer serves the longest matched prefix, unless a waiter is past 500 ms', async () => {
      const lanes = new SellerLanes(1);
      let slot = fill(lanes, 1)[0]!;
      const { order, held, watch } = watcher();
      watch('short', waits(lanes.acquire(warm('a', 2100))));
      watch('long', waits(lanes.acquire(warm('a', 9000))));
      lanes.release(slot, 200);
      await settle();
      expect(order).toEqual(['long']);
      vi.advanceTimersByTime(100);
      watch('longer', waits(lanes.acquire(warm('a', 20_000))));
      vi.advanceTimersByTime(400);
      // `short` has waited 500 ms: it goes before the longer prefix.
      slot = held.get('long')!;
      lanes.release(slot, 200);
      await settle();
      expect(order).toEqual(['long', 'short']);
      lanes.close();
    });
  });

  describe('the cold front door', () => {
    it('lets the first cold waiter predict up to 3000 ms and wait 3000 ms; refuses a second over 2400 ms', async () => {
      const lanes = new SellerLanes(2);
      fill(lanes, 2);
      // mu 2000, C_eff 2: slotMs 1000, coldShare 0.5, coldStepMs 2000. Position 1: 2000 <= 3000; 2: 4000 > 2400.
      const first = waits(lanes.acquire(cold('c')));
      expect(now(lanes.acquire(cold('d')))).toEqual({ admitted: false, refusal: 'cold_full', heldMs: 0 });
      expect(lanes.stats.sojourn_full).toBe(1);
      vi.advanceTimersByTime(2999);
      await settle();
      expect(lanes.stats.coldQueueTimeouts).toBe(0);
      vi.advanceTimersByTime(1);
      expect(await first).toEqual({ admitted: false, refusal: 'cold_full', heldMs: 3000 });
      expect(lanes.stats.refusedColdFull).toBe(2);
    });

    it('refuses even the first cold waiter when its predicted wait is over 3000 ms', () => {
      const lanes = new SellerLanes(1);
      fill(lanes, 1);
      // slotMs 2000, coldStepMs 4000 > 3000.
      expect(now(lanes.acquire(cold('c'))).admitted).toBe(false);
      expect(lanes.stats.sojourn_full).toBe(1);
    });

    it('stops at max(4, C_eff) waiters once the predicted wait would allow more (hard_full)', () => {
      const lanes = fastLanes(8);
      fill(lanes, 8);
      for (let i = 0; i < 8; i += 1) waits(lanes.acquire(cold(`q${i}`)));
      expect(now(lanes.acquire(cold('q9'))).admitted).toBe(false);
      expect(lanes.stats.hard_full).toBe(1);
      expect(lanes.queued).toBe(8);
      lanes.close();
    });

    it('caps one buyer\'s waiters so another buyer still finds a place (buyer_fair_cap)', () => {
      const lanes = new SellerLanes(8);
      fill(lanes, 8);
      // slotMs 250, coldStepMs 500: Q_eff = floor(2400 / 500) = 4.
      for (let i = 0; i < 3; i += 1) waits(lanes.acquire(cold('a')));
      expect(now(lanes.acquire(cold('a'))).admitted).toBe(false); // free 1 < 2
      expect(lanes.stats.buyer_fair_cap).toBe(1);
      waits(lanes.acquire(cold('b'))); // a new buyer: position 4, 2000 <= 2400
      expect(now(lanes.acquire(cold('c'))).admitted).toBe(false); // position 5: 2500 > 2400
      expect(lanes.stats.sojourn_full).toBe(1);
      lanes.close();
    });
  });

  it('alternates warm and cold 1:1 while both queues wait', async () => {
    const lanes = new SellerLanes(2);
    const running = fill(lanes, 2);
    const { order, held, watch } = watcher();
    watch('c', waits(lanes.acquire(cold('c'))));
    for (const buyer of ['w1', 'w2', 'w3']) watch(buyer, waits(lanes.acquire(warm(buyer))));
    lanes.release(running[0], 200);
    await settle();
    lanes.release(running[1], 200);
    await settle();
    lanes.release(held.get('w1'), 200);
    await settle();
    expect(order).toEqual(['w1', 'c', 'w2']);
    expect(lanes.stats.antiStarvation).toBe(1);
    lanes.close();
  });

  describe('fair cold dequeue', () => {
    /** A bursty buyer queues three cold requests, then a polite buyer one; four slots free one at a time. */
    const contention = async () => {
      const lanes = new SellerLanes(8);
      const running = fill(lanes, 8);
      const { order, watch } = watcher();
      for (const label of ['hog1', 'hog2', 'hog3']) watch(label, waits(lanes.acquire(cold('hog'))));
      watch('polite1', waits(lanes.acquire(cold('polite'))));
      for (const admission of running.slice(0, 4)) { lanes.release(admission, 200); await settle(); }
      return order;
    };

    it('serves the polite buyer second, not behind the bursty buyer\'s whole burst', async () => {
      expect(await contention()).toEqual(['hog1', 'polite1', 'hog2', 'hog3']);
    });

    /**
     * Buyers a and b keep a queue busy for 10 turns, then a third buyer joins: who gets the next 6 turns. Every
     * admitted waiter keeps its slot until a later turn frees it, and its buyer queues again at once.
     */
    const latecomer = async (request: (buyer: string) => LaneRequest) => {
      const lanes = fastLanes(8);
      const slots = fill(lanes, 8);
      const { order, held, watch } = watcher();
      let n = 0;
      const enqueue = (buyer: string) => watch(`${buyer}#${n++}`, waits(lanes.acquire(request(buyer))));
      const buyerOf = (label: string) => label.split('#')[0]!;
      const turnOnce = async () => {
        lanes.release(slots.shift(), 200);
        await settle();
        const label = order.at(-1)!;
        slots.push(held.get(label)!);
        enqueue(buyerOf(label));
      };
      enqueue('a');
      enqueue('b');
      for (let i = 0; i < 10; i += 1) await turnOnce();
      enqueue('late');
      const before = order.length;
      for (let i = 0; i < 6; i += 1) await turnOnce();
      lanes.close();
      return order.slice(before).map(buyerOf);
    };

    it('starts a buyer new to a busy cold queue level with the buyers already there', async () => {
      // It holds no slot yet, so it goes first until it holds about as many as they do, not every turn.
      expect(await latecomer(cold)).toEqual(['late', 'late', 'a', 'b', 'late', 'a']);
    });

    it('starts a buyer new to a busy warm queue level with the buyers already there', async () => {
      expect(await latecomer((buyer) => warm(buyer))).toEqual(['late', 'late', 'a', 'b', 'late', 'a']);
    });

    /**
     * Buyers a, b and c wait in a busy queue; a gets one turn and leaves while b and c take 20 more, then a comes back
     * with a burst of three: who gets the next 6 turns.
     */
    const returning = async (request: (buyer: string) => LaneRequest) => {
      const lanes = fastLanes(8);
      const slots = fill(lanes, 8);
      const { order, held, watch } = watcher();
      let n = 0;
      const enqueue = (buyer: string) => watch(`${buyer}#${n++}`, waits(lanes.acquire(request(buyer))));
      const buyerOf = (label: string) => label.split('#')[0]!;
      const turnOnce = async (requeue: boolean) => {
        lanes.release(slots.shift(), 200);
        await settle();
        const label = order.at(-1)!;
        slots.push(held.get(label)!);
        if (requeue) enqueue(buyerOf(label));
      };
      for (const buyer of ['a', 'b', 'c']) enqueue(buyer);
      await turnOnce(false);
      expect(order.map(buyerOf)).toEqual(['a']);
      for (let i = 0; i < 20; i += 1) await turnOnce(true);
      for (let i = 0; i < 3; i += 1) enqueue('a');
      const before = order.length;
      for (let i = 0; i < 6; i += 1) await turnOnce(true);
      lanes.close();
      return order.slice(before).map(buyerOf);
    };

    it('gives a buyer back after a pause in a busy cold queue a fair share, not every turn until it catches up', async () => {
      const turns = await returning(cold);
      // a holds no slot, so it goes first, then shares (from its one early turn it would take all 6).
      expect(turns.filter((buyer) => buyer === 'a').length).toBeLessThanOrEqual(4);
      expect(new Set(turns)).toEqual(new Set(['a', 'b', 'c']));
    });

    it('gives a buyer back after a pause in a busy warm queue a fair share, not every turn until it catches up', async () => {
      const turns = await returning((buyer) => warm(buyer));
      expect(turns.filter((buyer) => buyer === 'a').length).toBeLessThanOrEqual(3);
      expect(new Set(turns)).toEqual(new Set(['a', 'b', 'c']));
    });

    it('counts slots a buyer already holds, and keeps arrival order within a buyer', async () => {
      const lanes = new SellerLanes(8);
      const running = [
        now(lanes.acquire(cold('hog'))), now(lanes.acquire(cold('hog'))), now(lanes.acquire(cold('hog'))),
        ...fill(lanes, 5),
      ];
      const { order, held, watch } = watcher();
      watch('hog1', waits(lanes.acquire(cold('hog'))));
      watch('polite1', waits(lanes.acquire(cold('polite'))));
      watch('polite2', waits(lanes.acquire(cold('polite'))));
      // hog holds three slots: polite's waiters go first, in their own order.
      for (const admission of running.slice(3, 6)) { lanes.release(admission, 200); await settle(); }
      expect(order).toEqual(['polite1', 'polite2', 'hog1']);
      expect(lanes.queued).toBe(0);
      // Neither buyer holds a slot now, so the older waiter goes first.
      for (const label of ['polite1', 'polite2', 'hog1']) lanes.release(held.get(label), 200);
      for (const admission of running.slice(0, 3)) lanes.release(admission, 200);
      fill(lanes, 8 - lanes.active, 'g');
      watch('polite3', waits(lanes.acquire(cold('polite'))));
      watch('hog2', waits(lanes.acquire(cold('hog'))));
      lanes.release(running[6], 200);
      await settle();
      expect(order.at(-1)).toBe('polite3');
      lanes.close();
    });
  });

  describe('a bounded wait for every buyer', () => {
    for (const [name, request] of [['warm', warm], ['cold', cold]] as const) {
      it(`serves a waiting ${name} buyer although three others keep finishing and coming back`, async () => {
        const lanes = fastLanes(4);
        const [slot] = fill(lanes, 4);
        const { order, held, watch } = watcher();
        const enqueue = (label: string) => watch(label, waits(lanes.acquire(request(label[0]!))));
        for (const label of ['a1', 'a2', 'b1', 'c1']) enqueue(label);
        lanes.release(slot, 200);
        await settle();
        expect(order).toEqual(['a1']);
        enqueue('d1');
        // Each holder finishes, the next one starts, and only then does the finished buyer come back.
        for (let i = 2; i < 12; i += 1) {
          vi.advanceTimersByTime(50);
          const done = order.at(-1)!;
          lanes.release(held.get(done), 200);
          await settle();
          vi.advanceTimersByTime(5);
          if (done[0] !== 'a') enqueue(`${done[0]}${i}`);
        }
        // b and c waited before a1 was served, so they go first; d came later.
        expect(order.slice(0, 5)).toEqual(['a1', 'b1', 'c1', 'a2', 'd1']);
        lanes.close();
      });
    }

    it('serves a buyer that holds a slot once it waited 1 s, although buyers without one keep arriving', async () => {
      const lanes = new SellerLanes(2);
      now(lanes.acquire(cold('a')));
      let slot = now(lanes.acquire(cold('x')));
      const { order, held, watch } = watcher();
      watch('a', waits(lanes.acquire(warm('a'))));
      for (let i = 0; i < 4; i += 1) {
        watch(`new${i}`, waits(lanes.acquire(warm(`new${i}`))));
        vi.advanceTimersByTime(400);
        lanes.release(slot, 200);
        await settle();
        slot = held.get(order.at(-1)!)!;
      }
      expect(order).toEqual(['new0', 'new1', 'a', 'new2']);
      lanes.close();
    });

    it('shares another service\'s slots fairly while a waiter is blocked by its own service\'s limit', async () => {
      const lanes = fastLanes(4);
      const on = (request: LaneRequest, service: string): LaneRequest => ({ ...request, service });
      now(lanes.acquire(on(cold('p'), 'svc-a')));
      now(lanes.acquire(on(cold('q'), 'svc-a')));
      lanes.upstreamStatus(429, { service: 'svc-a', sharedCapacity: false });
      expect(lanes.serviceCap('svc-a')).toBe(2);
      now(lanes.acquire(on(cold('r'), 'svc-b')));
      let slot = now(lanes.acquire(on(cold('s'), 'svc-b')));
      const { order, held, watch } = watcher();
      let n = 0;
      const enqueue = (buyer: string) => watch(`${buyer}#${n++}`, waits(lanes.acquire(on(warm(buyer), 'svc-b'))));
      watch('blocked', waits(lanes.acquire(on(warm('x'), 'svc-a'))));
      const turnOnce = async () => {
        vi.advanceTimersByTime(20);
        lanes.release(slot, 200);
        await settle();
        slot = held.get(order.at(-1)!)!;
      };
      for (let i = 0; i < 20; i += 1) { enqueue('y'); await turnOnce(); }
      enqueue('y');
      enqueue('z');
      const before = order.length;
      for (let i = 0; i < 6; i += 1) { await turnOnce(); enqueue(order.at(-1)![0]!); }
      expect(order.slice(before).map((label) => label[0])).toEqual(['y', 'z', 'y', 'z', 'y', 'z']);
      expect(order).not.toContain('blocked');
      lanes.close();
    });
  });

  it('keeps the relay-wide cold bound when only service limits are full, and still starts a service with room', () => {
    const lanes = fastLanes(5);
    const on = (buyer: string, service: string): LaneRequest => ({ ...cold(buyer), service });
    for (const service of ['svc-a', 'svc-b']) {
      for (let i = 0; i < 2; i += 1) now(lanes.acquire(on(`${service}${i}`, service)));
      lanes.upstreamStatus(429, { service, sharedCapacity: false });
      expect(lanes.serviceCap(service)).toBe(2);
    }
    expect([lanes.active, lanes.cap]).toEqual([4, 5]);
    for (let i = 0; i < 5; i += 1) waits(lanes.acquire(on(`w${i}`, i % 2 ? 'svc-b' : 'svc-a')));
    expect(lanes.wouldRefuseCold('late', 'svc-b')).toBe(true);
    expect(now(lanes.acquire(on('late', 'svc-b'))).admitted).toBe(false);
    expect(lanes.stats.hard_full).toBe(1);
    expect(lanes.queued).toBe(5);
    expect(lanes.wouldRefuseCold('c', 'svc-c')).toBe(false);
    expect(now(lanes.acquire(on('c', 'svc-c'))).admitted).toBe(true);
    lanes.close();
  });

  it('caps one buyer\'s waiters over the whole cold queue, not per service, so another buyer still finds a place', () => {
    const lanes = fastLanes(4);
    const on = (buyer: string, service: string): LaneRequest => ({ ...cold(buyer), service });
    for (const service of ['svc-a', 'svc-b']) {
      for (let i = 0; i < 2; i += 1) now(lanes.acquire(on(`${service}${i}`, service)));
      lanes.upstreamStatus(429, { service, sharedCapacity: false });
      expect(lanes.serviceCap(service)).toBe(2);
    }
    // The whole cold queue holds 4: a buyer gets 3 places, whatever services it asks for.
    for (let i = 0; i < 3; i += 1) waits(lanes.acquire(on('a', 'svc-a')));
    expect(lanes.wouldRefuseCold('a', 'svc-b')).toBe(true);
    expect(now(lanes.acquire(on('a', 'svc-b'))).admitted).toBe(false);
    expect(lanes.stats.buyer_fair_cap).toBe(1);
    expect(lanes.wouldRefuseCold('b', 'svc-b')).toBe(false);
    waits(lanes.acquire(on('b', 'svc-b')));
    expect(lanes.queued).toBe(4);
    lanes.close();
  });

  it('answers before payment as acquire does when a due raise serves another buyer first', async () => {
    const lanes = new SellerLanes(8);
    // Four slots in use at a limit of 4, mu 2200 ms.
    lanes.upstreamStatus(429);
    expect(lanes.cap).toBe(3);
    fill(lanes, 3);
    vi.advanceTimersByTime(15_000);
    fill(lanes, 1, 'g');
    expect([lanes.cap, lanes.active]).toEqual([4, 4]);
    (lanes as unknown as { _mu: number })._mu = 2200;
    vi.advanceTimersByTime(14_000);
    const { order, watch } = watcher();
    watch('a', waits(lanes.acquire(cold('a'))));
    watch('b', waits(lanes.acquire(cold('b'))));
    vi.advanceTimersByTime(1000);
    const refused = lanes.wouldRefuseCold('b');
    const admission = lanes.acquire(cold('b'));
    expect(admission).not.toBeInstanceOf(Promise);
    expect(refused).toBe(true);
    await settle();
    expect(order).toEqual(['a']);
    lanes.close();
  });

  describe('service time', () => {
    it('updates mu only for a 2xx answer', () => {
      const lanes = new SellerLanes(4);
      for (const status of [429, 500, 400, 503, undefined]) {
        const admission = now(lanes.acquire(cold('a')));
        vi.advanceTimersByTime(10);
        lanes.release(admission, status);
        expect(lanes.mu).toBe(2000);
      }
      const admission = now(lanes.acquire(cold('a')));
      vi.advanceTimersByTime(1000);
      lanes.release(admission, 200);
      expect(lanes.mu).toBe(0.8 * 2000 + 0.2 * 1000);
    });

    it('learns nothing from a slot whose request never ran, and still frees it', () => {
      const lanes = new SellerLanes(1);
      const slot = now(lanes.acquire(warm('a')));
      vi.advanceTimersByTime(9000);
      lanes.release(slot, undefined, false);
      expect(lanes).toMatchObject({ mu: 2000, wShare: 0.5, active: 0 });
    });

    it('keeps mu within [400, 10000] ms', () => {
      const lanes = new SellerLanes(1);
      for (let i = 0; i < 30; i += 1) {
        const admission = now(lanes.acquire(cold('a')));
        vi.advanceTimersByTime(60_000);
        lanes.release(admission, 200);
      }
      expect(lanes.mu).toBe(10_000);
      for (let i = 0; i < 30; i += 1) lanes.release(now(lanes.acquire(cold('a'))), 204);
      expect(lanes.mu).toBe(400);
    });

    it('updates the warm share on every release', () => {
      const lanes = new SellerLanes(1);
      lanes.release(now(lanes.acquire(warm('a'))), 500);
      expect(lanes.wShare).toBeCloseTo(0.55);
      lanes.release(now(lanes.acquire(cold('a'))), undefined);
      expect(lanes.wShare).toBeCloseTo(0.495);
    });
  });

  describe('upstream limits', () => {
    it('cuts C_eff and drops only the cold queue on a first 429; a second within 3 s drops the warm queue too', async () => {
      const lanes = new SellerLanes(4);
      fill(lanes, 4);
      const warmWait = waits(lanes.acquire(warm('w')));
      const coldWait = waits(lanes.acquire(cold('c')));
      lanes.upstreamStatus(429);
      expect(lanes.cap).toBe(3);
      expect(await coldWait).toMatchObject({ admitted: false, refusal: 'cold_full' });
      let warmSettled = false;
      void warmWait.then(() => { warmSettled = true; });
      await settle();
      expect(warmSettled).toBe(false);
      expect(lanes.queued).toBe(1);
      vi.advanceTimersByTime(3000);
      lanes.upstreamStatus(503);
      expect(await warmWait).toMatchObject({ admitted: false, refusal: 'warm_full' });
      expect(lanes.queued).toBe(0);
      expect(lanes.stats.queueDropped).toBe(2);
    });

    it('at its floor still drops the cold queue on a 429, and both queues on a repeat', async () => {
      const lanes = new SellerLanes(2);
      fill(lanes, 2);
      expect(lanes.cap).toBe(2);
      const warmWait = waits(lanes.acquire(warm('w')));
      const coldWait = waits(lanes.acquire(cold('c')));
      lanes.upstreamStatus(429);
      expect(lanes.cap).toBe(2);
      expect(await coldWait).toMatchObject({ admitted: false });
      expect(lanes.queued).toBe(1);
      vi.advanceTimersByTime(4000);
      // More than 3 s later: a first 429 again, the warm waiter stays.
      const coldAgain = waits(lanes.acquire(cold('c')));
      lanes.upstreamStatus(429);
      expect(await coldAgain).toMatchObject({ admitted: false });
      expect(lanes.queued).toBe(1);
      lanes.upstreamStatus(429);
      expect(await warmWait).toMatchObject({ admitted: false, refusal: 'warm_full' });
    });

    it('counts at least half of C_eff as in use, so a lone 429 on a quiet seller does not cut it to 2', () => {
      const quiet = new SellerLanes(20);
      fill(quiet, 1);
      quiet.upstreamStatus(429);
      expect(quiet.cap).toBe(8);
      // Near the limit it is 85% of the slots in use.
      const busy = new SellerLanes(20);
      fill(busy, 20);
      busy.upstreamStatus(429);
      expect(busy.cap).toBe(17);
      const half = new SellerLanes(20);
      fill(half, 12);
      half.upstreamStatus(503);
      expect(half.cap).toBe(10);
    });

    it('counts the slots in use over C_eff after a cut in the predicted wait', () => {
      const lanes = new SellerLanes(40);
      fill(lanes, 40);
      lanes.upstreamStatus(429);
      expect(lanes.cap).toBe(34);
      // slotMs 2000 / 34, coldStepMs twice that; the 6 slots over the limit free first: 6 * 2000 / 40 = 300 ms.
      for (let i = 0; i < 17; i += 1) waits(lanes.acquire(cold(`q${i}`)));
      expect(lanes.stats.sojourn_full).toBe(0);
      // Position 18: 18 * 117.6 + 300 = 2417 ms > 2400 (without the 300 ms it would be queued).
      expect(now(lanes.acquire(cold('late'))).admitted).toBe(false);
      expect(lanes.stats.sojourn_full).toBe(1);
      lanes.close();
    });

    it('ignores other statuses', () => {
      const lanes = new SellerLanes(4);
      fill(lanes, 4);
      for (const status of [200, 400, 500, 502]) lanes.upstreamStatus(status);
      expect(lanes.cap).toBe(4);
    });

    it('raises C_eff by one after 15 s without a cut, giving the new slot to a waiter before the arrival', async () => {
      const lanes = new SellerLanes(4);
      const running = fill(lanes, 4);
      lanes.upstreamStatus(429);
      expect(lanes.cap).toBe(3);
      lanes.release(running[0], 200);
      lanes.release(running[1], 200);
      expect(lanes.active).toBe(2);
      // At the limit (3) with a warm waiter: an arrival 14.999 s after the cut raises nothing.
      fill(lanes, 1, 'g');
      expect(lanes.active).toBe(3);
      vi.advanceTimersByTime(14_000);
      const { order, watch } = watcher();
      watch('w', waits(lanes.acquire(warm('w'))));
      vi.advanceTimersByTime(999);
      waits(lanes.acquire(warm('w2')));
      expect(lanes.cap).toBe(3);
      vi.advanceTimersByTime(1);
      // 15 s after the cut: the arrival raises C_eff, the new slot goes to the oldest waiter.
      const late = lanes.acquire(warm('w3'));
      expect(lanes.cap).toBe(4);
      expect(lanes.stats.ceffRaises).toBe(1);
      await settle();
      expect(order).toEqual(['w']);
      expect(late).toBeInstanceOf(Promise);
      lanes.close();
    });
  });

  describe('raising C_eff after quiet time', () => {
    /** Lanes of 20 cut to 2 by three lone 429s, with no slot in use. */
    const cutToFloor = () => {
      const lanes = new SellerLanes(20);
      const [slot] = fill(lanes, 1);
      for (let i = 0; i < 3; i += 1) lanes.upstreamStatus(429);
      lanes.release(slot, 200);
      expect(lanes.cap).toBe(2);
      return lanes;
    };

    it('at most doubles the limit at once after a quiet hour, so an upstream that took 2 is not sent 20', () => {
      const lanes = cutToFloor();
      vi.advanceTimersByTime(60 * 60_000);
      now(lanes.acquire(cold('a')));
      // One slot free: the limit binds, and every 15 s since the cut counts, up to as many slots as it has.
      expect(now(lanes.acquire(cold('b'))).admitted).toBe(true);
      expect(lanes.cap).toBe(4);
      expect(lanes.stats.ceffRaises).toBe(2);
      // No time since that raise: nothing more.
      now(lanes.acquire(cold('c')));
      now(lanes.acquire(cold('d')));
      expect(lanes.cap).toBe(4);
      for (const expected of [8, 16, 20]) {
        vi.advanceTimersByTime(60 * 60_000);
        expect(now(lanes.acquire(cold('e'))).admitted).toBe(true);
        expect(lanes.cap).toBe(expected);
        fill(lanes, lanes.cap - 1 - lanes.active, `g${expected}-`);
      }
    });

    it('raises a due slot when one frees while requests wait, without waiting for a new arrival', async () => {
      const lanes = new SellerLanes(4);
      const running = fill(lanes, 4);
      lanes.upstreamStatus(429);
      expect(lanes.cap).toBe(3);
      vi.advanceTimersByTime(13_000);
      const { order, watch } = watcher();
      watch('w1', waits(lanes.acquire(warm('w1'))));
      watch('w2', waits(lanes.acquire(warm('w2'))));
      vi.advanceTimersByTime(1000);
      // 14 s: back at the limit (3 in use), nothing for the waiters.
      lanes.release(running[0], 200);
      await settle();
      expect(order).toEqual([]);
      vi.advanceTimersByTime(1000);
      // 15 s: the freed slot and the raised one both go to the waiters.
      lanes.release(running[1], 200);
      await settle();
      expect(lanes.cap).toBe(4);
      expect(order).toEqual(['w1', 'w2']);
      lanes.close();
    });

    it('raises by one slot for every 15 s that passed, while the limit binds', async () => {
      const lanes = new SellerLanes(20);
      fill(lanes, 20);
      lanes.upstreamStatus(429);
      expect(lanes.cap).toBe(17);
      vi.advanceTimersByTime(30_000);
      waits(lanes.acquire(warm('w1')));
      expect(lanes.cap).toBe(19);
      vi.advanceTimersByTime(14_999);
      waits(lanes.acquire(warm('w2')));
      expect(lanes.cap).toBe(19);
      vi.advanceTimersByTime(1);
      waits(lanes.acquire(warm('w3')));
      expect(lanes.cap).toBe(20);
      expect(lanes.stats.ceffRaises).toBe(3);
      lanes.close();
    });

    it('does not raise while more than one slot is free', () => {
      const lanes = cutToFloor();
      vi.advanceTimersByTime(60 * 60_000);
      expect(lanes.wouldRefuseCold('a')).toBe(false);
      now(lanes.acquire(cold('a')));
      expect(lanes.cap).toBe(2);
    });
  });

  describe('wouldRefuseCold', () => {
    const snapshot = (lanes: SellerLanes) => JSON.stringify({ stats: lanes.stats, cap: lanes.cap, queued: lanes.queued, active: lanes.active });

    it('is false while a slot is free', () => {
      const lanes = new SellerLanes(2);
      expect(lanes.wouldRefuseCold('a')).toBe(false);
      fill(lanes, 1);
      expect(lanes.wouldRefuseCold('a')).toBe(false);
    });

    it('matches what acquire would do, for each check, and changes nothing while no raise is due', () => {
      // sojourn_full: one slot, coldStepMs 4000.
      const one = new SellerLanes(1);
      fill(one, 1);
      const before = snapshot(one);
      expect(one.wouldRefuseCold('a')).toBe(true);
      expect(snapshot(one)).toBe(before);
      expect(now(one.acquire(cold('a'))).admitted).toBe(false);
      expect(one.stats.sojourn_full).toBe(1);

      // buyer_fair_cap: a's fourth waiter is refused, b's first is not.
      const eight = new SellerLanes(8);
      fill(eight, 8);
      expect(eight.wouldRefuseCold('a')).toBe(false);
      for (let i = 0; i < 3; i += 1) waits(eight.acquire(cold('a')));
      const queued = snapshot(eight);
      expect(eight.wouldRefuseCold('a')).toBe(true);
      expect(eight.wouldRefuseCold('b')).toBe(false);
      expect(snapshot(eight)).toBe(queued);
      eight.close();

      // hard_full.
      const fast = fastLanes(8);
      fill(fast, 8);
      for (let i = 0; i < 8; i += 1) waits(fast.acquire(cold(`q${i}`)));
      expect(fast.wouldRefuseCold('z')).toBe(true);
      expect(fast.stats.hard_full).toBe(0);
      fast.close();
    });

    it('follows the raise an arrival would make: a freed slot for the cold waiter leaves room for the arrival', () => {
      const lanes = new SellerLanes(4);
      const running = fill(lanes, 4);
      lanes.upstreamStatus(429);
      lanes.release(running[0]);
      expect(lanes.cap).toBe(3);
      expect(lanes.active).toBe(3);
      vi.advanceTimersByTime(14_000);
      // slotMs 667, coldStepMs 1333: one waiter fits, a second would wait 2667 ms > 2400.
      waits(lanes.acquire(cold('q')));
      expect(lanes.wouldRefuseCold('a')).toBe(true);
      vi.advanceTimersByTime(1000);
      expect(lanes.wouldRefuseCold('a')).toBe(false);
      // The check gave the due raise to the waiter, as the arrival would have.
      expect([lanes.cap, lanes.active, lanes.queued]).toEqual([4, 4, 0]);
      lanes.close();
    });
  });

  describe('wouldRefuseCold with a raise due', () => {
    it('still refuses when the raised limit is not over the slots in use after a cut', () => {
      const lanes = new SellerLanes(4);
      fill(lanes, 4);
      lanes.upstreamStatus(429);
      expect(lanes.cap).toBe(3);
      vi.advanceTimersByTime(14_000);
      waits(lanes.acquire(cold('q')));
      vi.advanceTimersByTime(1000);
      // A raise of 1 makes C_eff 4, all still in use: q's second waiter fails buyer_fair_cap (Q_eff 2, 1 free).
      expect(lanes.wouldRefuseCold('q')).toBe(true);
      expect(lanes.wouldRefuseCold('z')).toBe(false);
      expect(now(lanes.acquire(cold('q'))).admitted).toBe(false);
      expect(lanes.stats.buyer_fair_cap).toBe(1);
      expect(lanes.cap).toBe(4);
      lanes.close();
    });

    it('still refuses when the raised slot goes to a warm waiter first', async () => {
      const lanes = new SellerLanes(4);
      const running = fill(lanes, 4);
      lanes.upstreamStatus(429);
      lanes.release(running[0]);
      lanes.release(running[1]);
      fill(lanes, 1, 'g');
      expect([lanes.cap, lanes.active]).toEqual([3, 3]);
      vi.advanceTimersByTime(13_000);
      const { order, watch } = watcher();
      watch('w1', waits(lanes.acquire(warm('w1'))));
      watch('w2', waits(lanes.acquire(warm('w2'))));
      waits(lanes.acquire(cold('q')));
      vi.advanceTimersByTime(2000);
      // The raised slot goes to w1; q's second cold waiter then fails buyer_fair_cap.
      expect(lanes.wouldRefuseCold('q')).toBe(true);
      expect(lanes.wouldRefuseCold('z')).toBe(false);
      expect(now(lanes.acquire(cold('q'))).admitted).toBe(false);
      await settle();
      expect(order).toEqual(['w1']);
      expect(lanes.stats.buyer_fair_cap).toBe(1);
      lanes.close();
    });
  });

  describe('cleanup', () => {
    it('frees a slot once when the same admission is released twice', async () => {
      const lanes = new SellerLanes(2);
      const [a, b] = fill(lanes, 2);
      const { order, watch } = watcher();
      watch('w1', waits(lanes.acquire(warm('w1'))));
      watch('w2', waits(lanes.acquire(warm('w2'))));
      lanes.release(a, 200);
      lanes.release(a, 200);
      await settle();
      expect(order).toEqual(['w1']);
      expect(lanes.active).toBe(2);
      expect(lanes.mu).toBeCloseTo(0.8 * 2000);
      lanes.release(b, 200);
      lanes.release(undefined);
      lanes.release({ admitted: false, refusal: 'cold_full', heldMs: 0 });
      await settle();
      expect(order).toEqual(['w1', 'w2']);
      lanes.close();
    });

    it('keeps the slots by buyer right after a double release: the buyer still holding one is served later', async () => {
      const lanes = new SellerLanes(3);
      const a1 = now(lanes.acquire(cold('a')));
      now(lanes.acquire(cold('a')));
      const x = now(lanes.acquire(cold('x')));
      lanes.release(a1, 200);
      lanes.release(a1, 200);
      now(lanes.acquire(cold('y')));
      const { order, watch } = watcher();
      // a still holds one slot, b none: b's warm waiter goes first though a's is older.
      watch('a', waits(lanes.acquire(warm('a'))));
      vi.advanceTimersByTime(10);
      watch('b', waits(lanes.acquire(warm('b'))));
      lanes.release(x, 200);
      await settle();
      expect(order).toEqual(['b']);
      lanes.close();
    });

    it('leaves no timer behind: admitted, timed-out, dropped and closed waiters', async () => {
      const lanes = new SellerLanes(1);
      const [slot] = fill(lanes, 1);
      const handedOver = waits(lanes.acquire(warm('w1')));
      lanes.release(slot, 200);
      expect(await handedOver).toMatchObject({ admitted: true });
      expect(vi.getTimerCount()).toBe(0);
      const timedOut = waits(lanes.acquire(warm('w2')));
      vi.advanceTimersByTime(5000);
      expect(await timedOut).toMatchObject({ admitted: false });
      expect(vi.getTimerCount()).toBe(0);
      const closed = waits(lanes.acquire(warm('w3')));
      lanes.close();
      expect(await closed).toMatchObject({ admitted: false, refusal: 'warm_full' });
      expect(vi.getTimerCount()).toBe(0);
      expect(lanes.queued).toBe(0);
    });
  });

  it('gives no slot once closed, also when one frees', async () => {
    const lanes = new SellerLanes(1);
    const [slot] = fill(lanes, 1);
    const waiting = waits(lanes.acquire(warm('w')));
    lanes.close();
    expect(await waiting).toMatchObject({ admitted: false });
    lanes.release(slot, 200);
    expect(now(lanes.acquire(cold('late')))).toMatchObject({ admitted: false, refusal: 'cold_full' });
    expect(lanes.wouldRefuseCold('late')).toBe(true);
    expect(lanes.active).toBe(0);
  });

  it('keeps arrival order among one buyer\'s cold waiters, whatever part of their prompts matched', async () => {
    const lanes = fastLanes(1);
    const [slot] = fill(lanes, 1);
    const { order, watch } = watcher();
    watch('first', waits(lanes.acquire(cold('a'))));
    watch('second', waits(lanes.acquire({ ...cold('a'), matchedTokens: 2100 })));
    lanes.release(slot, 200);
    await settle();
    expect(order).toEqual(['first']);
    lanes.close();
  });

  it('describes its limit and queues for the log line', () => {
    expect(new SellerLanes(2).describe()).toBe('cap=2/2 muMs=2000 wShare=0.50 active=0 warmQueue=0 coldQueue=0');
  });

  it('takes a whole announced limit of at least 1, and 1 for one that is not a finite number', () => {
    for (const [announced, expected] of [[Number.NaN, 1], [Number.POSITIVE_INFINITY, 1], [0, 1], [-3, 1], [3.7, 3]] as const) {
      const lanes = new SellerLanes(announced);
      expect(lanes.announced).toBe(expected);
      expect(lanes.cap).toBe(expected);
      expect(now(lanes.acquire(cold('a'))).admitted).toBe(true);
    }
  });

  it('reads ANTSEED_SELLER_LANES, and warns once about a value it does not know', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const value of ['on', '1', 'true', ' ON ']) expect(sellerLanesFromEnv({ ANTSEED_SELLER_LANES: value })).toBe(true);
    for (const value of [undefined, '', 'off', '0', 'false', 'OFF']) expect(sellerLanesFromEnv({ ANTSEED_SELLER_LANES: value })).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(sellerLanesFromEnv({ ANTSEED_SELLER_LANES: 'of' })).toBe(false);
    expect(sellerLanesFromEnv({ ANTSEED_SELLER_LANES: 'enabled' })).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toContain('"of"');
    warn.mockRestore();
  });

  describe('server-side conversation history', () => {
    it('returns null for prompts with previous_response_id or conversation, keeping distinct stored histories out of the warm lane', () => {
      const instructions = 'i'.repeat(12_000);
      const input = [{ role: 'user', content: 'short turn' }];
      expect(promptBoundaries({ model: 'm', instructions, input, previous_response_id: 'resp_1' })).toBeNull();
      expect(promptBoundaries({ model: 'm', instructions, input, conversation: 'conv_1' })).toBeNull();
      // Explicit null means no server-side chain and still classifies normally.
      const unchained = promptBoundaries({ model: 'm', instructions, input, previous_response_id: null, conversation: null });
      expect(unchained).not.toBeNull();
      const lanes = new SellerLanes(1);
      lanes.recordCompleted('a', promptBoundaries({ model: 'm', instructions, input, previous_response_id: 'resp_1' }));
      expect(lanes.classify('a', unchained).warm).toBe(false);
      lanes.recordCompleted('a', unchained);
      expect(lanes.classify('a', promptBoundaries({ model: 'm', instructions, input, previous_response_id: 'resp_2' })).warm).toBe(false);
    });
  });

  describe('service-scoped overload feedback', () => {
    it('does not cut shared cap or drop unrelated service waiters when a non-shared upstream fails', async () => {
      vi.useFakeTimers();
      try {
        const lanes = new SellerLanes(4);
        const slots = fill(lanes, 4);
        const coldA = waits(lanes.acquire({ ...cold('a'), service: 'model-a' }));
        const coldB = waits(lanes.acquire({ ...cold('b'), service: 'model-b' }));
        const warmA = waits(lanes.acquire({ ...warm('wa'), service: 'model-a' }));
        const warmB = waits(lanes.acquire({ ...warm('wb'), service: 'model-b' }));
        lanes.upstreamStatus(429, { service: 'model-a', sharedCapacity: false });
        expect(lanes.cap).toBe(4);
        expect(await coldA).toMatchObject({ admitted: false, refusal: 'cold_full' });
        // Second 429 on model-a within 3 s also drops model-a's warm waiter, leaving model-b's queues intact.
        vi.advanceTimersByTime(500);
        lanes.upstreamStatus(429, { service: 'model-a', sharedCapacity: false });
        expect(lanes.cap).toBe(4);
        expect(await warmA).toMatchObject({ admitted: false, refusal: 'warm_full' });
        expect(lanes.queued).toBe(2);
        lanes.release(slots[0], 200);
        lanes.release(slots[1], 200);
        expect(await warmB).toMatchObject({ admitted: true });
        expect(await coldB).toMatchObject({ admitted: true });
        lanes.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it('excludes service-blocked waiters from another service\'s global cold wait estimate and lets it take its freed slot', async () => {
      vi.useFakeTimers();
      try {
        const lanes = new SellerLanes(4);
        // Push mu up to ~2800ms via 2xx completions so pos=2 would exceed the 2400ms non-empty threshold.
        for (let i = 0; i < 6; i += 1) {
          const s = now(lanes.acquire(cold(`cal-${i}`)));
          vi.advanceTimersByTime(3000);
          lanes.release(s, 200);
        }
        expect(lanes.mu).toBeGreaterThan(2600);
        // Cap model-a at 2 (without touching global cap 4).
        lanes.upstreamStatus(429, { service: 'model-a', sharedCapacity: false });
        lanes.upstreamStatus(429, { service: 'model-a', sharedCapacity: false });
        expect(lanes.cap).toBe(4);
        expect(lanes.serviceCap('model-a')).toBe(2);

        // Fill all 4 global slots: 2 active model-a (at its cap) + 2 active model-b.
        const a1 = now(lanes.acquire({ ...cold('a1'), service: 'model-a' }));
        const a2 = now(lanes.acquire({ ...cold('a2'), service: 'model-a' }));
        const b1 = now(lanes.acquire({ ...cold('b1'), service: 'model-b' }));
        const b2 = now(lanes.acquire({ ...cold('b2'), service: 'model-b' }));
        expect([a1, a2, b1, b2].every((x) => x.admitted)).toBe(true);

        // model-a queues 1 cold waiter (blocked by model-a's cap of 2).
        const waitA = waits(lanes.acquire({ ...cold('aq'), service: 'model-a' }));
        expect(lanes.queued).toBe(1);

        // model-b must NOT treat model-a's service-blocked waiter as ahead of it in preflight or admission.
        expect(lanes.wouldRefuseCold('bq', 'model-b')).toBe(false);
        const waitB = waits(lanes.acquire({ ...cold('bq'), service: 'model-b' }));
        expect(lanes.queued).toBe(2);

        // Releasing a model-b slot hands it immediately to model-b (skipping still-capped model-a).
        lanes.release(b1, 200);
        expect(await waitB).toMatchObject({ admitted: true });
        expect(lanes.queued).toBe(1);
        lanes.release(a1, 200);
        expect(await waitA).toMatchObject({ admitted: true });
        lanes.release(a2, 200);
        lanes.release(b2, 200);
        lanes.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it('matches acquire when a service cap raise is due while global slots are full', async () => {
      vi.useFakeTimers();
      try {
        const lanes = new SellerLanes(10);
        // Push mu to ~4600ms so a service cap of 3 (slotMs=1533, coldStepMs=3066 > 3000) would refuse if full.
        for (let i = 0; i < 8; i += 1) {
          const s = now(lanes.acquire(cold(`cal-${i}`)));
          vi.advanceTimersByTime(5000);
          lanes.release(s, 200);
        }
        expect(lanes.mu).toBeGreaterThan(4400);
        // Cut model-a's per-service cap down to 2 (leaving global cap at 10).
        for (let i = 0; i < 6; i += 1) lanes.upstreamStatus(429, { service: 'model-a', sharedCapacity: false });
        expect(lanes.cap).toBe(10);
        expect(lanes.serviceCap('model-a')).toBe(2);

        // Fill all 10 global slots (2 model-a + 8 model-b) and enqueue 1 model-a cold waiter.
        const aSlots = [
          now(lanes.acquire({ ...cold('a1'), service: 'model-a' })),
          now(lanes.acquire({ ...cold('a2'), service: 'model-a' })),
        ];
        const bSlots = Array.from({ length: 8 }, (_, i) => now(lanes.acquire({ ...cold(`b${i}`), service: 'model-b' })));
        expect([...aSlots, ...bSlots].every((s) => s.admitted)).toBe(true);
        const aq = waits(lanes.acquire({ ...cold('aq'), service: 'model-a' }));
        expect(lanes.queued).toBe(1);

        // Advance 15 s so model-a is eligible to raise from 2 -> 3, while global slots remain 10/10 full
        // (so _fill drains 0 waiters and model-a stays at 2/3 active).
        vi.advanceTimersByTime(15_000);
        expect(lanes.wouldRefuseCold('buyer-2', 'model-a')).toBe(false);
        const a2 = lanes.acquire({ ...cold('buyer-2'), service: 'model-a' });
        expect(a2).toBeInstanceOf(Promise);
        lanes.close();
        await Promise.all([aq, a2]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('cancellation while queued', () => {
    it('removes a cancelled waiter immediately and frees its queue place without consuming a slot', async () => {
      vi.useFakeTimers();
      try {
        const lanes = new SellerLanes(1);
        const [slot] = fill(lanes, 1);
        const aborted = new AbortController();
        aborted.abort();
        expect(lanes.acquire(cold('already-gone'), aborted.signal)).toMatchObject({ admitted: false, cancelled: true });

        const ac = new AbortController();
        const queuedCancelled = waits(lanes.acquire(warm('gone'), ac.signal));
        const queuedLive = waits(lanes.acquire(warm('live')));
        expect(lanes.queued).toBe(2);
        ac.abort();
        expect(await queuedCancelled).toMatchObject({ admitted: false, cancelled: true });
        expect(lanes.queued).toBe(1);
        lanes.release(slot, 200);
        expect(await queuedLive).toMatchObject({ admitted: true });
        expect(vi.getTimerCount()).toBe(0);
        lanes.close();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
