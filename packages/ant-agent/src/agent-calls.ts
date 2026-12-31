import { choiceOf, createSseEventBuffer, eventText, isFailureType, isFragment, isItem, parseObject, readEvent, resultOf, withPayload, type Item, type ReadText, type SseEvent } from './sse-parser.js';
import { chatCallName, hasCallName, isInternal, stripInternalToolCalls, TOOL_PREFIX, type RequestFormat } from './tools.js';

/** The arguments that the parts of a chat call add up to. */
class Arguments {
  text = '';
  /** Whether they are a whole object. */
  isWhole = false;

  add(more: string): void {
    this.text += more;
    // Read only where an object can end: a long call has many parts.
    if (more.trim() !== '') this.isWhole = more.trimEnd().endsWith('}') && parseObject(this.text) !== undefined;
  }
}

/** A tool call, or another part with a place in the answer. Whose call it is stays open until its name is known. In chat, `args` is what a function has of its arguments, `all` the same with those of the calls that are more of it, and `of` the buyer's call that this one is more of. */
interface Part { isAgents?: boolean; place?: number; name?: unknown; args?: Arguments; all?: Arguments; of?: Part; isRead?: boolean }

/** Chat calls whose place in the answer is not certain: a part without a name could be more of one. */
class LooseCalls {
  private readonly _calls = new Set<Part>();
  private readonly _open = new Set<Part>();

  add(part: Part): void {
    this._calls.add(part);
    this._open.add(part);
  }

  /** Whether one that can be the agent's, or that is if `isSure`, still lacks arguments. Those `placed` do have their place. */
  hasOpen(placed?: ReadonlySet<Part>, isSure = false): boolean {
    for (const part of this._open) {
      if (part.isAgents === false || part.args?.isWhole) this._open.delete(part);
      else if (!placed?.has(part) && (part.isAgents || !isSure)) return true;
    }
    return false;
  }

  /** Whether one can be the agent's. */
  hasAny(placed: ReadonlySet<Part>): boolean {
    return [...this._calls].some((part) => part.isAgents !== false && !placed.has(part));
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
  /** The chat calls at each index, in their order. */
  private readonly _at = new Map<number, Set<Part>>();
  /** The chat calls that have an index, and those that opened without one: more of them can come at any. */
  private readonly _placed = new Set<Part>();
  private readonly _unindexed = new LooseCalls();
  /** The buyer's call that came last at each index. */
  private readonly _buyers = new Map<number, Part>();
  private _doubtful = 0;
  /** Whether the buyer gets a chat call without its end, because it could be the agent's. */
  isCut = false;
  /** Whether a part has another place in what the buyer gets. */
  hasMoved = false;
  private readonly _removed = new Set<number>();
  private readonly _taken = new Set<number>();

  /** `_unplaced` are the chat calls of every choice that opened without naming theirs. */
  constructor(private readonly _unplaced: LooseCalls) {}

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
  private _callsOf(id: string): Part[] {
    return [this._parts.get(id), ...(this._byId.get(id) ?? [])].filter((part) => part !== undefined);
  }

  /** A call with `id` that can be the agent's. */
  agentsCall(id: string): Part | undefined {
    return this._callsOf(id).find((part) => part.isAgents !== false);
  }

  /** Take `part`, a call of another choice, for the one that `id` means at the index `at`, unless this choice has its own. */
  adopt(at: number | undefined, id: string, part: Part): void {
    const key = at === undefined ? id : `at ${at} ${id}`;
    if (at === undefined ? this._callsOf(id).length === 0 : !this._parts.has(key)) this._parts.set(key, part);
  }

  /** Whether a part without a name could be more of a call without a certain place. */
  hasLooseCall(): boolean {
    return this._unindexed.hasOpen(this._placed) || this._unplaced.hasOpen(this._placed);
  }

  /** A key for a part at the index `at` that could be more of the call there, or of another one: `settle` decides. Undefined if the call there says whose it is, or waits for its own name. */
  doubtfulKey(at: number, isPlaced: boolean): string | undefined {
    const last = this._parts.get(`at ${at}`);
    return !last || last.isAgents === false || (last.isAgents && !isPlaced) ? `doubtful ${this._doubtful++}` : undefined;
  }

  /** Read what a part of a chat stream says of `part`, the call it belongs to. One that `isDoubtful` is not the call that later parts go on with. */
  read(part: Part, call: Item, at: number | undefined, id: string | undefined, isDoubtful: boolean): void {
    const more = isItem(call.function) ? (typeof call.function.arguments === 'string' ? call.function.arguments : '') : undefined;
    if (more !== undefined) (part.args ??= new Arguments()).add(more);
    if (hasCallName(chatCallName(call))) part.name ??= chatCallName(call);
    if (at === undefined) {
      if (id !== undefined || part.name !== undefined) this._unindexed.add(part);
      return;
    }
    if (!isDoubtful) this._parts.set(`at ${at}`, part);
    this._at.set(at, (this._at.get(at) ?? new Set()).add(part));
    this._placed.add(part);
    if (id !== undefined) this._identified.add(part);
    if (part.isAgents !== false) return;
    // Some upstreams give every part of a call a new id. One that repeats the name of the buyer's call before it is more of it, unless that call is whole or this begins one.
    const last = this._buyers.get(at);
    const isMore = !part.isRead && last !== part && last?.all !== undefined && last.all.text !== '' && !last.all.isWhole && last.name === part.name && !part.args?.text.trimStart().startsWith('{');
    if (isMore) part.of = last;
    else if (!part.isRead) this._buyers.set(at, part);
    if (part.args) ((part.of ?? part).all ??= new Arguments()).add(part.isRead ? more ?? '' : part.args.text);
    part.isRead = true;
  }

  /**
   * At the end of the stream: chat calls that never got a name are more of the buyer's call before them. If they could be
   * of a call of the agent's (`hasAgents`), only until that call is whole, and only if the agent's need no more
   * (`isAgentsOpen`). Else they stay hidden. Returns whether any do, and whether the buyer gets a call without its end.
   */
  settle(hasAgents: boolean, isAgentsOpen: boolean): { hides: boolean; isUnfinished: boolean } {
    const settled = { hides: false, isUnfinished: false };
    const hasLoose = this._unindexed.hasAny(this._placed) || this._unplaced.hasAny(this._placed);
    const isLooseOpen = this.hasLooseCall();
    for (const [at, parts] of this._at) {
      const isShared = hasAgents || hasLoose || this._removed.has(at);
      const isOpen = isAgentsOpen || isLooseOpen || [...parts].some(({ isAgents, args }) => isAgents && args && !args.isWhole);
      const calls = new Map<Part, { all: Arguments; more: Part[] }>();
      let last: Part | undefined;
      for (const part of parts) {
        if (part.isAgents !== undefined) last = part.isAgents ? undefined : part.of ?? part;
        const call = last && (calls.get(last) ?? { all: new Arguments(), more: [] });
        if (part.isAgents === undefined) {
          if (!call || (isShared && (!last?.args || call.all.isWhole))) {
            settled.hides = true;
            continue;
          }
          call.more.push(part);
        }
        if (!call) continue;
        calls.set(last!, call);
        call.all.add(part.args?.text ?? '');
      }
      for (const [call, { all, more }] of calls) {
        const isBuyers = !isShared || (!isOpen && all.isWhole);
        if (isBuyers) more.forEach((part) => Object.assign(part, { isAgents: false, of: call }));
        else settled.hides ||= more.length > 0;
        settled.isUnfinished ||= call.args !== undefined && !(isBuyers ? all : call.all)?.isWhole;
      }
    }
    return settled;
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

  /** Where a part stands in what the buyer gets: fixed once its first event is sent. `isDense` counts the parts sent, else a part moves up by the agent's calls before it. */
  placeOf(of: Part, at: number, isDense: boolean): number {
    const part = of.of ?? of;
    if (part.place === undefined) {
      part.place = isDense ? this._taken.size : at - [...this._removed].filter((each) => each < at).length;
      while (this._taken.has(part.place)) part.place += 1;
      this._taken.add(part.place);
    }
    this.hasMoved ||= part.place !== at;
    return part.place;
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
  /** The chat calls of every choice, and those that opened without naming theirs. */
  private readonly _calls = new LooseCalls();
  private readonly _unplaced = new LooseCalls();
  /** Whether a chat stream has several choices, and parts that don't name theirs. */
  private _hasChoices = false;
  private _isChoiceMissing = false;

  constructor(private readonly _format: RequestFormat) {}

  /** Whether the stream called one of the agent's tools so far. */
  get hasAgentCall(): boolean {
    return this._hasUnreadableCall || [...this._answers.values()].some((answer) => answer.hasAgentCall);
  }

  /** Whether the buyer gets another chat stream than the upstream sent. */
  get changesChat(): boolean {
    return this.hasAgentCall || (this._format === 'openai' && [...this._answers.values()].some((answer) => answer.hasMoved));
  }

  /** Whether the stream names one of the agent's tools in a call, so that the buyer does not get all of it. */
  get callsAgentTool(): boolean {
    return this._hasUnreadableCall || [...this._answers.values()].some((answer) => answer.callsAgentTool);
  }

  /** Whether the stream calls one of the buyer's tools, wherever it names it. */
  get callsBuyerTool(): boolean {
    return [...this._answers.values()].some((answer) => answer.callsBuyerTool);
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
    const isMixed = this._hasChoices && this._isChoiceMissing;
    const settled = [...this._answers.values()].map((answer) => ({ answer, ...answer.settle(isMixed && this.callsAgentTool, isMixed && this._calls.hasOpen(undefined, true)) }));
    const hidesAny = settled.some(({ hides }) => hides);
    for (const { answer, hides, isUnfinished } of settled) answer.isCut = isUnfinished && (hides || (isMixed && hidesAny));
    return this._release(true);
  }

  private _release(isEnded: boolean): ReadText[] {
    const isOpen = ({ parts }: { parts: Map<Item, Part> }): boolean => [...parts.values()].some(({ isAgents }) => isAgents === undefined);
    const firstOpen = isEnded ? -1 : this._waiting.findIndex(isOpen);
    // All at once: taking them out one by one is slow when many wait.
    const ready = this._waiting.splice(0, firstOpen < 0 ? this._waiting.length : firstOpen);
    return ready.flatMap(({ event, parts }) => this._shown(event, parts));
  }

  private _answer(choice?: unknown): AnswerParts {
    const answer = this._answers.get(choice) ?? new AnswerParts(this._unplaced);
    this._answers.set(choice, answer);
    return answer;
  }

  private _namesAgentTool({ unreadable }: SseEvent): boolean {
    return unreadable.includes(`"name":"${TOOL_PREFIX}`) || unreadable.includes(`"name": "${TOOL_PREFIX}`);
  }

  /**
   * What a part of a chat call without a name is known by, in the choice `answer`. If it could be more of several calls,
   * because it or one of them does not say its place, it waits for the end of the stream.
   */
  private _unnamedKeys(answer: AnswerParts, at: number | undefined, id: string | undefined, isPlaced: boolean): Pick<Reference, 'keys' | 'isOpening'> & { isDoubtful?: boolean } {
    const isMixed = this._hasChoices && this._isChoiceMissing;
    if (id !== undefined) {
      const others = isMixed ? [...this._answers.values()].filter((each) => each !== answer) : [];
      const owner = others.map((each) => each.agentsCall(id)).find((part) => part !== undefined);
      if (owner) answer.adopt(at, id, owner);
      return { keys: at === undefined ? [id] : answer.callKeys(at, id), isOpening: true };
    }
    const isDoubtful = answer.hasLooseCall() || (!isPlaced && isMixed && this._calls.hasOpen());
    if (at === undefined) return { keys: [], isOpening: isDoubtful };
    const doubtful = isDoubtful ? answer.doubtfulKey(at, isPlaced || !isMixed) : undefined;
    return { keys: doubtful ? [doubtful] : answer.callKeys(at, undefined), isOpening: true, isDoubtful: doubtful !== undefined };
  }

  /** The call that a part of a chat stream belongs to. */
  private _chatCall(answer: AnswerParts, call: Item, isPlaced: boolean): Part {
    const at = isNumber(call.index) ? call.index : undefined;
    // Two calls can share an id, so the index goes first.
    const ids = idsOf(call.id);
    const name = chatCallName(call);
    const isNamed = hasCallName(name);
    const named = at === undefined ? ids : answer.callKeys(at, ids[0]);
    const { keys, isOpening, isDoubtful = false } = isNamed ? { keys: named, isOpening: named.length > 0 } : this._unnamedKeys(answer, at, ids[0], isPlaced);
    // The agent's tools are functions.
    const isBuyers = !isItem(call.function) && (isItem(call.custom) || (typeof call.type === 'string' && call.type !== '' && call.type !== 'function'));
    const part = answer.find({ keys, ids: at === undefined ? [] : ids, at, name, isCall: true, isOpening, isBuyers });
    answer.read(part, call, at, ids[0], isDoubtful);
    if (part.isAgents !== false && (isNamed || ids.length > 0)) {
      this._calls.add(part);
      if (!isPlaced && (isNamed || part.isAgents === undefined)) this._unplaced.add(part);
    }
    return part;
  }

  /** The parts that a payload tells of, each with the object that does. */
  private _partsOf(payload: Item): [Item, Part][] {
    if (this._format === 'openai') {
      const choices = Array.isArray(payload.choices) ? payload.choices.filter(isItem) : [];
      this._isChoiceMissing ||= choices.some(({ index }) => !isNumber(index));
      this._hasChoices ||= choices.length > 1 || choices.some((choice) => choiceOf(choice) !== 0);
      return choices.flatMap((choice): [Item, Part][] => {
        const answer = this._answer(choiceOf(choice));
        const { delta } = choice;
        const older = isItem(delta) && isItem(delta.function_call) ? delta.function_call : undefined;
        return [
          ...callsOf(delta).map((call): [Item, Part] => [call, this._chatCall(answer, call, isNumber(choice.index))]),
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
      const answer = this._answer(choiceOf(choice));
      const { tool_calls: _calls, function_call: older, ...rest } = isItem(choice.delta) ? choice.delta : {};
      const calls = callsOf(choice.delta);
      const left = calls.flatMap((call) => {
        const part = parts.get(call)!;
        if (part.isAgents !== false) {
          answer.hasAgentCall = true;
          return [];
        }
        const place = isNumber(call.index) ? answer.placeOf(part, call.index, true) : undefined;
        return [place === undefined || place === call.index ? call : { ...call, index: place }];
      });
      const hidesOlder = isItem(older) && parts.get(older)!.isAgents !== false;
      answer.hasAgentCall ||= hidesOlder;
      const endsForAgent = answer.hasAgentCall && !answer.callsBuyerTool && (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call');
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
export function filterStream(body: Uint8Array, format: RequestFormat): { events: ReadText[]; calls: AgentCallFilter } {
  const calls = new AgentCallFilter(format);
  const buffer = createSseEventBuffer();
  const events = [...buffer.push(body), ...buffer.flush()].flatMap((event) => calls.push(event));
  return { events: [...events, ...calls.flush()], calls };
}
