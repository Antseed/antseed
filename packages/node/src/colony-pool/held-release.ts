import type { AbstractSigner } from 'ethers';
import { NotPoolOperatorError, type ColonyPoolClient, type PoolTailAuth } from '../payments/evm/colony-pool-client.js';

/** Waited past a hold's release time, so the chain's clock has passed it too. */
export const HELD_RELEASE_MARGIN_MS = 60_000;

export type HeldReleaseClient = Pick<
  ColonyPoolClient,
  'heldUnattributedFrom' | 'heldClaimableUntil' | 'attributeHeldWouldPay' | 'attributeHeldFrom' | 'releaseHeldFrom'
>;

/**
 * The pool contract that holds an ended channel's funds: the seller address
 * the channel was reserved for (`channelSeller`, stored with it), not the
 * seller contract configured now, which may have been replaced since. The
 * configured one only for a channel stored without its seller. null when the
 * channel was this node's own (no pool contract, so nothing held).
 */
export function endedChannelPool(channelSeller: string | null | undefined, configuredPool: string, ownAddress: string): string | null {
  const pool = channelSeller ? `0x${channelSeller.replace(/^0x/i, '')}` : configuredPool;
  return pool.toLowerCase() === ownAddress.toLowerCase() ? null : pool;
}

/**
 * The colony pool that holds what a channel settled, decided as the channel
 * ends and kept with its notice, so a seller restarted without its pool's
 * provider or configuration still settles it: the pool the channel was
 * reserved for (endedChannelPool) when a colony pool served the channel,
 * because this seller runs one with a pool contract (`servesColony` and
 * `configuredPool`) or workers answered on it (`channelWorkers`). null
 * otherwise: another kind of seller contract is never read as a pool.
 */
export function endedColonyPool(
  channelSeller: string | null | undefined,
  served: { servesColony: boolean; channelWorkers: number },
  configuredPool: string | undefined,
  ownAddress: string,
): string | null {
  if (!(served.servesColony && configuredPool) && served.channelWorkers === 0) return null;
  return endedChannelPool(channelSeller, configuredPool ?? ownAddress, ownAddress);
}

/**
 * Settle what a colony pool still holds for a channel that ended, under the
 * Channels contract it was on. First the seller's latest buyer-signed auth
 * pays its worker tail from the hold (`attributeHeld`), when that credits a
 * worker more than the settlement did: the seller may have closed at the
 * reserve ceiling or on an older auth, or never closed at all. Only the
 * pool's operators may send that, so `signer` is the seller's operator key,
 * and `latestAuth` is the auth its worker admission accepted. Then the rest
 * goes to the remainder recipient (`releaseHeld`) once the held claim window
 * has passed; a channel that ended without the pool's close starts that
 * window with its first release. The window's end only makes the rest
 * releasable: until a release goes through, a tail can still be paid. Each step is simulated before it is sent, so
 * a step with nothing to do costs a read, not a transaction.
 *
 * Returns when to call again (ms since the epoch) while the window is open,
 * or null once nothing is held.
 */
export async function settleEndedChannelHeld(
  client: HeldReleaseClient,
  signer: AbstractSigner,
  channelsAddress: string,
  channelId: string,
  latestAuth: PoolTailAuth | null,
  log: (line: string) => void,
): Promise<number | null> {
  const nothingHeld = async (): Promise<boolean> => (await client.heldUnattributedFrom(channelsAddress, channelId)).gross === 0n;
  if (await nothingHeld()) return null;
  const channel = `${channelId.slice(0, 18)}...`;
  if (latestAuth) {
    try {
      if (await client.attributeHeldWouldPay(await signer.getAddress(), channelsAddress, channelId, latestAuth)) {
        const hash = await client.attributeHeldFrom(signer, channelsAddress, channelId, latestAuth);
        log(`Paid the worker tail of the buyer's latest auth on colony pool channel ${channel} from what it held (tx ${hash.slice(0, 12)}...)`);
        if (await nothingHeld()) return null;
      }
    } catch (err) {
      if (!(err instanceof NotPoolOperatorError)) throw err;
      // Only the pool's owner can make this key an operator again; the rest is
      // still released once the window passed, as for a tail that pays nothing.
      log(`Cannot pay the worker tail on colony pool channel ${channel} from what it held: ${err.sender} is not an operator of the pool`);
    }
  }
  const claimableUntil = await client.heldClaimableUntil(channelsAddress, channelId);
  if (claimableUntil !== null) return Number(claimableUntil) * 1000 + HELD_RELEASE_MARGIN_MS;
  const hash = await client.releaseHeldFrom(signer, channelsAddress, channelId);
  if (await nothingHeld()) {
    log(`Released what colony pool channel ${channel} held unattributed (tx ${hash.slice(0, 12)}...)`);
    return null;
  }
  // That release started the claim window.
  const releaseAt = await client.heldClaimableUntil(channelsAddress, channelId);
  if (releaseAt === null) throw new Error(`colony pool channel ${channel} still holds USDC after a release`);
  log(`Colony pool channel ${channel} holds USDC the pool's operator can pay worker tails from until it is released, which anyone may do from ${new Date(Number(releaseAt) * 1000).toISOString()} (tx ${hash.slice(0, 12)}...)`);
  return Number(releaseAt) * 1000 + HELD_RELEASE_MARGIN_MS;
}
