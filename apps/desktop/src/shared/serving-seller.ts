/** The seller that answered the chat's latest reply, if the reply recorded one: the one Auto asks for again. */
export function lastServingSeller(messages: ReadonlyArray<{ role?: unknown; content?: unknown; meta?: unknown }>): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== 'assistant') continue;
    const peerId = (message.meta as { peerId?: unknown } | null | undefined)?.peerId;
    if (typeof peerId === 'string' && peerId.trim()) return peerId.trim();
  }
  return null;
}
