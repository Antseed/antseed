import type { SessionManager } from '@mariozechner/pi-coding-agent';

const TURN_TAKEN_BACK_ENTRY = 'antseed-turn-taken-back';

/**
 * Takes the chat back to `leafId` (null: to its start), so what was added since is in no later
 * request's history. A session file only grows and reopens at its last entry, so an entry that
 * carries nothing marks the place.
 */
export function takeBackTurn(session: Pick<SessionManager, 'branch' | 'resetLeaf' | 'appendCustomEntry'>, leafId: string | null): void {
  if (leafId === null) session.resetLeaf();
  else session.branch(leafId);
  session.appendCustomEntry(TURN_TAKEN_BACK_ENTRY);
}
