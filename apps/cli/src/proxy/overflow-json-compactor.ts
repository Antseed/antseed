/**
 * Reads the data of one SSE event too long to keep whole, in memory that does
 * not grow with it (`OverflowJsonCompactor`). Used by `SseStreamTracker` in
 * `response-quality.ts`.
 */

/** The most characters of each JSON string a compacted event keeps. */
const MAX_COMPACT_STRING_CHARS = 128

/** The type of an OpenAI Responses output item that calls a tool. */
export function isResponsesToolCallType(type: unknown): boolean {
  return type === 'function_call' || type === 'custom_tool_call'
}
const STRING_SPECIAL = /["\\]/g
const NON_WHITESPACE = /\S/g

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** The character one JSON escape (`\n`, `\u00e9`, ...) stands for; an invalid one stands for a visible character. */
function decodeJsonEscape(escape: string): string {
  switch (escape[1]) {
    case 'n': return '\n'
    case 'r': return '\r'
    case 't': return '\t'
    case 'f': return '\f'
    case 'b': return '\b'
    case 'u': {
      const code = Number.parseInt(escape.slice(2), 16)
      return Number.isNaN(code) ? 'x' : String.fromCharCode(code)
    }
    default: return escape[1] ?? 'x'
  }
}

/** The containers an oversized event is followed into: deep enough for a choice, a Responses output item and their fields. */
const MAX_TRACKED_DEPTH = 4
/** The most raw characters of a key or of a string value read for `OverflowEventFields`; a longer one matches nothing. */
const MAX_FIELD_VALUE_CHARS = 64
/** The most characters of a number or literal read. */
const MAX_SCALAR_CHARS = 32
/** Fields no check reads, dropped from a compacted event: a chunk's `logprobs` can be far larger than its text. */
const SKIPPED_FIELDS = new Set(['logprobs'])
/** The keys whose string values `fields` reads: only these values, and keys, are decoded. */
const TRACKED_STRING_VALUE_KEYS = new Set(['type', 'reason', 'stop_reason', 'finish_reason'])

/** One chat choice of an oversized chunk. */
export type OverflowChoice = { index: number; finishReason: string | null; recognised: boolean }

/** What an oversized event is judged on when even its compacted form is too large to parse, read in the same pass. */
export interface OverflowEventFields {
  /** Its data is a JSON object. */
  isObject: boolean
  /**
   * Its data is one whole JSON object and nothing after it, as far as this
   * reads: brackets balance and match down to `MAX_TRACKED_DEPTH`. Only an
   * error is read from an event that is not.
   */
  closedObject: boolean
  /** Its top-level `type`, wherever in the object it comes. */
  type: string | null
  /** A top-level `error` object. */
  hasErrorObject: boolean
  /** A top-level `choices` array: a chat chunk. */
  hasChoices: boolean
  /** A `response.output` array: an OpenAI Responses event, recognised as `AnswerContent` recognises one. */
  hasResponseOutput: boolean
  /** `response.output` has at least one item. One with none (a stream's opening event) carries no answer. */
  hasResponseOutputItems: boolean
  /** `response.incomplete_details.reason`. */
  incompleteReason: string | null
  /** `delta.stop_reason` (Anthropic's `message_delta`). */
  anthropicStopReason: string | null
  /** Each choice of `choices`, up to `maxChoices`. */
  choices: OverflowChoice[]
  choicesOverflowed: boolean
  /** A Responses output item (in `response.output`, or the event's `item`) that calls a tool. */
  sawToolCall: boolean
}

/** One open container of an oversized event. */
type Frame = {
  object: boolean
  /** The key this container is the value of; null at the top and in an array. */
  parentKey: string | null
  /** In an object: the key whose value comes next. */
  key: string | null
  expectKey: boolean
  /** Set on each object of a top-level `choices` array. */
  choice: OverflowChoice | null
}

/** A key too long to read: it matches no field. */
const UNREAD_KEY = '\u0000'

/**
 * The data of one SSE event too long to keep whole (a Responses API last
 * event repeats the whole answer), read to its end in memory that does not
 * grow with it, in one pass:
 *
 * - `output` is the same JSON with every string cut to its first
 *   `MAX_COMPACT_STRING_CHARS` characters, `logprobs` values dropped and no
 *   whitespace between tokens. A string that had text keeps having text, and
 *   one of only whitespace stays so. Strings are followed exactly, escapes
 *   included, so JSON-looking text inside one stays inside it. It stops
 *   growing at `maxOutputChars` (`overflowed`).
 * - `fields` holds what the event is judged on when `output` overflowed.
 */
export class OverflowJsonCompactor {
  output = ''
  overflowed = false
  readonly fields: OverflowEventFields = {
    isObject: false,
    closedObject: false,
    type: null,
    hasErrorObject: false,
    hasChoices: false,
    hasResponseOutput: false,
    hasResponseOutputItems: false,
    incompleteReason: null,
    anthropicStopReason: null,
    choices: [],
    choicesOverflowed: false,
    sawToolCall: false,
  }
  private started = false
  /** Something that is not JSON came: a bracket that does not match, or anything after the top value. */
  private malformed = false
  private inString = false
  /** A backslash escape inside a string, read so far. */
  private escape = ''
  /** Characters (or escapes) kept of the current string. */
  private kept = 0
  private keptHasNonWhitespace = false
  private discardedHasNonWhitespace = false
  private lastKeptHighSurrogate = false
  /** The current string, raw, while it may be a key or value `fields` reads; null past `MAX_FIELD_VALUE_CHARS` or when none is. */
  private stringHead: string | null = null
  /** The open containers down to `MAX_TRACKED_DEPTH`; deeper ones are only counted. */
  private readonly frames: Frame[] = []
  private untrackedDepth = 0
  /** The depth a dropped value (`SKIPPED_FIELDS`) opened at, while it is being skipped. */
  private skipDepth: number | null = null
  /** A number or literal being read. */
  private scalar: string | null = null
  /** A scalar ended at whitespace: another scalar right after it is malformed JSON (`1 2`, `true false`). */
  private scalarEndedBySpace = false

  constructor(private readonly limits: { maxOutputChars: number; maxChoices: number }) {}

  write(text: string): void {
    let i = 0
    while (i < text.length) {
      if (!this.inString) {
        this.token(text[i]!)
        i += 1
        continue
      }
      if (this.escape !== '') {
        this.escape += text[i]!
        i += 1
        if ((this.escape.length === 2 && this.escape[1] !== 'u') || this.escape.length === 6) {
          this.stringUnit(this.escape, decodeJsonEscape(this.escape))
          this.escape = ''
        }
        continue
      }
      // Plain characters up to the next quote or backslash.
      STRING_SPECIAL.lastIndex = i
      const special = STRING_SPECIAL.exec(text)
      const stop = special ? special.index : text.length
      if (stop > i) this.stringRun(text, i, stop)
      if (!special) return
      i = stop + 1
      if (special[0] === '"') this.closeString()
      else this.escape = '\\'
    }
  }

  private get depth(): number {
    return this.frames.length + this.untrackedDepth
  }

  /** The innermost container, when it is one `fields` follows. */
  private tracked(): Frame | null {
    return this.untrackedDepth === 0 && this.skipDepth === null ? this.frames.at(-1) ?? null : null
  }

  /** The tracked containers are the top-level object, then objects under these keys. */
  private at(...keys: string[]): boolean {
    return this.frames.length === keys.length + 1 && this.frames.every((frame, index) => frame.object && (index === 0 || frame.parentKey === keys[index - 1]))
  }

  /** One character outside a string. */
  private token(char: string): void {
    if (char === ' ' || char === '\n' || char === '\r' || char === '\t') {
      if (this.scalar !== null) {
        this.endScalar()
        this.scalarEndedBySpace = true
      }
      return
    }
    if (!this.started) {
      this.started = true
      this.fields.isObject = char === '{'
    } else if (this.depth === 0) {
      // Anything after the top value.
      this.fail()
      return
    }
    switch (char) {
      case '"':
        this.scalarEndedBySpace = false
        this.endScalar()
        this.emit('"')
        this.markResponseOutputItem()
        this.openString()
        return
      case '{':
      case '[':
        this.scalarEndedBySpace = false
        this.endScalar()
        this.openContainer(char === '{')
        return
      case '}':
      case ']':
        this.scalarEndedBySpace = false
        this.endScalar()
        this.closeContainer(char)
        return
      case ',': {
        this.scalarEndedBySpace = false
        this.endScalar()
        this.emit(',')
        const frame = this.frames.at(-1)
        if (frame && this.untrackedDepth === 0) {
          frame.key = null
          frame.expectKey = frame.object
        }
        return
      }
      case ':': {
        this.scalarEndedBySpace = false
        this.endScalar()
        this.emit(':')
        const frame = this.frames.at(-1)
        if (frame && this.untrackedDepth === 0) frame.expectKey = false
        return
      }
      default:
        if (this.scalarEndedBySpace) {
          this.scalarEndedBySpace = false
          this.emit(' ')
          this.fail()
        }
        this.emit(char)
        if (this.scalar === null) {
          this.markResponseOutputItem()
          this.scalar = char
        } else if (this.scalar.length < MAX_SCALAR_CHARS) this.scalar += char
    }
  }

  private emit(text: string): void {
    if (this.overflowed || this.skipDepth !== null) return
    if (this.output.length + text.length > this.limits.maxOutputChars) {
      this.overflowed = true
      return
    }
    this.output += text
  }

  private openContainer(object: boolean): void {
    this.markResponseOutputItem()
    const parent = this.tracked()
    if (parent?.object && parent.key !== null && SKIPPED_FIELDS.has(parent.key)) {
      this.emit('null')
      this.skipDepth = this.depth
    } else {
      this.emit(object ? '{' : '[')
    }
    if (parent && this.skipDepth === null) {
      if (this.frames.length === 1 && parent.key === 'error' && object) this.fields.hasErrorObject = true
      if (this.frames.length === 1 && parent.key === 'choices' && !object) this.fields.hasChoices = true
      if (this.at('response') && parent.key === 'output' && !object) this.fields.hasResponseOutput = true
      if (parent.choice && object && (parent.key === 'delta' || parent.key === 'message')) parent.choice.recognised = true
    }
    if (this.untrackedDepth > 0 || this.frames.length >= MAX_TRACKED_DEPTH) {
      this.untrackedDepth += 1
      return
    }
    const top = this.frames.at(-1)
    const isChoice = object && this.frames.length === 2 && this.frames[0]!.object && !top!.object && top!.parentKey === 'choices'
    this.frames.push({
      object,
      parentKey: top?.object ? top.key : null,
      key: null,
      expectKey: object,
      choice: isChoice && this.skipDepth === null ? { index: 0, finishReason: null, recognised: false } : null,
    })
  }

  private closeContainer(char: string): void {
    if (this.depth === 0) {
      this.fail()
      return
    }
    const skipping = this.skipDepth !== null
    if (!skipping) this.emit(char)
    if (this.untrackedDepth > 0) {
      this.untrackedDepth -= 1
    } else {
      const frame = this.frames.pop()!
      if ((char === '}') !== frame.object) this.fail()
      if (frame.choice) {
        if (this.fields.choices.length < this.limits.maxChoices) this.fields.choices.push(frame.choice)
        else this.fields.choicesOverflowed = true
      }
    }
    if (skipping && this.depth === this.skipDepth) this.skipDepth = null
    if (this.depth === 0) this.fields.closedObject = this.fields.isObject && !this.malformed
  }

  private fail(): void {
    this.malformed = true
    this.fields.closedObject = false
  }

  private endScalar(): void {
    if (this.scalar === null) return
    const scalar = this.scalar
    this.scalar = null
    const frame = this.tracked()
    if (!frame?.choice) return
    if (frame.key !== 'index') return
    const index = Number(scalar)
    if (Number.isFinite(index)) frame.choice.index = index
  }

  private openString(): void {
    this.inString = true
    this.kept = 0
    this.keptHasNonWhitespace = false
    this.discardedHasNonWhitespace = false
    this.lastKeptHighSurrogate = false
    const frame = this.tracked()
    const read = frame !== null && ((frame.object && frame.expectKey) || (frame.key !== null && TRACKED_STRING_VALUE_KEYS.has(frame.key)))
    this.stringHead = read ? '' : null
  }

  private closeString(): void {
    // A string whose text all fell past the cut still has text.
    if (!this.keptHasNonWhitespace && this.discardedHasNonWhitespace) this.emit('x')
    this.emit('"')
    this.inString = false
    const head = this.stringHead
    this.stringHead = null
    const frame = this.tracked()
    if (!frame) return
    let value: string | null = null
    if (head !== null) {
      try {
        value = JSON.parse(`"${head}"`) as string
      } catch {
        // Not a valid string: it matches nothing.
      }
    }
    if (frame.object && frame.expectKey) {
      frame.key = value ?? UNREAD_KEY
      frame.expectKey = false
      if (frame.choice && frame.key === 'text') frame.choice.recognised = true
      return
    }
    this.stringValue(frame, value)
  }

  /** A string value in a tracked container. */
  private stringValue(frame: Frame, value: string | null): void {
    const key = frame.key
    if (this.at() && key === 'type') this.fields.type ??= value
    else if (this.at('response', 'incomplete_details') && key === 'reason') this.fields.incompleteReason ??= value
    else if (this.at('delta') && key === 'stop_reason') this.fields.anthropicStopReason ??= value
    else if (frame.choice && key === 'finish_reason') frame.choice.finishReason = value
    if (key === 'type' && isResponsesToolCallType(value) && (this.at('item') || this.inResponseOutputItem())) {
      this.fields.sawToolCall = true
    }
  }

  /** A value opening in `response.output`: it has an item. */
  private markResponseOutputItem(): void {
    if (this.fields.hasResponseOutputItems || this.tracked() === null) return
    const [top, response, output] = this.frames
    if (this.frames.length === 3 && top!.object && response!.object && response!.parentKey === 'response'
      && !output!.object && output!.parentKey === 'output') this.fields.hasResponseOutputItems = true
  }

  /** The innermost container is an item of `response.output`. */
  private inResponseOutputItem(): boolean {
    const [top, response, output, item] = this.frames
    return this.frames.length === 4 && top!.object && response!.object && response!.parentKey === 'response'
      && !output!.object && output!.parentKey === 'output' && item!.object
  }

  /** Raw characters of the current string, kept for `fields` while short. */
  private headText(text: string): void {
    if (this.stringHead === null) return
    this.stringHead = this.stringHead.length + text.length <= MAX_FIELD_VALUE_CHARS ? this.stringHead + text : null
  }

  /** `text[start, stop)`: plain string characters. */
  private stringRun(text: string, start: number, stop: number): void {
    if (this.stringHead !== null) this.headText(text.slice(start, Math.min(stop, start + MAX_FIELD_VALUE_CHARS + 1)))
    let keepEnd = Math.min(stop, start + Math.max(0, MAX_COMPACT_STRING_CHARS - this.kept))
    // Never split a surrogate pair at the cut.
    const pairOpen = keepEnd > start ? isHighSurrogate(text.charCodeAt(keepEnd - 1)) : this.lastKeptHighSurrogate
    if (keepEnd < stop && pairOpen && isLowSurrogate(text.charCodeAt(keepEnd))) keepEnd += 1
    if (keepEnd > start) {
      const kept = text.slice(start, keepEnd)
      this.emit(kept)
      this.kept += kept.length
      if (!this.keptHasNonWhitespace && /\S/.test(kept)) this.keptHasNonWhitespace = true
      this.lastKeptHighSurrogate = isHighSurrogate(kept.charCodeAt(kept.length - 1))
    }
    if (keepEnd < stop) {
      this.lastKeptHighSurrogate = false
      if (!this.keptHasNonWhitespace && !this.discardedHasNonWhitespace) {
        // The quote or backslash at `stop` is not whitespace, so this never reads past it.
        NON_WHITESPACE.lastIndex = keepEnd
        const found = NON_WHITESPACE.exec(text)
        if (found && found.index < stop) this.discardedHasNonWhitespace = true
      }
    }
  }

  /** One escape in a string, kept whole or not at all. */
  private stringUnit(escape: string, decoded: string): void {
    this.headText(escape)
    const code = decoded.charCodeAt(0)
    const visible = !/\s/.test(decoded)
    if (this.kept < MAX_COMPACT_STRING_CHARS || (this.lastKeptHighSurrogate && isLowSurrogate(code))) {
      this.emit(escape)
      this.kept += 1
      if (visible) this.keptHasNonWhitespace = true
      this.lastKeptHighSurrogate = isHighSurrogate(code)
    } else {
      if (visible) this.discardedHasNonWhitespace = true
      this.lastKeptHighSurrogate = false
    }
  }
}
