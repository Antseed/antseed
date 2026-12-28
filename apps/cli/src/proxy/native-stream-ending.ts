/**
 * Whether the client of a native (untranslated) SSE stream got the whole answer.
 *
 * One rule: an answer is whole once its protocol's own end has come for all of it. A stream in a format this does
 * not know can end after any event, but not inside one. Only what a client reads counts: whole events, up to
 * `[DONE]`. `SseStreamTracker` still says what was in the stream, and judges the streams that are translated.
 */
import { extractImageRequestFacts, extractRequestBodyFields, isStreamError, isStreamErrorType, SseLineScanner } from '@antseed/api-adapter'
import { isSseContentType, type SseStreamSummary } from './response-quality.js'

type Json = Record<string, unknown>

/**
 * `whole`; `short`: what came is whole, but it is fewer answers than were asked for; `failed`: it says so itself;
 * `cut`: it does not; `unknown`: no way to tell.
 */
export type NativeEnding = 'whole' | 'short' | 'failed' | 'cut' | 'unknown'

/** The most of one event, or of a reply that is no SSE stream, that is kept: more than a large image takes. */
const MAX_CHARS = 64 * 1024 * 1024
/** The most of it that is parsed, its long strings left out: more would hold up the proxy. */
const MAX_JSON_CHARS = 4 * 1024 * 1024
/** A longer string is an image or text: that it is there is all that matters. */
const MAX_STRING_CHARS = 1024
/** `delta` and `partial_*` events come before an image, a group of images, a speech or a transcript is finished. */
const MEDIA_EVENT = /^(?:image_generation|image_edit|speech\.audio|transcript\.text)\.(?:(completed|done)|delta|segment|partial_\w+)$/

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const hasAny = (value: unknown): boolean => (typeof value === 'string' || Array.isArray(value)) && value.length > 0
/** Some sellers put an empty reason, or the word `null`, on every chunk but the last. */
const isReason = (value: unknown): boolean => typeof value === 'string' && value !== '' && value !== 'null'
/** Sellers write an error as an object, a text, a number, a list or `true`. */
const isError = (event: unknown): boolean => isObject(event) && (isStreamError(event) || (Array.isArray(event['error']) ? event['error'].length > 0 : Boolean(event['error'])))
/** One failed image of a group is no failed stream. */
const isFailure = (event: unknown, name = ''): boolean => [event].flat().some((value) => isError(value) && !String((value as Json)['type'] ?? (value === event ? name : '')).endsWith('.partial_failed'))
const isKnownType = (name: string): boolean => PROTOCOL.test(`"type":"${name}"`)
const startsAsJson = (text: string): boolean => text.startsWith('{') || text.startsWith('[')
/** The JSON object or list that `text` is; undefined if it is none. */
const parse = (text: string): unknown => {
  try {
    return startsAsJson(text) ? JSON.parse(text) : undefined
  } catch {
    return undefined
  }
}
/** Whole lines of JSON with their long strings left out, and how many objects and lists they leave open: more than none if the rest is missing. */
function shorten(json: string): { text: string; open: number } {
  let [text, taken, open] = ['', 0, 0]
  for (let i = 0; i < json.length; i += 1) {
    const char = json[i]
    if (char === '{' || char === '[') open += 1
    else if (char === '}' || char === ']') open -= 1
    else if (char === '"') {
      // To its closing quote, or to the end if it was cut off. Both quotes stay, so whole JSON is still JSON.
      const start = i + 1
      for (i = start; i < json.length && json[i] !== '"'; i += 1) if (json[i] === '\\') i += 1
      if (i - start <= MAX_STRING_CHARS) continue
      text += `${json.slice(taken, start)}…`
      taken = i
    }
  }
  return { text: text + json.slice(taken), open }
}
/** The data of an event of a known protocol, though it is no JSON. */
const PROTOCOL = /"choices"\s*:|"object"\s*:\s*"response"|"type"\s*:\s*"(?:message|content_block|response\.|image_|speech\.|transcript\.)/
/** JSON that says nothing. */
const OTHER_JSON = /^(?:null|true|false|-?\d[\d.]*|"[^]*")$/

/** What a chat choice holds of the answer itself. */
const ANSWER_FIELDS = ['content', 'text', 'reasoning_content', 'reasoning', 'refusal', 'tool_calls', 'function_call']
/** One of them with something in it, in JSON that was cut off. */
const ANSWER_FIELD = new RegExp(`"(?:${ANSWER_FIELDS.join('|')})"\\s*:\\s*(?:"[^"]|[[{]\\s*[^\\s\\]}])`)
const showsAnswer = (text: string): boolean => text.includes('"choices"') && ANSWER_FIELD.test(text.slice(text.indexOf('"choices"')))
const IMAGE_FIELD = /"b64_json"\s*:\s*"[^"]|"type"\s*:\s*"image_(?:generation|edit)\./

/** Such as `application/json` or `application/problem+json`, but not lines of JSON: `x-ndjson` or `stream+json`. */
function isJsonContentType(contentType: string | undefined): boolean {
  return /(?:\/|(?<!stream)\+)json\s*(?:;|$)/i.test(contentType ?? '')
}

export class NativeStreamEnding {
  private readonly decoder = new TextDecoder()
  private readonly lines = new SseLineScanner()
  /** What came before it is clear how the reply starts. */
  private start: string | null = ''
  /** Its lines are read as those of an SSE stream. */
  private isStream = false
  /** All of a reply that starts like JSON: some sellers send that with the wrong content type or none. */
  private body: string | null = null

  // The event being read: its current line, the lines of its data, its name, and how long it is.
  private line = ''
  private data: string[] = []
  /** The name right before each line of its data. The last one counts for the whole event, but none replaces an error's. */
  private names: string[] = []
  private size = 0
  /** How many objects and lists its data leaves open. */
  private open = 0

  private sawEvent = false
  private done = false
  private failed = false
  /** Of a protocol whose end is known. */
  private known = false
  /** Of Anthropic or Responses: `[DONE]` does not end those. */
  private ownEnd = false
  /** An event was too long to read: it may have been the end. */
  private unread = false
  /** The end of the whole answer came, as for Anthropic, Responses and a group of images. */
  private ended = false
  /** Of each chat choice. `perhaps`: some sellers put a reason on every chunk, so one that comes with more text is not sure to be the last. */
  private readonly choices = new Map<unknown, 'open' | 'perhaps' | 'finished'>()
  private mediaFinished = 0
  /** The type of its last event, if that did not finish what it is of. */
  private openMedia = ''
  /** How many images of a group came, and with the failed ones: as `partial_succeeded` or `partial_failed`, and `completed` once after them all. */
  private groupImages = 0
  private groupShown = 0
  /** An event that no client can read came before the end: events that only a line break separates, or one whose type a later name replaced. */
  private lost = false
  /** An event that was cut off, or may have been, had more of the answer in it. */
  private moreCame = false
  /** Text came in place of an event, such as an error, and no event after it. */
  private strayText = false

  private readonly sse: boolean
  /** Only a stream labeled as SSE or JSON can carry the failure trailer. */
  readonly hasTrailer: boolean

  /** `answers`: how many images or chat choices the request asked for, read only when that matters. */
  constructor(private readonly answers: () => number, private readonly contentType = 'text/event-stream') {
    this.sse = isSseContentType(contentType)
    this.hasTrailer = this.sse || isJsonContentType(contentType)
  }

  feed(chunk: Uint8Array): void {
    this.feedText(this.decoder.decode(chunk, { stream: true }), false)
  }

  /**
   * Ends the stream: `broke` when its connection was lost. `needsBlankLine`: its last event is whole, but a client
   * drops it unless a blank line follows.
   */
  finish(broke: boolean): { ending: NativeEnding; needsBlankLine: boolean } {
    this.feedText(this.decoder.decode(), true)
    const cutLine = this.line.trim() !== '' && ['data:', 'event:'].some((field) => field.startsWith(this.line.trimEnd()))
    if (!cutLine) this.endLine()
    const last = this.done ? null : this.endEvent(true)
    // With another content type it may be a text about a stream, unless it had an event of a known protocol, or an error.
    const isStream = this.sse ? this.body === null || this.sawEvent : this.known || this.done || this.failed || this.moreCame
    if (!isStream) return { ending: this.bodyEnding(broke), needsBlankLine: false }
    return { ending: this.ending(broke, cutLine || last === 'cut'), needsBlankLine: last === 'whole' }
  }

  /** Of a reply that is no SSE stream, only JSON shows whether it is whole. Lines of JSON or a sound can begin like it. */
  private bodyEnding(broke: boolean): NativeEnding {
    if (this.body !== null && this.body.length >= MAX_CHARS) return broke ? 'cut' : 'unknown'
    const { text, open } = shorten(this.body ?? '')
    const json = open > 0 || text.length > MAX_JSON_CHARS ? undefined : parse(text)
    if ([json].flat().some(isError)) return this.hasTrailer ? 'failed' : 'cut'
    if (!broke) return json === undefined && this.hasTrailer && open > 0 ? 'cut' : 'unknown'
    return json !== undefined && (this.hasTrailer || /^text\//i.test(this.contentType)) ? 'whole' : 'cut'
  }

  /** How many answers have finished: none if one that came has not. */
  private finished(): number {
    if (this.openMedia !== '' || this.moreCame || [...this.choices.values()].includes('open')) return 0
    return this.choices.size || this.mediaFinished
  }

  private ending(broke: boolean, cutInside: boolean): NativeEnding {
    if (this.failed || this.lost) return this.failed && this.hasTrailer ? 'failed' : 'cut'
    const finished = this.finished()
    // `[DONE]` is enough, but not after a preview, a group with no image, a part of the answer that was cut off, or, in a known format, a text.
    const doneIsEnd = !this.moreCame && !this.ownEnd && !this.openMedia.endsWith('.partial_image') && (this.groupShown === 0 || this.groupImages > 0) && !(this.strayText && this.known)
    if (this.ended || finished > 0 || (this.done && doneIsEnd)) {
      // The seller says that this is all. A group counts its images, and the failed ones too.
      const came = this.choices.size || this.groupShown || this.mediaFinished
      if (this.ended || this.done) return came > 0 && came < this.answers() && !this.unread ? 'short' : 'whole'
      if (!(broke || cutInside)) return finished >= this.answers() ? 'whole' : this.unread ? 'unknown' : 'short'
      if (finished >= this.answers() && ![...this.choices.values()].includes('perhaps')) return 'whole'
    }
    return broke || cutInside || (this.known && !this.unread) ? 'cut' : 'unknown'
  }

  private feedText(text: string, isLast: boolean): void {
    if (this.start !== null) {
      text = this.start = (this.start + text).trimStart()
      if (text.length < 'event:'.length && !isLast) return
      this.start = null
      if (startsAsJson(text)) this.body = ''
      this.isStream = this.sse || /^(?:data|event|id|retry)?:/.test(text)
    }
    if (this.body !== null && this.body.length < MAX_CHARS) this.body += text
    // A client stops reading at `[DONE]`.
    if (!this.isStream || this.done) return
    this.lines.push(text, (start, end, endsLine) => {
      if (this.done) return
      this.size += end - start
      if (this.size <= MAX_CHARS) this.line += text.slice(start, end)
      if (!endsLine) return
      if (this.line === '') this.endEvent()
      else this.endLine()
    })
  }

  private endLine(): void {
    const { line } = this
    this.line = ''
    const isName = line.startsWith('event:')
    if (!isName && !line.startsWith('data:')) return
    this.sawEvent = true
    const value = line.slice(line.indexOf(':') + 1).trim()
    if (isName && !isStreamErrorType(this.names[this.data.length])) this.names[this.data.length] = value
    if (isName || value === '') return
    const { text, open } = this.open > 0 || startsAsJson(value) ? shorten(value) : { text: value, open: 0 }
    this.open += open
    this.data.push(text)
  }

  /** Reads the event that ends here, and says whether a client can if the stream ends here too: null if there is none, or it is no JSON. */
  private endEvent(isLast = false): 'whole' | 'cut' | null {
    const { data, names, size, open } = this
    const [text, name] = [data.join('\n').trim(), names.at(-1) ?? '']
    ;[this.data, this.names, this.size, this.open] = [[], [], 0, 0]
    // Clients look at how the event begins.
    if ((this.done = text.startsWith('[DONE]'))) return 'whole'
    const isLarge = text.length > MAX_JSON_CHARS
    const json = open > 0 || isLarge ? undefined : parse(text)
    // The seller's error is the whole event, or, if its lines are not one piece of JSON, one of them. Its name is enough, unless the stream stopped inside its JSON.
    if (json !== undefined || isLarge ? isFailure(json, names[0] ?? name) : data.length > 1 && data.some((line, i) => /error|failed/.test(line) && isFailure(parse(line), names[i]))) this.failed = true
    if (text !== '' && names.some((n, i) => isStreamErrorType(n) && !(isLast && open > 0 && i === names.length - 1 && shorten(data[i] ?? '').open > 0))) this.failed = true
    // An event that came whole can be a text that begins with `[`.
    if (text === '' ? name !== '' : open > 0 && (isLast || (text.startsWith('{') && size <= MAX_CHARS))) {
      // JSON that never closed, or an error with no data: a client cannot read it, but the answer has not ended.
      if (this.sse && (text !== '' || isStreamErrorType(name))) this.known = true
      if (!isLast && (text !== '' || isStreamErrorType(name)) && this.known && !this.ended && this.finished() < this.answers()) this.lost = true
      if (/^image_(?:generation|edit)\./.test(name) || IMAGE_FIELD.test(text) || showsAnswer(text)) this.moreCame = true
      return 'cut'
    }
    if (text === '') return null
    if (startsAsJson(text) && (size > MAX_CHARS || isLarge)) {
      this.unread = true
      if (size > MAX_CHARS) this.moreCame = true
      else this.event({}, name)
      return 'whole'
    }
    if ((json === undefined && data.length > 1 && data.some(startsAsJson)) || (isObject(json) && !('type' in json || 'choices' in json) && names.some((n) => n !== name && isKnownType(n)))) {
      this.known ||= PROTOCOL.test(text) || names.some(isKnownType)
      if (this.known && ((!this.ended && this.finished() < this.answers()) || showsAnswer(text))) this.lost = true
      return null
    }
    this.strayText = json === undefined && !OTHER_JSON.test(text)
    this.event(isObject(json) ? json : {}, name)
    return json === undefined ? null : 'whole'
  }

  /** One whole event; `{}` if its data is no JSON object. */
  private event(event: Json, name: string): void {
    const type = typeof event['type'] === 'string' ? event['type'] : name
    event = { ...event, type }
    const media = MEDIA_EVENT.exec(type)
    if (Array.isArray(event['choices'])) {
      this.known = true
      for (const choice of event['choices']) if (isObject(choice)) this.choice(choice)
    } else if (media) {
      this.known = true
      if (type.endsWith('.partial_succeeded')) this.groupImages += 1
      if (/\.partial_(?:succeeded|failed)$/.test(type)) this.groupShown += 1
      this.openMedia = media[1] ? '' : type
      if (media[1]) this.mediaFinished += 1
      if (media[1] && this.groupShown > 0) {
        // All of them failed, unless the last event has one.
        if (this.groupImages > 0 || hasAny(event['b64_json']) || hasAny(event['url'])) this.ended = true
        else this.failed ||= !this.lost
      }
    } else {
      const response = isObject(event['response']) ? event['response'] : event['object'] === 'response' ? event : {}
      if (/^(response\.|message_|content_block_)/.test(type) || event['object'] === 'response' || (type === 'message' && Array.isArray(event['content']))) this.known = this.ownEnd = true
      if (type === 'message_stop' || type === 'response.completed' || type === 'response.incomplete'
        || isReason(event['stop_reason']) || response['status'] === 'completed' || response['status'] === 'incomplete') this.ended = true
    }
  }

  private choice(choice: Json): void {
    const index = choice['index'] ?? 0
    const delta = isObject(choice['delta']) ? choice['delta'] : choice
    const hasText = ANSWER_FIELDS.some((key) => hasAny(delta[key]) || (isObject(delta[key]) && Object.values(delta[key]).some(hasAny)))
    const before = this.choices.get(index)
    if (isReason(choice['finish_reason'])) this.choices.set(index, hasText && before !== undefined && before !== 'open' ? 'perhaps' : 'finished')
    // More text after a reason: that reason was not the end.
    else if (before === undefined || hasText) this.choices.set(index, 'open')
  }
}

/**
 * What the seller's tracker says of a native stream, with its ending as the client got it. A `short` one does not count
 * against the seller: some make one answer whatever was asked for.
 */
export function withNativeEnding(summary: SseStreamSummary, ending: NativeEnding): SseStreamSummary {
  let { streamState } = summary
  // An answer with nothing in it stays empty when its events run together.
  if (ending === 'cut') streamState = summary.isEmpty && summary.finishReason !== 'unknown' ? 'empty' : 'unfinished'
  else if (streamState === 'unfinished' || ((ending === 'whole' || ending === 'short') && (summary.hasAnswer || summary.isEmpty))) streamState = summary.isEmpty ? 'empty' : 'answered'
  return { ...summary, hasError: ending === 'failed', streamState }
}

/** How many images or chat choices a request asks for; 1 if it does not say. Speech has no `n`. */
export function requestedAnswers(request: { path: string; headers: Record<string, string>; body: Uint8Array }): number {
  if (/\/audio\//i.test(request.path)) return 1
  return extractImageRequestFacts({ path: request.path, body: extractRequestBodyFields(request.headers, request.body) ?? undefined }).requestedImages ?? 1
}
