/**
 * A reply that ends at its output limit (`stopReason: 'length'`) can end in the
 * middle of a tool call. pi parses the call's unfinished arguments and runs it,
 * so a write would save a truncated file and report success. The guard
 * remembers how the latest assistant reply ended and blocks the tool calls of
 * one that was cut, telling the model why so it can redo the work in smaller
 * steps. `outputLimit` gives the run's output limit, named in the reason.
 */
export function cutReplyGuard(outputLimit: () => number) {
  let cut = false;
  return {
    /** Every `message_end`; only an assistant reply changes the guard. */
    messageEnded(message: { role?: string; stopReason?: string }): void {
      if (message.role === 'assistant') cut = message.stopReason === 'length';
    },
    /** A `tool_call` result: blocks it when the reply it came from was cut. */
    toolCall(): { block: true; reason: string } | undefined {
      if (!cut) return undefined;
      return {
        block: true,
        reason: 'Not run: the reply ended before this tool call was complete, so its arguments are cut off '
          + `(a reply stops at its output limit of ${outputLimit()} tokens, or when its stream breaks off). `
          + 'Do the work in smaller steps, for example write a large file in several parts.',
      };
    },
  };
}
