/**
 * On Windows, a tool installed only inside WSL isn't seen until the first
 * connect looks for it there, so Connect stays on offer for a tool that seems
 * missing. Connecting reports clearly if it isn't anywhere.
 */
export function offersConnectAnyway(platform: string | undefined): boolean {
  return platform === 'win32';
}

/**
 * What a card showing an error offers. An app that isn't connected gets
 * Connect. One that is (a reconnect that couldn't load its models, a connect
 * that failed partway) still has the gateway in its config: Retry runs the
 * connect again, and Disconnect takes it out.
 */
export function errorCardActions(connected: boolean): ReadonlyArray<'connect' | 'retry' | 'disconnect'> {
  return connected ? ['retry', 'disconnect'] : ['connect'];
}
