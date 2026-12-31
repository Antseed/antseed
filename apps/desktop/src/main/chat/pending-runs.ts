/**
 * Chat runs still in preflight (privacy gate, gateway, model and session
 * setup), before they become an ActiveRun with a session to abort. Each is
 * registered before its first await, so a Stop that arrives during preflight
 * cancels it and the prompt never goes out.
 */
export class PendingRuns {
  private readonly runs = new Map<string, AbortController>();
  /** Every run that can still send or save something, also one that was stopped or replaced. */
  private readonly unfinished = new Set<{ conversationId: string; ended: Promise<void> }>();

  /** Starts a run for the conversation, cancelling one already pending there. */
  begin(conversationId: string): { signal: AbortSignal; end: () => void } {
    this.runs.get(conversationId)?.abort();
    const controller = new AbortController();
    this.runs.set(conversationId, controller);
    let finish = (): void => {};
    const run = { conversationId, ended: new Promise<void>((resolve) => { finish = resolve; }) };
    this.unfinished.add(run);
    return {
      signal: controller.signal,
      end: () => {
        if (this.runs.get(conversationId) === controller) this.runs.delete(conversationId);
        this.unfinished.delete(run);
        finish();
      },
    };
  }

  has(conversationId: string): boolean {
    return this.runs.has(conversationId);
  }

  /** Cancels the conversation's pending run, or every pending run without an id. */
  abort(conversationId?: string): void {
    const controllers = conversationId
      ? [this.runs.get(conversationId)].filter((run): run is AbortController => Boolean(run))
      : Array.from(this.runs.values());
    for (const controller of controllers) controller.abort();
  }

  /** Resolves once every run the conversation has now can no longer send or save anything. */
  async ended(conversationId: string): Promise<void> {
    await Promise.all([...this.unfinished].filter((run) => run.conversationId === conversationId).map((run) => run.ended));
  }
}

/**
 * Makes a run the conversation's active run unless it was stopped during
 * setup. A stopped run that registered anyway could take the place of a newer
 * run on the same chat, and its cleanup would then drop that run's entry and
 * cancel its tool approvals.
 */
export function registerActiveRun<Run extends { conversationId: string }>(
  runs: Map<string, Run>,
  run: Run,
  signal: AbortSignal,
): boolean {
  if (signal.aborted) return false;
  runs.set(run.conversationId, run);
  return true;
}
