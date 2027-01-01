import type { StopReason } from '@mariozechner/pi-ai';

/**
 * A reply that ends at its output limit (`stopReason: 'length'`) can end in the
 * middle of a tool call. pi parses the call's unfinished arguments and runs it,
 * so a write would save a truncated file and report success. The guard
 * remembers how the latest assistant reply ended and blocks the tool calls of
 * one that was cut, telling the model why so it can redo the work in smaller
 * steps.
 */
export function cutReplyGuard() {
  /** The limit the latest reply was cut at. */
  let cutAt: number | undefined;
  return {
    /** How each assistant reply ended (its `message_end`), and the most tokens it could take. */
    replyEnded(stopReason: StopReason, maxTokens: number): void {
      cutAt = stopReason === 'length' ? maxTokens : undefined;
    },
    /** A `tool_call` result: blocks it when the reply it came from was cut. */
    toolCall(): { block: true; reason: string } | undefined {
      if (cutAt === undefined) return undefined;
      return {
        block: true,
        reason: `Not run: the reply reached its output limit (${cutAt} tokens) before this tool call was complete, `
          + 'so its arguments are cut off. Do the work in smaller steps, for example write a large file in several parts.',
      };
    },
  };
}
