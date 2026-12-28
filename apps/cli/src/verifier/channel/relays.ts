import { Worker } from 'node:worker_threads'
import { POST_KIND, type NostrEvent } from './nostr.js'

/** How long one relay may take, connecting included. */
export const RELAY_TIMEOUT_MS = 10_000
/** Most posts by unknown authors taken from one relay in one read. */
const DISCOVER_LIMIT = 200
/** Longest relay message read: a post is about 45 KB, or 65 KB with the most auditors. */
const MAX_MESSAGE_CHARS = 100_000

export interface RelayResult {
  relay: string
  /** Why the relay did not take the post or answer in full, or null when it did. */
  error: string | null
}

/** Sends the event to every relay at once. Never throws: a relay that fails is named in its result. */
export async function publishToRelays(relays: readonly string[], event: NostrEvent, timeoutMs = RELAY_TIMEOUT_MS): Promise<RelayResult[]> {
  return Promise.all(relays.map((relay) => converse(relay, ['EVENT', event], timeoutMs, (message) => {
    if (message[0] !== 'OK' || message[1] !== event.id) return false
    if (message[2] !== true) throw new Error(`refused the post: ${String(message[3] ?? '').slice(0, 200)}`)
    return true
  })))
}

/**
 * Every event the relays hold under `tag`, unchecked. Never throws: what a relay sent before it failed still counts.
 * Posts by `authors` are asked for by name, so that strangers posting under the tag cannot crowd them out;
 * `discover` also asks for anyone's, to find auditors whose key is not known yet.
 */
export async function readFromRelays(
  relays: readonly string[],
  query: { tag: string; authors: readonly string[]; discover: boolean },
  timeoutMs = RELAY_TIMEOUT_MS,
): Promise<{ events: unknown[]; relays: RelayResult[] }> {
  const posts = { kinds: [POST_KIND], '#d': [query.tag] }
  const filters = [
    ...(query.authors.length > 0 ? [{ ...posts, authors: query.authors }] : []),
    ...(query.discover ? [{ ...posts, limit: DISCOVER_LIMIT }] : []),
  ]
  // An honest relay has one post per author. Each one costs a signature check, so a relay cannot send any number.
  const maxEvents = query.authors.length + DISCOVER_LIMIT
  const events: unknown[] = []
  const results = await Promise.all(relays.map((relay) => {
    let received = 0
    return converse(relay, ['REQ', 'posts', ...filters], timeoutMs, (message) => {
      if (message[1] !== 'posts') return false
      if (message[0] === 'CLOSED') throw new Error(`refused the read: ${String(message[2] ?? '').slice(0, 200)}`)
      if (message[0] === 'EVENT') {
        received += 1
        if (received > maxEvents) throw new Error(`sent more than ${maxEvents} events`)
        events.push(message[2])
      }
      return message[0] === 'EOSE'
    })
  }))
  return { events, relays: results }
}

/**
 * Holds the connection in a thread of its own. Node's WebSocket cannot be cut off: after `close()` it keeps receiving
 * until the relay answers, which a hostile one never does. Ending the thread ends the connection.
 */
const CONNECTION_THREAD = `
  const { parentPort, workerData } = require('node:worker_threads')
  const socket = new WebSocket(workerData.relay)
  const fail = (error) => parentPort.postMessage({ error })
  socket.addEventListener('open', () => socket.send(workerData.request))
  socket.addEventListener('error', () => fail('could not connect'))
  socket.addEventListener('close', () => fail('closed the connection'))
  socket.addEventListener('message', ({ data }) => {
    if (typeof data === 'string' && data.length <= workerData.maxChars) parentPort.postMessage({ data })
  })
`

/** Sends one message to a relay and hands `onMessage` its answers until that returns true, throws, or time is up. */
function converse(relay: string, request: unknown[], timeoutMs: number, onMessage: (message: unknown[]) => boolean): Promise<RelayResult> {
  return new Promise((resolve) => {
    const thread = new Worker(CONNECTION_THREAD, {
      eval: true, workerData: { relay, request: JSON.stringify(request), maxChars: MAX_MESSAGE_CHARS },
    })
    let done = false
    const finish = (error: string | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      void thread.terminate().then(() => resolve({ relay, error }))
    }
    const timer = setTimeout(() => finish(`no answer within ${timeoutMs} ms`), timeoutMs)
    thread.on('error', (error) => finish((error as Error).message))
    thread.on('message', ({ data, error }: { data?: string; error?: string }) => {
      if (done) return
      if (data === undefined) return finish(error ?? null)
      let message: unknown
      try {
        message = JSON.parse(data)
      } catch {
        return
      }
      try {
        if (Array.isArray(message) && onMessage(message)) finish(null)
      } catch (error) {
        finish((error as Error).message)
      }
    })
  })
}
