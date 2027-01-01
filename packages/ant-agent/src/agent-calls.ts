import { ChoiceReader, createSseEventBuffer, eventText, isFailureType, isFragment, isItem, parseObject, readEvent, resultOf, withPayload, type Item, type ReadText, type SseEvent } from './sse-parser.js';
import { chatCallName, hasCallName, isInternal, stripInternalToolCalls, TOOL_PREFIX, type RequestFormat } from './tools.js';

const WORDS = ['true', 'false', 'null'];
/** The first `count` letters of each word, for every count that leaves some. */
const cutWords = WORDS.flatMap((word) => Array.from({ length: word.length - 1 }, (_, at) => [word.slice(0, at + 1), word.slice(at + 1)] as const));
const oneOf = (words: string[]): string => `(?:${words.join('|')})(?![\\w.+-])`;
const VALUE = `["{[\\d-]|${oneOf([...WORDS, ...cutWords.map(([begun]) => begun)])}`;
/** What arguments can go on with, by what they end in: at their start, in a text, after a bracket, a comma in an object or a list, a value, a number, or a part of a word. */
const NEXT = Object.entries({
  start: '\\s*\\{', text: '', '{': '\\s*["}]', '[': `\\s*(?:\\]|${VALUE})`, ':': `\\s*(?:${VALUE})`, '{,': '\\s*"', '[,': `\\s*(?:${VALUE})`, '"': '\\s*[:,}\\]]', '}': '\\s*[,}\\]]',
  number: '[\\d.eE+-]+(?![\\w.+-])|\\s*[,}\\]]', ...Object.fromEntries(cutWords.map(([begun, rest]) => [begun, oneOf(Array.from(rest, (_, at) => rest.slice(0, at + 1)))])),
}).map(([end, next]) => [end, new RegExp(`^(?:${next})`)] as const);
/** What `text` can be more of. */
const endsBefore = (text: string): string[] => NEXT.filter(([, next]) => next.test(text)).map(([end]) => end);

/** The arguments that the parts of a chat call add up to. */
class Arguments {
  text = '';
  /** Whether they are a whole object. */
  isWhole = false;
  private _brackets = '';
  private _isText = false;
  private _isEscaped = false;
  /** The last character that is no part of a text. */
  private _last = '';
  /** The number or the word that they end in, unless a space follows it. */
  private _word = '';

  add(more: string): void {
    this.text += more;
    for (const char of more) {
      if (this._isEscaped) this._isEscaped = false;
      else if (this._isText) {
        this._isEscaped = char === '\\';
        this._isText = char !== '"';
      } else if (char.trim() === '') this._word = '';
      else {
        // Nothing can follow a whole object.
        this.isWhole = false;
        this._isText = char === '"';
        if (char === '{' || char === '[') this._brackets += this._last === '' || this._brackets !== '' ? char : '';
        else if (char === '}' || char === ']') {
          const isEnd = this._brackets.length === 1;
          this._brackets = this._brackets.slice(0, -1);
          this.isWhole = isEnd && parseObject(this.text) !== undefined;
        }
        this._last = char;
        this._word = /[\w.+-]/.test(char) ? this._word + char : '';
      }
    }
  }

  /** What they end in, or nothing if they are whole. */
  get end(): string | undefined {
    if (this.isWhole) return undefined;
    if (this._isText) return 'text';
    if (this._last === '') return 'start';
    if (this._last === ',') return `${this._brackets.at(-1) ?? ''},`;
    if ('{[:"'.includes(this._last)) return this._last;
    // After a whole value, whatever it is, only the next one or an end can follow.
    return /^[\d-]/.test(this._word) ? 'number' : cutWords.some(([begun]) => begun === this._word) ? this._word : '}';
  }

  /** Whether `more` can go on here, and does not begin the arguments of another call: an object only where a value is due, or in a text. */
  takes(more: string): boolean {
    if (this.text === '' || this.isWhole) return false;
    if (!more.trimStart().startsWith('{')) return true;
    return this._isText ? !/^\s*\{\s*"/.test(more) : /[:[]/.test(this._last) || (this._last === ',' && this._brackets.endsWith('['));
  }
}

/** A tool call, or another part with a place in the answer. Whose call it is stays open until its name is known. */
interface Part { isAgents?: boolean; place?: number }

/** A call in a chat stream. `args` is what a function has of its arguments, `of` the buyer's call that this one is more of, and `spots` are where a part that names no call could be more of this one. Once `isSent`, `of` stays as it is. */
interface ChatCall extends Part { name?: unknown; args?: Arguments; of?: ChatCall; isRead?: boolean; isSent?: boolean; spots?: Set<string> }

/** The chat calls that can be the agent's, by the spots where a part that names no call could be more of them. */
class AgentCalls {
  private readonly _calls = new Map<string, Set<ChatCall>>();
  private readonly _open = new Map<string, Set<ChatCall>>();

  add(spot: string, call: ChatCall): void {
    for (const calls of [this._calls, this._open]) calls.set(spot, (calls.get(spot) ?? new Set()).add(call));
  }

  /** Whether one of `calls` is at one of `spots`. Those that turned out to be the buyer's, or whole, are forgotten. */
  private _find(calls: Map<string, Set<ChatCall>>, spots: string[], isOver: (call: ChatCall) => boolean): boolean {
    return spots.some((spot) => {
      for (const call of calls.get(spot) ?? []) {
        if (!isOver(call)) return true;
        calls.get(spot)!.delete(call);
      }
      return false;
    });
  }

  has(spots: string[]): boolean {
    return this._find(this._calls, spots, ({ isAgents }) => isAgents === false);
  }

  /** Whether one still lacks arguments. */
  hasOpen(spots: string[]): boolean {
    return this._find(this._open, spots, ({ isAgents, args }) => isAgents === false || args?.isWhole === true);
  }
}

/** The chat calls that can be the agent's and lack arguments at one moment of the stream, by their spots. */
class UnfinishedCalls {
  private readonly _args = new Map<ChatCall, Arguments>();
  private readonly _empty = new Map<string, Set<ChatCall>>();
  private readonly _begun = new Map<string, Set<ChatCall>>();
  /** Those that got a part which names no call. */
  private readonly _taking = new Set<ChatCall>();

  /** Read the next part of `call`. */
  read(call: ChatCall, text: string): void {
    if (call.isAgents === false || !call.spots) return;
    const args = this._args.get(call) ?? new Arguments();
    this._args.set(call, args);
    args.add(text);
    this._place(call, args.isWhole ? undefined : args.text !== '' || this._taking.has(call) ? this._begun : this._empty);
  }

  private _place(call: ChatCall, now?: Map<string, Set<ChatCall>>): void {
    for (const spot of call.spots!) {
      for (const calls of [this._empty, this._begun]) {
        if (calls === now) calls.set(spot, (calls.get(spot) ?? new Set()).add(call));
        else calls.get(spot)?.delete(call);
      }
    }
  }

  /** Whether one lacks arguments. */
  isOpen(spots: string[]): boolean {
    return this.isBegun(spots) || spots.some((spot) => (this._empty.get(spot)?.size ?? 0) > 0);
  }

  /** Whether one has a part of its arguments, and lacks the rest. */
  isBegun(spots: Iterable<string>): boolean {
    return [...spots].some((spot) => (this._begun.get(spot)?.size ?? 0) > 0);
  }

  /** Give a part that names no call to those at `spots` that have no arguments yet: it is of one of them. */
  take(spots: string[]): void {
    for (const call of new Set(spots.flatMap((spot) => [...(this._empty.get(spot) ?? [])]))) {
      this._taking.add(call);
      this._place(call, this._begun);
    }
  }
}

/** How an event refers to a part. `keys` are what it is known by, `ids` what later events may call it by instead. `isBuyers` if it can't be a call of the agent's, also without a name. */
interface Reference { keys: string[]; ids?: string[]; at?: number; name?: unknown; isCall: boolean; isOpening: boolean; isBuyers?: boolean }

const isNumber = (value: unknown): value is number => typeof value === 'number';
const idsOf = (...values: unknown[]): string[] => values.filter((value) => typeof value === 'string' && value !== '').map((value) => `id ${String(value)}`);
const placeKey = (at: unknown): string[] => (isNumber(at) ? [`at ${at}`] : []);
const callsOf = (delta: unknown): Item[] => (isItem(delta) && Array.isArray(delta.tool_calls) ? delta.tool_calls.filter(isItem) : []);

/** The parts of one answer, in chat of one choice. */
class AnswerParts {
  /** Whether something was hidden, or has to be from now on. */
  hasAgentCall = false;
  /** Whether a call names one of the agent's tools, or one of the buyer's. */
  callsAgentTool = false;
  callsBuyerTool = false;
  private readonly _parts = new Map<string, Part>();
  /** Parts by an id that they may share. */
  private readonly _byId = new Map<string, Set<Part>>();
  /** The chat calls that have an id. */
  private readonly _identified = new Set<Part>();
  /** Whether the buyer gets a chat call without its end, because it could be the agent's. */
  isCut = false;
  /** Whether a part has another place in what the buyer gets. */
  hasMoved = false;
  private readonly _removed = new Set<number>();
  private readonly _taken = new Set<number>();

  knows(key: string): boolean {
    return this._parts.has(key);
  }

  /** Whether one of `keys` stands for a call of the agent's. */
  isAgents(keys: string[]): boolean {
    return keys.some((key) => this._parts.get(key)?.isAgents === true);
  }

  /**
   * What a chat call with `id` at the index `at` is known by. An index can be used again: each id there is a call of its
   * own, and a part without an id belongs to the call that came last. An id can also come after the first part of its
   * call, and an index after the id.
   */
  callKeys(at: number, id: string | undefined): string[] {
    const place = `at ${at}`;
    if (id === undefined) return [place];
    const own = `${place} ${id}`;
    const first = [this._parts.get(id), this._parts.get(place)].find((part) => part && !this._identified.has(part));
    if (first && !this._parts.has(own)) this._parts.set(own, first);
    return [own];
  }

  /** The chat calls with `id`. */
  callsOf(id: string): Part[] {
    return [this._parts.get(id), ...(this._byId.get(id) ?? [])].filter((part) => part !== undefined);
  }

  /** The chat call that came last at the index `at`. */
  lastAt(at: number): Part | undefined {
    return this._parts.get(`at ${at}`);
  }

  setLast(at: number, part: Part, hasId: boolean): void {
    this._parts.set(`at ${at}`, part);
    if (hasId) this._identified.add(part);
  }

  /** Take `part`, a call of another choice, for the one that `id` means here. */
  adopt(at: number | undefined, id: string, part: Part): void {
    this._parts.set(at === undefined ? id : `at ${at} ${id}`, part);
  }

  /** The part that an event refers to. A name decides whose call it is, whatever had the same index before. */
  find({ keys, ids = [], at, name, isCall, isOpening, isBuyers }: Reference): Part {
    const known = keys.flatMap((key) => [this._parts.get(key), ...(this._byId.get(key) ?? [])]).filter((part) => part !== undefined);
    const isAgents = isCall && hasCallName(name) ? isInternal({ name }) : undefined;
    let part = known.find((each) => each.isAgents) ?? known.find((each) => each.isAgents === undefined) ?? known[0];
    const isOther = isCall ? isAgents !== undefined && part?.isAgents !== undefined && part.isAgents !== isAgents : isOpening && part?.isAgents;
    if (!part || isOther) {
      // Arguments that name no call are the agent's as soon as they can be.
      const guess = this.hasAgentCall ? true : this.callsBuyerTool ? false : undefined;
      part = { isAgents: !isCall || isBuyers ? false : isOpening ? undefined : guess };
    }
    if (isAgents !== undefined) part.isAgents = isAgents;
    else if (isBuyers) part.isAgents ??= false;
    this.callsAgentTool ||= isAgents === true;
    this.callsBuyerTool ||= isAgents === false;
    if (part.isAgents) {
      this.hasAgentCall = true;
      if (at !== undefined) this._removed.add(at);
    }
    for (const key of keys) this._parts.set(key, part);
    for (const id of ids) this._byId.set(id, (this._byId.get(id) ?? new Set()).add(part));
    return part;
  }

  /** Where a part stands in what the buyer gets: fixed once its first event is sent. A part moves up by the agent's calls before it. `isDense`, for chat, counts the parts sent instead once there is such a call, because an index can be used again. */
  placeOf(part: Part, at: number, isDense: boolean): number {
    if (part.place === undefined) {
      part.place = isDense && this.hasAgentCall ? this._taken.size : at - [...this._removed].filter((each) => each < at).length;
      while (this._taken.has(part.place)) part.place += 1;
      this._taken.add(part.place);
    }
    this.hasMoved ||= part.place !== at;
    return part.place;
  }
}

/** A part of a chat call as it came: the call it was taken for, its arguments, the choice and spot it names, and whether it has an id. */
interface Fragment { call: ChatCall; text: string; choice: unknown; spot: string; isPlaced: boolean; hasId: boolean }

/**
 * What the parts of a call add up to at the end of a chat stream: `own` those that are its for sure, `all` with `more`,
 * and `needed` without those of `more` that are `loose`: with no id, while a call of the agent's was open. `shared` are
 * the spots of those that could be the agent's too, `isDoubtful` if one came while such a call was begun, and `isUnsure`
 * if one came while it was open. `hasOthers` if some have an id that no call has, and `lacksPart` if one that could go on
 * here was hidden: one from `around` that came after the part `readAt`. `isRivaled` if one could go on here without those
 * that are `loose`, which can be the agent's then, and `lacksNeeded` if that one has an id. `joined` are the calls, with
 * their arguments, that are more of this one only with `more`.
 */
interface Sum { own: Arguments; needed: Arguments; all: Arguments; more: Set<ChatCall>; loose: Set<ChatCall>; choices: Set<unknown>; shared: Set<string>; isDoubtful: boolean; isUnsure: boolean; hasOthers: boolean; lacksPart: boolean; isRivaled: boolean; lacksNeeded: boolean; joined: Map<ChatCall, string>; around: string[]; readAt: number }

/** `spot` is the first of the call, and `readAt` where it came. A part can leave out its index, its choice, or both. */
function newSum(spot: string, readAt: number): Sum {
  const [choice, at] = JSON.parse(spot) as unknown[];
  const isPlaced = Number.isInteger(choice) && (choice as number) >= 0;
  const around = [choice, 'none', ...(isPlaced ? [] : ['each'])].flatMap((inChoice) => [at, 'any', ...(at === 'any' ? ['each'] : [])].map((each) => JSON.stringify([inChoice, each])));
  return { own: new Arguments(), needed: new Arguments(), all: new Arguments(), more: new Set(), loose: new Set(), choices: new Set(), shared: new Set(), isDoubtful: false, isUnsure: false, hasOthers: false, lacksPart: false, isRivaled: false, lacksNeeded: false, joined: new Map(), around, readAt };
}

/**
 * Tells which call each part of a chat stream belongs to. A name or an id says it. A part with neither is more of the
 * call that came last at its place, unless a call that can be the agent's still lacks arguments and could go on there:
 * one at the same index, one that ever came without its index, or without its choice, or any if the part itself does
 * not name its choice. That part waits for the end of the stream, and so does one with an id that no call has.
 */
class ChatCalls {
  private readonly _fragments: Fragment[] = [];
  private readonly _agents = new AgentCalls();
  /** The buyer's call that came last at each spot. */
  private readonly _buyers = new Map<string, ChatCall>();

  constructor(private readonly _choices: ChoiceReader, private readonly _answers: ReadonlyMap<unknown, AnswerParts>) {}

  /** The call that a part belongs to, in `answer`, the one of its choice. */
  read(answer: AnswerParts, choice: Item, part: Item): ChatCall {
    const at = isNumber(part.index) ? part.index : undefined;
    const ids = idsOf(part.id);
    const name = chatCallName(part);
    const isNamed = hasCallName(name);
    const key = this._choices.keyOf(choice);
    const isPlaced = this._choices.isPlaced(choice);
    const spot = JSON.stringify([key, at ?? 'any']);
    const last = at === undefined ? undefined : answer.lastAt(at);
    const isAgents = last?.isAgents && (isPlaced || !this._choices.isUnclear);
    const isDoubtful = !isNamed && ids.length === 0 && !isAgents && this._agents.hasOpen(this._spotsAround({ choice: key, spot, isPlaced }));
    const call: ChatCall = isDoubtful ? {} : this._find(answer, part, at, ids, name);
    const text = isItem(part.function) && typeof part.function.arguments === 'string' ? part.function.arguments : '';
    this._fragments.push({ call, text, choice: key, spot, isPlaced, hasId: ids.length > 0 });
    if (isItem(part.function)) (call.args ??= new Arguments()).add(text);
    if (isNamed) call.name ??= name;
    if (at !== undefined && !isDoubtful) answer.setLast(at, call, ids.length > 0);
    if (call.isAgents === false) {
      answer.callsBuyerTool ||= hasCallName(call.name);
      if (at !== undefined) this._readBuyers(call, spot, text);
    } else if (isNamed || ids.length > 0) {
      // Once a part leaves out where it belongs, a later one that says it does not make the parts in between any clearer.
      const spots = (call.spots ??= new Set());
      if (at === undefined) spots.add(JSON.stringify([key]));
      if (!isPlaced) spots.add('every choice');
      if (call.isAgents) [spot, JSON.stringify([key, 'any']), 'all'].forEach((each) => spots.add(each));
      spots.forEach((each) => this._agents.add(each, call));
    }
    return call;
  }

  /** Where a call has to be for a part with neither a name nor an id to be more of it. */
  private _spotsAround({ choice, spot, isPlaced }: Pick<Fragment, 'choice' | 'spot' | 'isPlaced'>): string[] {
    const { isUnclear } = this._choices;
    return [spot, JSON.stringify([choice]), ...(isUnclear ? ['every choice'] : []), ...(isUnclear && !isPlaced ? ['all'] : [])];
  }

  private _find(answer: AnswerParts, part: Item, at: number | undefined, ids: string[], name: unknown): ChatCall {
    const [id] = ids;
    // A call can go on in another choice than it began if not every part names its own.
    if (id !== undefined && !hasCallName(name) && this._choices.isUnclear && answer.callsOf(id).length === 0) {
      const calls = [...this._answers.values()].flatMap((each) => each.callsOf(id));
      const call = calls.find(({ isAgents }) => isAgents !== false) ?? calls[0];
      if (call) answer.adopt(at, id, call);
    }
    // Two calls can share an id, so the index goes first.
    const keys = at === undefined ? ids : answer.callKeys(at, id);
    // The agent's tools are functions.
    const isBuyers = !isItem(part.function) && (isItem(part.custom) || (typeof part.type === 'string' && part.type !== '' && part.type !== 'function'));
    return answer.find({ keys, ids: at === undefined ? [] : ids, at, name, isCall: true, isOpening: keys.length > 0, isBuyers });
  }

  /**
   * Some upstreams give every part of a call a new id. One that repeats the name of the buyer's call before it is more of
   * it, if it can go on there. That holds for a call that is sent at once: `settle` decides it again for one that waits.
   */
  private _readBuyers(call: ChatCall, spot: string, text: string): void {
    const last = this._buyers.get(spot);
    if (call.of) call.of.args?.add(text);
    else if (!call.isRead && last !== call && last?.args && call.args && last.name === call.name && last.args.takes(call.args.text)) {
      call.of = last;
      last.args.add(call.args.text);
    } else if (!call.isRead) this._buyers.set(spot, call);
    call.isRead = true;
  }

  /**
   * At the end of the stream, all parts are put together in the order they came. Those that name no call are more of the
   * buyer's call before them. If they could also be the agent's (`callsAgentTool`), only if they make the buyer's call
   * whole and no call of the agent's was begun when they came or lacks its end. If one was open at least, also only those
   * that the buyer's call needs to be whole. Else they stay hidden, and so does a part that can't go on where it came.
   * Returns the choices with a buyer's call that may lack them.
   */
  settle(callsAgentTool: boolean): Set<unknown> {
    const sums = new Map<ChatCall, Sum>();
    const last = new Map<string, ChatCall | undefined>();
    const buyers = new Map<string, ChatCall>();
    const read = new Set<ChatCall>();
    const agents = new UnfinishedCalls();
    const hidden = new Set<ChatCall>();
    const hiding = new Set<unknown>();
    /** Where the last hidden part came that can go on after each end of arguments, and the last of those with an id. */
    const passed = new Map<string, number>();
    const lost = new Map<string, number>();
    const { isUnclear } = this._choices;
    /** Join a call of the buyer's to the one of its name before it, if it can go on there. */
    const join = (call: ChatCall, spot: string, text: string): void => {
      const before = buyers.get(spot);
      const sum = before && sums.get(before);
      if (!call.isSent) {
        call.of = sum && before.args && call.args && before.name === call.name && sum.all.takes(text) ? before : undefined;
        if (call.of && (sum!.joined.size > 0 || !sum!.own.takes(text))) sum!.joined.set(call, '');
      }
      if (!call.of) buyers.set(spot, call);
    };
    const cameAfter = (parts: Map<string, number>, { around, readAt }: Sum, { end }: Arguments): boolean => around.some((spot) => (parts.get(`${spot} ${end}`) ?? -1) > readAt);
    /** Take note of what was hidden since the last part of a call. */
    const readHidden = (sum: Sum): void => {
      sum.lacksPart ||= cameAfter(lost, sum, sum.all);
      sum.isRivaled ||= cameAfter(passed, sum, sum.needed);
      sum.lacksNeeded ||= cameAfter(lost, sum, sum.needed);
    };
    for (const [index, { call, text, choice, spot, isPlaced, hasId }] of this._fragments.entries()) {
      const spots = this._spotsAround({ choice, spot, isPlaced });
      const isUnknown = call.isAgents === undefined;
      agents.read(call, text);
      if (call.isAgents === false && call.isRead && !read.has(call)) join(call, spot, text);
      read.add(call);
      // Without a choice it is more likely the first than none.
      const owner = isUnknown ? (last.has(spot) ? last.get(spot) : last.get(spot.replace('"none"', '0'))) : call.of ?? call;
      const sum = (owner && sums.get(owner)) ?? newSum(spot, index);
      const isShared = isUnknown && callsAgentTool && this._agents.has(spots);
      const isDoubtful = isShared && agents.isBegun(spots);
      // With no call of the agent's there is nothing to hide.
      if (isUnknown && !owner && isUnclear && !callsAgentTool) {
        call.isAgents = false;
        continue;
      }
      sum.isDoubtful ||= isDoubtful;
      const ends = text.trim() === '' ? undefined : endsBefore(text);
      if (!owner || isDoubtful || (isShared && (!owner.args || (ends && !ends.includes(String(sum.all.end)))))) {
        hidden.add(call);
        hiding.add(choice);
        // Where a choice names no index it can be any. A call that left out its own can be at each.
        const at = (JSON.parse(spot) as unknown[])[1];
        const hiddenAt = [choice, 'each', ...(isPlaced ? [] : ['none'])].flatMap((inChoice) => [at, 'each'].map((each) => JSON.stringify([inChoice, each])));
        for (const parts of hasId ? [passed, lost] : [passed]) hiddenAt.forEach((each) => ends?.forEach((end) => parts.set(`${each} ${end}`, index)));
        // It can also be the start of a call without arguments, while another one is begun.
        if (!hasId && ends?.includes('start')) agents.take(spots);
        continue;
      }
      sums.set(owner, sum);
      readHidden(sum);
      sum.readAt = index;
      const isLoose = isShared && !hasId && agents.isOpen(spots);
      if (isUnknown) {
        sum.more.add(call);
        if (isLoose) sum.loose.add(call);
        if (isShared) spots.forEach((each) => sum.shared.add(each));
        sum.isUnsure ||= isShared && agents.isOpen(spots);
        sum.hasOthers ||= isShared && hasId;
      } else {
        // What a whole call of the agent's can't take could be the buyer's.
        if (call.isAgents && sum.all.isWhole && text.trim() !== '') hiding.add(choice);
        last.set(spot, call.isAgents ? undefined : owner);
        sum.own.add(text);
        if (sum.joined.has(call)) sum.joined.set(call, sum.joined.get(call)! + text);
      }
      if (!isLoose) sum.needed.add(text);
      sum.all.add(text);
      sum.choices.add(choice);
    }
    const unfinished = new Set<unknown>();
    for (const [call, sum] of sums) {
      if (call.isAgents) continue;
      readHidden(sum);
      const { own, needed, all, more, loose, choices, shared, joined } = sum;
      const isOwn = [...more].some((each) => hidden.has(each)) || (shared.size > 0 && (sum.isDoubtful || (loose.size > 0 && (needed.isWhole ? sum.lacksNeeded : sum.isRivaled)) || (own.isWhole && sum.isUnsure) || agents.isBegun(shared) || !(all.isWhole || needed.isWhole)));
      const args = isOwn ? own : shared.size > 0 && needed.isWhole ? needed : all;
      for (const each of more) {
        if (args === all || (args === needed && !loose.has(each))) Object.assign(each, { isAgents: false, of: call });
        else choices.forEach((choice) => hiding.add(choice));
      }
      // What went on only with those parts is no part of the call if they did not complete it.
      let before: { call: ChatCall; args: Arguments } | undefined;
      for (const [each, text] of args.isWhole ? [] : joined) {
        each.of = before?.args.takes(text) ? before.call : undefined;
        if (!each.of) before = { call: each, args: new Arguments() };
        before!.args.add(text);
      }
      if (call.args && (!args.isWhole || sum.lacksPart || (isOwn && sum.hasOthers))) choices.forEach((each) => unfinished.add(each));
    }
    return new Set([...unfinished].filter((choice) => hiding.has(choice) || (isUnclear && hiding.size > 0)));
  }
}

/**
 * Takes the calls of the agent's tools out of a stream. What remains reads as one answer: the parts after such a call
 * move up, and an answer that ended only to call the agent's tools has just ended. A call can be named after its first
 * events, so these wait for the name, with all that follows them. One that never gets a name is dropped, and so are
 * arguments that can't be told from those of an agent's call.
 */
export class AgentCallFilter {
  private readonly _answers = new Map<unknown, AnswerParts>();
  private readonly _waiting: { event: ReadText; parts: Map<Item, Part> }[] = [];
  private _hasUnreadableCall = false;
  private readonly _choices: ChoiceReader;
  private readonly _chatCalls: ChatCalls;

  /** `requestedChoices` is how many answers a chat request asks for. */
  constructor(private readonly _format: RequestFormat, requestedChoices = 1) {
    this._choices = new ChoiceReader(requestedChoices);
    this._chatCalls = new ChatCalls(this._choices, this._answers);
  }

  /** These are asked for every event, so without a copy of the answers. */
  private _some(has: (answer: AnswerParts) => boolean): boolean {
    for (const answer of this._answers.values()) if (has(answer)) return true;
    return false;
  }

  /** Whether the stream called one of the agent's tools so far. */
  get hasAgentCall(): boolean {
    return this._hasUnreadableCall || this._some((answer) => answer.hasAgentCall);
  }

  /** Whether the buyer gets another chat stream than the upstream sent. */
  get changesChat(): boolean {
    return this.hasAgentCall || (this._format === 'openai' && this._some((answer) => answer.hasMoved));
  }

  /** Whether the stream names one of the agent's tools in a call, so that the buyer does not get all of it. */
  get callsAgentTool(): boolean {
    return this._hasUnreadableCall || this._some((answer) => answer.callsAgentTool);
  }

  /** Whether the stream calls one of the buyer's tools, wherever it names it. */
  get callsBuyerTool(): boolean {
    return this._some((answer) => answer.callsBuyerTool);
  }

  /** What the buyer may see of `event` and of the events that waited for it. */
  push(event: string): ReadText[] {
    const read = readEvent(event);
    this._hasUnreadableCall ||= this._namesAgentTool(read);
    this._waiting.push({ event: { text: event, read }, parts: new Map(read.payloads.flatMap((payload) => this._partsOf(payload))) });
    return this._release(false);
  }

  /** What is left at the end of the stream. */
  flush(): ReadText[] {
    if (this._format === 'openai') {
      const cut = this._chatCalls.settle(this.callsAgentTool);
      for (const [choice, answer] of this._answers) answer.isCut = cut.has(choice) || (cut.size > 0 && this._isUnplaced({ index: choice }));
    }
    return this._release(true);
  }

  private _release(isEnded: boolean): ReadText[] {
    const isOpen = ({ parts }: { parts: Map<Item, Part> }): boolean => [...parts.values()].some(({ isAgents }) => isAgents === undefined);
    const firstOpen = isEnded ? -1 : this._waiting.findIndex(isOpen);
    // All at once: taking them out one by one is slow when many wait.
    const ready = this._waiting.splice(0, firstOpen < 0 ? this._waiting.length : firstOpen);
    return ready.flatMap(({ event, parts }) => this._shown(event, parts));
  }

  /** Whether it is unclear which answer a choice is of. */
  private _isUnplaced(choice: Item): boolean {
    return this._choices.isUnclear && !this._choices.isPlaced(choice);
  }

  private _answer(choice?: unknown): AnswerParts {
    const answer = this._answers.get(choice) ?? new AnswerParts();
    this._answers.set(choice, answer);
    return answer;
  }

  private _namesAgentTool({ unreadable }: SseEvent): boolean {
    return unreadable.includes(`"name":"${TOOL_PREFIX}`) || unreadable.includes(`"name": "${TOOL_PREFIX}`);
  }

  /** The parts that a payload tells of, each with the object that does. */
  private _partsOf(payload: Item): [Item, Part][] {
    if (this._format === 'openai') {
      return this._choices.read(payload).flatMap((choice): [Item, Part][] => {
        const answer = this._answer(this._choices.keyOf(choice));
        const { delta } = choice;
        const older = isItem(delta) && isItem(delta.function_call) ? delta.function_call : undefined;
        return [
          ...callsOf(delta).map((call): [Item, Part] => [call, this._chatCalls.read(answer, choice, call)]),
          ...(older ? [[older, answer.find({ keys: ['older field'], name: older.name, isCall: true, isOpening: false })] satisfies [Item, Part]] : []),
        ];
      });
    }
    const reference = this._format === 'anthropic' ? this._blockIn(payload) : this._itemIn(payload);
    return reference ? [[payload, this._answer().find(reference)]] : [];
  }

  private _blockIn({ type, index, content_block: block, delta }: Item): Reference | undefined {
    if (type !== 'content_block_start' && type !== 'content_block_delta' && type !== 'content_block_stop') return undefined;
    const at = isNumber(index) ? index : undefined;
    const isOpening = type === 'content_block_start';
    const isCall = isOpening ? isItem(block) && (block.type === 'tool_use' || isInternal(block)) : type === 'content_block_stop' ? at === undefined : isItem(delta) && delta.type === 'input_json_delta';
    return { keys: placeKey(at), at, name: isItem(block) ? block.name : undefined, isCall, isOpening };
  }

  private _itemIn(payload: Item): Reference | undefined {
    const { output } = resultOf(payload);
    const isCallItem = (item: Item): boolean => item.type === 'function_call' || isInternal(item);
    // The whole output can be the first to name a call.
    for (const [at, item] of (Array.isArray(output) ? output : []).entries()) {
      if (!isItem(item) || !isCallItem(item)) continue;
      const ids = idsOf(item.id, item.call_id);
      const keys = ids.some((id) => this._answer().knows(id)) ? ids : [...ids, ...placeKey(at)];
      this._answer().find({ keys, name: item.name, isCall: true, isOpening: true });
    }
    const item = isItem(payload.item) ? payload.item : undefined;
    const at = isNumber(payload.output_index) ? payload.output_index : undefined;
    const isCall = item ? isCallItem(item) : isInternal(payload) || (typeof payload.type === 'string' && payload.type.startsWith('response.function_call_arguments.'));
    const keys = [...placeKey(at), ...idsOf(item?.id, item?.call_id, payload.item_id, payload.call_id)];
    return isCall || keys.length > 0 ? { keys, at, name: (item ?? payload).name, isCall, isOpening: item !== undefined } : undefined;
  }

  private _shown({ text, read }: ReadText, parts: Map<Item, Part>): ReadText[] {
    const { data, names, payload, payloads } = read;
    if (payloads.length === 0) {
      // A cut-off event may be a part of the agent's call. Plain text and errors are not.
      const isAgents = this._namesAgentTool(read) || (this.hasAgentCall && data.some(isFragment) && !names.some(isFailureType));
      return isAgents ? [] : [{ text, read }];
    }
    const shown = payloads.map((each) => (this._format === 'openai' ? this._shownChunk(each, parts) : this._shownPayload(each, parts.get(each))));
    if (shown.every((each, index) => each === payloads[index]) && !this._namesAgentTool(read)) return [{ text, read }];
    const texts = payload && shown[0] ? [withPayload(text, shown[0])] : [
      ...shown.filter(isItem).map((each) => eventText(this._format !== 'openai' && typeof each.type === 'string' ? each.type : null, each)),
      ...(data.includes('[DONE]') ? ['data: [DONE]\n\n'] : []),
    ];
    return texts.map((each) => ({ text: each, read: readEvent(each) }));
  }

  /** A chat chunk without the agent's calls. Undefined if it had nothing else. */
  private _shownChunk(payload: Item, parts: Map<Item, Part>): Item | undefined {
    if (!Array.isArray(payload.choices)) return payload;
    const before = payload.choices as unknown[];
    const choices = before.map((choice) => {
      if (!isItem(choice)) return choice;
      const answer = this._answer(this._choices.keyOf(choice));
      const { tool_calls: _calls, function_call: older, ...rest } = isItem(choice.delta) ? choice.delta : {};
      const calls = callsOf(choice.delta);
      const left = calls.flatMap((call) => {
        const part: ChatCall = parts.get(call)!;
        if (part.isAgents !== false) {
          answer.hasAgentCall = true;
          return [];
        }
        part.isSent = true;
        const place = isNumber(call.index) ? answer.placeOf(part.of ?? part, call.index, true) : undefined;
        return [place === undefined || place === call.index ? call : { ...call, index: place }];
      });
      const hidesOlder = isItem(older) && parts.get(older)!.isAgents !== false;
      answer.hasAgentCall ||= hidesOlder;
      const callsBuyerTool = answer.callsBuyerTool || (this._isUnplaced(choice) && this.callsBuyerTool);
      const endsForAgent = answer.hasAgentCall && !callsBuyerTool && (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call');
      const reason = endsForAgent ? 'stop' : answer.isCut && (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call' || choice.finish_reason === 'stop') ? 'length' : choice.finish_reason;
      if (reason === choice.finish_reason && !hidesOlder && left.length === calls.length && left.every((call, index) => call === calls[index])) return choice;
      const delta = { ...rest, ...(left.length > 0 ? { tool_calls: left } : {}), ...(older !== undefined && !hidesOlder ? { function_call: older } : {}) };
      return { ...choice, delta, finish_reason: reason };
    });
    if (choices.every((choice, index) => choice === before[index])) return payload;
    const isEmpty = (choice: unknown): boolean => isItem(choice) && !choice.finish_reason && !choice.error && Object.values(choice.delta ?? {}).every((value) => value === null || value === '');
    return !isItem(payload.usage) && !payload.error && choices.every(isEmpty) ? undefined : { ...payload, choices };
  }

  /** A payload of a Messages or Responses stream without the agent's calls. Undefined if it is a part of one. */
  private _shownPayload(payload: Item, part: Part | undefined): Item | undefined {
    const answer = this._answer();
    if (part && part.isAgents !== false) {
      answer.hasAgentCall = true;
      return undefined;
    }
    const position = this._format === 'anthropic' ? 'index' : 'output_index';
    const at = payload[position];
    if (part && isNumber(at)) {
      const place = answer.placeOf(part, at, false);
      return place === at ? payload : { ...payload, [position]: place };
    }
    if (this._format === 'openai-responses') {
      const result = resultOf(payload);
      // The whole output can leave out a name that an event before it gave, and the ids too: then the place tells the call.
      const isUnnamed = (item: unknown, at: number): item is Item => {
        if (!isItem(item) || item.type !== 'function_call' || hasCallName(item.name)) return false;
        const ids = idsOf(item.id, item.call_id);
        return answer.isAgents(ids.length > 0 ? ids : placeKey(at));
      };
      const output = Array.isArray(result.output) ? (result.output as unknown[]) : [];
      const named = output.some(isUnnamed) ? { ...result, output: output.map((item, at) => (isUnnamed(item, at) ? { ...item, name: TOOL_PREFIX } : item)) } : result;
      const shown = stripInternalToolCalls(named, this._format);
      if (shown === result) return payload;
      return result === payload ? shown : { ...payload, response: shown };
    }
    const endsForAgent = answer.hasAgentCall && !answer.callsBuyerTool && isItem(payload.delta) && payload.delta.stop_reason === 'tool_use';
    return endsForAgent ? { ...payload, delta: { ...(payload.delta as Item), stop_reason: 'end_turn' } } : payload;
  }
}

/** A whole stream without the calls of the agent's tools, and the filter that read it. */
export function filterStream(body: Uint8Array, format: RequestFormat, requestedChoices = 1): { events: ReadText[]; calls: AgentCallFilter } {
  const calls = new AgentCallFilter(format, requestedChoices);
  const buffer = createSseEventBuffer();
  const events = [...buffer.push(body), ...buffer.flush()].flatMap((event) => calls.push(event));
  return { events: [...events, ...calls.flush()], calls };
}
