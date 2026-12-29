import { Socket } from 'node:net'

type SetTypeOfService = (this: Socket, tos: number) => Socket

/**
 * Node's `fetch` sets a socket's type of service before each request it writes. On macOS that throws EINVAL when the
 * connection died while the computer slept, from a timer of `fetch` itself where nobody can catch it, and the process
 * ends. The dead socket is closed instead, so that only the request on it fails, like on any lost connection.
 */
export function closeDeadSockets(prototype: { setTypeOfService?: SetTypeOfService } = Socket.prototype as { setTypeOfService?: SetTypeOfService }): void {
  const original = prototype.setTypeOfService
  if (!original) return
  prototype.setTypeOfService = function (tos) {
    try {
      return original.call(this, tos)
    } catch (error) {
      this.destroy(error as Error)
      return this
    }
  }
}
