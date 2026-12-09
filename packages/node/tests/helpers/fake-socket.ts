import { EventEmitter } from 'node:events';

/**
 * A TCP socket that keeps `socket.writableLength` bytes unsent, as the test
 * sets it; writes only add to `socket.written`.
 */
export function fakeSocket(writableLength = 0) {
  const socket = Object.assign(new EventEmitter(), {
    writableLength,
    writable: true,
    destroyed: false,
    written: 0,
    setKeepAlive: () => {},
    write(data: Uint8Array) { socket.written += data.length; return true; },
    end: () => {},
    destroy: () => { socket.destroyed = true; },
    removeAllListeners: () => socket,
  });
  return socket;
}
