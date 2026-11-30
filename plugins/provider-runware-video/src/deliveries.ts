/**
 * The seller charges a delivered video after its retrieve returns. A job stays held this long after its video was sent,
 * so a retry past the deadline can't close the payment channel while that charge runs.
 */
export const DELIVERY_SETTLE_MS = 60_000;

/** One retrieve's hold on its job: whether other retrieves are delivering it, and the release once this one is done. */
export interface DeliveryHold {
  othersDelivering(taskUUID: string): boolean;
  claim(taskUUID: string): void;
  /**
   * Only a video sent in full is charged, after its retrieve returns, so its job stays held while that charge settles.
   * Released once: a retrieve that knows it won't deliver lets go before asking whether others are delivering.
   */
  release(delivered: boolean): void;
}

/**
 * A provider's retrieves past the deadline check and not yet done (polling, or streaming the video), by task UUID: a job
 * one of them is delivering must not end, since FAILED would close the payment channel its charge needs.
 */
export function deliveryTracker(): { hold(): DeliveryHold } {
  const deliveries = new Map<string, number>();
  return {
    hold() {
      /** The job this retrieve holds, until it lets go. */
      let claimed: string | undefined;
      return {
        othersDelivering: (taskUUID) => (deliveries.get(taskUUID) ?? 0) > (claimed === taskUUID ? 1 : 0),
        claim: (taskUUID) => {
          claimed = taskUUID;
          deliveries.set(taskUUID, (deliveries.get(taskUUID) ?? 0) + 1);
        },
        // A busy, refused or cut-off download lets go at once.
        release: (delivered) => {
          const taskUUID = claimed;
          if (!taskUUID) return;
          claimed = undefined;
          const drop = () => {
            const left = (deliveries.get(taskUUID) ?? 1) - 1;
            if (left > 0) deliveries.set(taskUUID, left);
            else deliveries.delete(taskUUID);
          };
          if (delivered) setTimeout(drop, DELIVERY_SETTLE_MS).unref?.();
          else drop();
        },
      };
    },
  };
}
