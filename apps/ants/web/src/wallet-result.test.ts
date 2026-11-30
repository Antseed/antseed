import { describe, expect, it, vi } from 'vitest';
import { WalletResultDelivery } from './wallet-result';

describe('automatic wallet result delivery', () => {
  it.each([{ id: 'request-1', hash: '0xabc' }, { id: 'request-1', error: 'User rejected the request.' }])('retries the same result after a reporting failure: %j', async result => {
    const send = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValue(undefined);
    const delivery = new WalletResultDelivery(send);
    delivery.enqueue(result);
    await delivery.deliver(result.id);
    await delivery.deliver(result.id);
    await delivery.deliver(result.id);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls).toEqual([[result], [result]]);
  });

  it('does not duplicate a result while acknowledgment is in flight', async () => {
    let finish!: () => void;
    const send = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const delivery = new WalletResultDelivery(send);
    delivery.enqueue({ id: 'request-1', hash: '0xabc' });
    const first = delivery.deliver('request-1');
    await delivery.deliver('request-1');
    expect(send).toHaveBeenCalledOnce();
    finish();
    await first;
    await delivery.deliver('request-1');
    expect(send).toHaveBeenCalledOnce();
  });

  it('does not lose a broadcast hash to a stale poll or replace it with an error', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const delivery = new WalletResultDelivery(send);
    delivery.enqueue({ id: 'request-1', hash: '0xabc' });
    delivery.enqueue({ id: 'request-1', error: 'Cancelled' });
    await delivery.deliver(null);
    await delivery.deliver('request-2');
    expect(send).not.toHaveBeenCalled();
    await delivery.deliver('request-1');
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith({ id: 'request-1', hash: '0xabc' });
  });

  it('keeps retrying a cancelled request\'s hash while no request is active', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValue(undefined);
    const delivery = new WalletResultDelivery(send);
    delivery.markCancelled('request-1', 0);
    delivery.enqueue({ id: 'request-1', hash: '0xabc' });
    expect(await delivery.deliver('request-1')).toBe(false);
    // The poll now reports no active request; the late hash is still delivered.
    await delivery.deliver(null);
    expect(delivery.hasCancelledResults).toBe(true);
    expect(await delivery.deliverCancelled(1_000)).toEqual([{ id: 'request-1', hash: '0xabc' }]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(delivery.hasCancelledResults).toBe(false);
  });

  it('stops retrying a cancelled result the server refused or that is too old', async () => {
    const refused = Object.assign(new Error('This wallet request is no longer active.'), { status: 400 });
    const send = vi.fn(async (result: { id: string }) => { throw result.id === 'refused' ? refused : new Error('Offline'); });
    const delivery = new WalletResultDelivery(send, 60_000);
    delivery.markCancelled('refused', 0);
    delivery.enqueue({ id: 'refused', hash: '0xabc' });
    delivery.markCancelled('stale', 0);
    delivery.enqueue({ id: 'stale', hash: '0xdef' });
    await delivery.deliverCancelled(1_000);
    send.mockClear();
    await delivery.deliverCancelled(120_000);
    expect(send).not.toHaveBeenCalled();
    expect(delivery.hasCancelledResults).toBe(false);
  });
});
