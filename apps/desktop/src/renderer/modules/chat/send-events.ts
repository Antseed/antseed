/**
 * Whether a run's done or error event belongs to a send that a newer one has
 * replaced. `latest` is the last send the chat started, over or not; `sendId`
 * the send the event's run served (absent from older main processes, whose
 * events are always taken). After Stop the latest send is still the stopped
 * one, so the event ends it.
 */
export function staleStreamEvent(latest: number | undefined, sendId: number | undefined): boolean {
  return sendId !== undefined && latest !== undefined && latest !== sendId;
}

/**
 * Whether an event of a run's reply (start, block, delta, tool, reply meta)
 * belongs to a send that no longer holds the chat. Stricter than
 * `staleStreamEvent`: after Stop nothing owns the chat and the stopped reply
 * was already kept, so the stopped run's late output goes nowhere either.
 * Events without a `sendId` (older main processes) are always taken.
 */
export function staleReplyEvent(owner: number | undefined, sendId: number | undefined): boolean {
  return sendId !== undefined && owner !== sendId;
}
