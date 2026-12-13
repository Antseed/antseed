import { createHash } from 'node:crypto'
import { isSafeProbe } from '@antseed/node/payments'
import { ADJECTIVES, COMPONENTS, ITEMS, MATERIALS, PREPOSITIONS, ROLES, STATUSES, TOPICS, UNITS, VERBS, WEEKDAYS, TextWriter } from '../shared/ordinary-text.js'
import type { OutputRequestThinking } from '../shared/output-usage.js'
import type { VerifierProbePath } from '../shared/signed-seller-request.js'

/**
 * The billing check's prompts: an agent-style conversation pinned to one seller. A system prompt (16,000 to 18,500
 * characters, about 4,000 to 5,000 tokens) led by a fresh nonce near character 0, so no earlier request shares any
 * prefix with the first call, describing one of several ordinary workspaces; then user turns that each append a tool
 * result of one of several shapes and a question for one value in it (about 950 characters and ~420 tokens a turn,
 * about 3,050 characters and ~1,300 tokens a long turn). The seller's answer is appended before the next turn, so every
 * prompt is a strict prefix of the next, as a coding agent's prompts are. No opening, line or question is fixed text a
 * seller could match to tell the check apart from a buyer's conversation (`../shared/ordinary-text.ts`). Every text is
 * drawn from a SHA-256 stream of its seed, so the auditor that asked and anyone checking its record rebuild the same
 * bytes, and every line of it is text every honest tokenizer of the audited families counts alike (`isSafeProbe`).
 */

/** A conversation as its texts in order: the system prompt, then each user turn and the answer after it. */
export interface BillingPromptView {
  system: string
  /** The last turn's `answer` is not sent: the request asks for it. */
  turns: ReadonlyArray<{ user: string; answer: string }>
}

/** One user turn and the value its question asks for. */
export interface BillingTurn {
  text: string
  expect: string
}

/** A view with everything after a share of its characters changed, and that share. */
export interface BillingEdit {
  view: BillingPromptView
  /** The share of the view's characters left unchanged, in [0, 1]. */
  kept: number
}

/** A deterministic stream of 32-bit numbers from a seed: SHA-256 chained over itself. */
export function billingStream(seed: string): () => number {
  let state = createHash('sha256').update(seed).digest()
  return () => {
    state = createHash('sha256').update(state).digest()
    return state.readUInt32BE(0)
  }
}

/** The 16 hex digits that lead a session's system prompt, from the session's seed. */
export function billingNonce(seed: string): string {
  return createHash('sha256').update(`billing-nonce-${seed}`).digest('hex').slice(0, 16)
}

/** A writer of ordinary text drawn from the SHA-256 stream of `seed`. */
function writerOf(seed: string): TextWriter {
  const next = billingStream(seed)
  return new TextWriter((max) => next() % max)
}

/**
 * The most characters that stand before the nonce on line 1 of a system prompt (the longest of its prefixes), so the
 * nonce stays near character 0 and every session's first call shares no more than these with an earlier request.
 */
export const NONCE_PREFIX_MAX_CHARS = 5
/** What may stand before the nonce on line 1: at most `NONCE_PREFIX_MAX_CHARS` characters, never `#` (which `mutateLines` leads with). */
const NONCE_PREFIXES = Object.freeze(['', 'ID ', 'Ref ', 'Ctx ', 'Run ', 'Doc ', 'Job ', 'Key ', 'Log ', 'Tag ', 'Case ', 'Task ',
  'Work ', 'Desk ', 'Spec ', 'Note ', 'File ', 'Proj ', 'Area ', 'Zone ', 'Item ', 'Unit ', 'Plan ', 'Code '])
const NONCE_SEPARATORS = Object.freeze(['. ', ' - ', ': ', ', ', ' | ', '; '])

// The words of line 1: who the assistant is and how it answers.
const ACTS = Object.freeze(['Act as', 'Work as', 'Serve as', 'You are', 'Be', 'Play', 'Stand in as', 'Operate as', 'Behave as', 'Help out as',
  'Take the seat of', 'Step in as', 'Pose as', 'Function as', 'Run things as', 'Think like'])
const ARTICLES = Object.freeze(['a', 'the', 'our', 'their', 'one'])
const GROUPS = Object.freeze(['team', 'crew', 'desk', 'group', 'office', 'unit', 'shop', 'studio', 'lab', 'squad', 'bureau', 'cell', 'guild',
  'branch', 'section', 'wing', 'pod', 'hub', 'floor', 'yard', 'depot', 'station', 'room', 'line', 'circle', 'board', 'works', 'center'])
const SHIFTS = Object.freeze(['on shift', 'for sprint', 'in week', 'for cycle', 'on rota', 'in batch', 'for round', 'on watch', 'in term',
  'for phase', 'on run', 'for wave'])
const REPLIES = Object.freeze(['reply', 'answer', 'respond', 'write back', 'return', 'come back', 'get back', 'report back', 'send back',
  'say', 'state', 'type', 'report', 'post', 'text back', 'call out', 'note down', 'put down'])
const MANNERS = Object.freeze(['', '', '', ' tersely', ' briefly', ' plainly', ' curtly', ' concisely', ' directly', ' simply', ' flatly',
  ' crisply', ' at once', ' quickly', ' in short', ' bluntly', ' tightly', ' quietly', ' promptly', ' cleanly', ' sparingly', ' dryly'])
const WITH = Object.freeze(['with', 'using', 'giving', 'by giving', 'by sending', 'stating', 'quoting', 'naming', 'citing', 'via'])
const ONLY = Object.freeze(['only', 'just', 'solely', 'merely', 'simply', 'purely', 'strictly', 'exactly', 'exclusively', 'plainly'])
const THE = Object.freeze(['the', 'one', 'that', 'a single', 'the one', 'its', 'the lone', 'each'])
const QUALITIES = Object.freeze(['', '', '', 'bare ', 'single ', 'plain ', 'exact ', 'raw ', 'short ', 'final ', 'lone ', 'clean ', 'whole ',
  'literal ', 'true ', 'actual ', 'stored ', 'current ', 'listed '])
const VALUE_WORDS = Object.freeze(['number', 'value', 'figure', 'integer', 'total', 'amount', 'count', 'reading', 'digits', 'result',
  'answer', 'quantity', 'entry', 'setting', 'level', 'score', 'tally', 'limit', 'measure', 'stat'])
const ASKS = Object.freeze(['asks for', 'wants', 'needs', 'names', 'requests', 'seeks', 'is after', 'looks for', 'calls for', 'expects',
  'points to', 'picks', 'queries', 'means', 'hunts for', 'is chasing', 'cares about', 'brings up'])
const REPLY_ENDINGS = Object.freeze(['.', '.', '.', '!', ', nothing else.', '; omit prose.', '; skip the rest.', ', drop extras.', ' - stop there.',
  ' (bare).', '; skip preamble.', ', plain text.', '; avoid markdown.', '; that is all.', ' and stop.', ', then stop.', ' without units.',
  ' with zero lead-in.', '; trim filler.', '; hold notes.', ' - keep it bare.', ', cut recap.', '; nothing around it.', ', skip chatter.'])
const FORMATS = Object.freeze(['as digits', 'in digits', 'as plain digits', 'without units', 'no units', 'unformatted',
  'on one line', 'plain text', 'in numerals', 'no symbols', 'as is', 'verbatim', 'raw', 'no padding', 'numerals only', 'bare digits'])
const ASKERS = Object.freeze(['whoever asks', 'the caller', 'the user', 'each asker', 'the operator', 'the requester', 'the agent',
  'the reviewer', 'the lead', 'the client'])
const NO_WORDS = Object.freeze(['No prose', 'No essays', 'No fluff', 'No lists', 'No context', 'No caveats',
  'No lead-in', 'No markup', 'No hedging', 'No steps', 'No recap', 'No extra', 'No filler', 'No notes'])
const NO_SEPS = Object.freeze([': ', '; ', ' - ', '. '])
const HELP_VERBS = Object.freeze(['You help', 'You assist', 'You back', 'You support', 'You aid', 'You staff'])

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)
/** Something said in passing about a shift or a cycle, with its number. */
const shiftOf = (w: TextWriter): string => `${w.one(SHIFTS)} ${w.int(2, 999)}`

const POINTS = Object.freeze(['keep to the point', 'stay on task', 'be brief', 'stay short', 'keep it tight', 'be exact', 'stay terse',
  'be quick', 'keep it lean'])
const WHO_NOW = Object.freeze(['is who you are now', 'is your part here', 'is your job today', 'is the role', 'is you for now', 'is your seat',
  'is your hat', 'is the brief'])
const KEEPS = Object.freeze(['Keep', 'Hold', 'Limit', 'Trim', 'Cut', 'Pare', 'Restrict', 'Narrow', 'Shrink', 'Reduce'])
const REPLY_NOUNS = Object.freeze(['replies', 'answers', 'each reply', 'every answer', 'output', 'responses', 'your text', 'each turn',
  'all output', 'what you send'])
const SKIPS = Object.freeze(['Skip', 'Drop', 'Omit', 'Leave out', 'Cut', 'Spare us', 'Avoid', 'Forgo', 'Lose', 'Strip'])
const EXTRAS = Object.freeze(['any explanation', 'the reasoning', 'all context', 'the working', 'every caveat', 'the preamble', 'side notes',
  'small talk', 'any summary', 'the steps', 'the framing', 'pleasantries'])
const EACHES = Object.freeze(['For each', 'On every', 'With each', 'After any', 'To each', 'For any', 'On each', 'Per'])
const QUESTION_NOUNS = Object.freeze(['question', 'ask', 'query', 'request', 'prompt', 'lookup', 'check', 'ping', 'turn'])
const SUFFICES = Object.freeze(['will do', 'is enough', 'suffices', 'is plenty', 'covers it', 'is fine', 'works', 'fits', 'does it'])
const WHOLE_REPLY = Object.freeze(['is the answer', 'is your reply', 'is all to send', 'is the reply', 'is it', 'counts as done', 'ends the turn', 'is enough'])
const STOPS = Object.freeze(['and stop there', 'then stop', 'and end it', 'then halt', 'and leave it', 'and be done', 'then quit'])
const OUTPUTS = Object.freeze(['Output', 'Emit', 'Print', 'Send', 'Write', 'Give', 'Return', 'Produce', 'Show', 'Supply'])
const HOLDS = Object.freeze(['hold', 'carry', 'are', 'contain', 'give', 'show', 'bear', 'list'])
const FEWER = Object.freeze(['words or fewer', 'words at most', 'tokens or less', 'terms max', 'words tops', 'tokens at most'])

/** Who the assistant is: one of several sentences, each a few picks apart. */
function roleSentence(w: TextWriter): string {
  const adjective = w.one(ADJECTIVES)
  const role = w.one(ROLES)
  switch (w.below(8)) {
    case 0: return `${w.one(ACTS)} ${w.one(ARTICLES)} ${adjective} ${role} ${w.one(PREPOSITIONS)} ${w.name()} ${w.one(GROUPS)}.`
    case 1: return `${w.name()} ${w.one(GROUPS)} ${shiftOf(w)}; ${w.one(ACTS).toLowerCase()} ${w.one(ARTICLES)} ${role}.`
    case 2: return `${w.one(HELP_VERBS)} ${w.name()} as ${w.one(ARTICLES)} ${adjective} ${role} ${shiftOf(w)}.`
    case 3: return `Role: ${role} (${adjective}), ${w.name()} ${w.one(GROUPS)}, ${w.date()}.`
    case 4: return `${capital(w.one(GROUPS))} ${w.name()} needs ${w.one(ARTICLES)} ${role} ${w.one(PREPOSITIONS)} ${w.code()}.`
    case 5: return `As ${w.one(ARTICLES)} ${role} for ${w.name()} ${shiftOf(w)}, ${w.one(POINTS)}.`
    case 6: return `${w.one(ACTS)} ${w.name()}, ${w.one(ARTICLES)} ${adjective} ${role} ${w.one(PREPOSITIONS)} ${w.one(GROUPS)} ${w.int(2, 99)}.`
    default: return `${capital(role)} ${w.name()} ${w.one(PREPOSITIONS)} ${w.one(GROUPS)} ${w.code()} ${w.one(WHO_NOW)}.`
  }
}

const WHEN_WORDS = Object.freeze(['When', 'Whenever', 'If', 'Once', 'Each time', 'Any time'])
const ASK_TRIGGERS = Object.freeze(['asks', 'checks', 'writes', 'queries', 'pings', 'calls', 'sends a turn', 'prompts'])
const FOR_WORDS = Object.freeze(['for', 'to', 'per', 'with', 'toward', 'back to'])
const ORM_ATTRS = Object.freeze(['@default', '@init', '@fallback', '@seed', '@min', '@max', '@len', '@limit'])

/** How the assistant answers: with only the short value asked, said in one of many phrasings, a pick every few words. */
function replySentence(w: TextWriter): string {
  const reply = w.one(REPLIES)
  const manner = w.one(MANNERS)
  const value = `${w.one(QUALITIES)}${w.one(VALUE_WORDS)}`
  const ending = w.one(REPLY_ENDINGS)
  switch (w.below(14)) {
    case 0: return `${capital(reply)}${manner} ${w.one(WITH)} ${w.one(ONLY)} ${w.one(THE)} ${value} ${w.name()} ${w.one(ASKS)}${ending}`
    case 1: return `${w.name()} ${w.one(ASKS)} one ${value}; ${reply}${manner} ${w.one(WITH)} it ${w.one(ONLY)}${ending}`
    case 2: return `${w.one(WHEN_WORDS)} ${w.one(ASKERS)} ${w.one(ASK_TRIGGERS)}, ${reply}${manner} ${w.one(WITH)} ${w.one(THE)} ${value}${ending}`
    case 3: return `${w.one(KEEPS)} ${w.one(REPLY_NOUNS)} to ${w.one(THE)} ${value} ${w.one(FORMATS)}${ending}`
    case 4: return `${w.one(NO_WORDS)}${w.one(NO_SEPS)}${reply}${manner} ${w.one(WITH)} ${w.one(THE)} ${value} ${w.one(FORMATS)}${ending}`
    case 5: return `${capital(w.one(ONLY))} ${w.one(THE)} ${value} (${w.one(FORMATS)}) ${w.one(FOR_WORDS)} ${w.name()}${ending}`
    case 6: return `${w.one(OUTPUTS)} ${w.one(ONLY)} ${w.one(THE)} ${value} ${w.one(ASKERS)} ${w.one(ASKS)}${ending}`
    case 7: return `${capital(w.one(REPLY_NOUNS))} ${w.one(HOLDS)} one ${value} ${w.one(FORMATS)}${ending}`
    case 8: return `${capital(reply)} in ${w.int(1, 9)} ${w.one(FEWER)}: ${w.one(THE)} ${value} ${w.name()} ${w.one(ASKS)}${ending}`
    case 9: return `${w.one(SKIPS)} ${w.one(EXTRAS)} and ${reply}${manner} ${w.one(WITH)} ${w.one(THE)} ${value}${ending}`
    case 10: return `${w.one(EACHES)} ${w.one(QUESTION_NOUNS)} from ${w.name()}, ${reply} ${w.one(ONLY)} ${w.one(THE)} ${value}${ending}`
    case 11: return `${capital(reply)}${manner}; ${w.one(THE)} ${value} ${w.one(SUFFICES)}${w.chance(2) ? '.' : '!'}`
    case 12: return `${w.one(NO_WORDS)}${w.one(NO_SEPS)}${capital(w.one(THE))} ${value} ${w.one(FORMATS)} ${w.one(WHOLE_REPLY)}${w.chance(2) ? '.' : '!'}`
    default: return `${w.one(OUTPUTS)} ${w.name()} ${w.one(THE)} ${value} ${w.one(FORMATS)}, ${w.one(STOPS)}${w.chance(2) ? '.' : '!'}`
  }
}

// ── workspaces ──────────────────────────────────────────────────────────────────────────────────────────────────────

const SUFFIXES = Object.freeze(['Handler', 'Store', 'Client', 'Reader', 'Writer', 'Loader', 'Guard', 'Probe', 'Service', 'Pool', 'Codec',
  'View', 'Mapper', 'Queue', 'Worker', 'Factory', 'Policy', 'Router', 'Cache', 'Sink', 'Source', 'Hook', 'Model', 'Job'])
const METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
const HANDLER_VERBS = Object.freeze(['get', 'list', 'put', 'sync', 'load', 'save', 'scan', 'fetch', 'check', 'find', 'drop', 'mark', 'post',
  'read', 'send', 'bump', 'move', 'copy', 'tag', 'seal'])
const LEDGERS = Object.freeze(['releases', 'changes', 'versions', 'ledger', 'incidents', 'changelog', 'rollouts', 'deploys', 'hotfixes',
  'postmortems'])
const SETTINGS = Object.freeze(['settings', 'config', 'options', 'values', 'limits'])
const ROOTS = Object.freeze(['src', 'lib', 'pkg', 'app', 'internal', 'core', 'services', 'modules', 'source', 'server', 'common'])
const EXTENSIONS = Object.freeze(['ts', 'js', 'go', 'py', 'rs', 'kt', 'rb', 'java', 'cs', 'swift', 'ex', 'scala', 'mjs', 'php'])
const SEPARATORS = Object.freeze([': ', ' -> ', ' | ', ' = ', '  ', ' :: ', ' => ', ' / ', ' ~ ', ' > '])
const NOTE_VERBS = Object.freeze(['ask', 'ping', 'check with', 'see', 'cc', 'via', 'per', 'owner', 'by', 'from'])

/** A class or type name. */
function typeName(w: TextWriter): string {
  return w.chance(2) ? `${capital(w.word())}${w.one(SUFFIXES)}` : `${capital(w.one(COMPONENTS))}${capital(w.word(1))}${w.one(SUFFIXES)}`
}

/** A version in one of several forms. */
function version(w: TextWriter): string {
  switch (w.below(5)) {
    case 0: return `${w.below(20)}.${w.below(50)}.${w.below(100)}`
    case 1: return `v${w.below(12)}.${w.below(40)}`
    case 2: return `${2020 + w.below(7)}.${w.int(1, 12)}.${w.below(30)}`
    case 3: return `${w.below(9)}.${w.below(30)}.${w.below(60)}-rc.${w.int(1, 9)}`
    default: return `r${w.int(100, 99_999)}`
  }
}

/** A short note that opens on a strong pick (a name, a code, a number or a date), then a pick of its own every few words. */
function note(w: TextWriter): string {
  switch (w.below(10)) {
    case 0: return `${w.name()} ${w.one(VERBS)} ${w.int(2, 999)} ${w.one(ITEMS)}`
    case 1: return `x${w.int(2, 99)} ${w.one(ADJECTIVES)} ${w.one(ITEMS)}, ${w.name()}`
    case 2: return `${w.code()} ${w.one(STATUSES)} ${w.date()}`
    case 3: return `${version(w)} ${w.one(['by', 'from', 'per', 'via', 'for'])} ${w.name()}`
    case 4: return `${w.int(1, 99)}% ${w.one(MATERIALS)} ${w.code()}`
    case 5: return `${w.date()}, ${w.one(NOTE_VERBS)} ${w.name()}`
    case 6: return `${w.int(2, 9_999)} ${w.one(UNITS)} ${w.one(TOPICS)}`
    case 7: return `${w.name()}/${w.name()} ${w.clock()}`
    case 8: return `${w.int(2, 999)} ${w.one(STATUSES)}, ${w.code()}`
    default: return `${w.clock()} ${w.one(WEEKDAYS)}, ${w.one(NOTE_VERBS)} ${w.name()}`
  }
}

/** A few `label value` fields in a random order. */
function fields(w: TextWriter, picks: ReadonlyArray<() => string>, count: number, join: string): string {
  const pool = [...picks]
  const out: string[] = []
  while (out.length < count && pool.length > 0) out.push(pool.splice(w.below(pool.length), 1)[0]!())
  return out.join(join)
}

/** One kind of workspace a system prompt describes: its own style picks, its title line and a writer of its body lines. */
interface WorkspaceShape {
  start: (w: TextWriter) => { title: string; line: (index: number) => string }
}

const BOOLEANS = Object.freeze([['on', 'off'], ['true', 'false'], ['yes', 'no'], ['enabled', 'disabled'], ['1', '0'], ['active', 'inactive'],
  ['open', 'closed'], ['ON', 'OFF'], ['True', 'False'], ['allow', 'deny']])
const MODES = Object.freeze(['canary', 'shadow', 'ramp', 'staged', 'beta', 'dark', 'pilot', 'full', 'partial', 'trial', 'gradual',
  'cohort', 'holdout', 'preview', 'internal', 'sticky'])
const COMMENTS = Object.freeze(['#', '--', ';', '//', '%', '!'])
const SQL_TYPES = Object.freeze(['varchar', 'int', 'bigint', 'numeric', 'text', 'bool', 'date', 'real', 'smallint', 'bytea', 'uuid', 'jsonb',
  'timestamp', 'timestamptz', 'decimal', 'float8', 'int4', 'char', 'blob', 'double', 'serial', 'money', 'interval', 'inet', 'citext', 'tinyint'])
const GO_TYPES = Object.freeze(['string', 'int64', 'int32', 'uint16', 'float64', 'bool', 'time.Time', 'byte', 'uint8', 'big.Int', 'float32',
  'rune', 'uint', '*string', '*int64', 'any'])
const TS_TYPES = Object.freeze(['string', 'number', 'bigint', 'boolean', 'Date', 'unknown', 'string[]', 'number[]', 'null', 'object', 'any'])
const PROTO_TYPES = Object.freeze(['string', 'int64', 'int32', 'uint32', 'uint64', 'double', 'float', 'bool', 'bytes', 'sint64', 'fixed32',
  'sint32', 'fixed64'])
const TAGS = Object.freeze(['json', 'db', 'yaml', 'toml', 'bson', 'xml', 'form', 'csv', 'msgpack', 'col'])
const SIZE_LABELS = Object.freeze(['max', 'len', 'cap', 'size', 'lim', 'up to', 'width', 'n'])
const CONSTRAINTS = Object.freeze(['NOT NULL', 'NULL', 'UNIQUE', 'PRIMARY KEY', 'INDEXED', 'required', 'optional', 'nullable', 'immutable',
  'deprecated', 'computed', 'generated', 'secret', 'sorted', 'hashed', 'encrypted'])
const LABELS = Object.freeze(['dock', 'bay', 'gate', 'door', 'lane', 'ramp', 'berth', 'stand', 'yard', 'pier', 'slot', 'pad', 'track'])
const ARROWS = Object.freeze(['>', '->', 'to', '=>', '/', '>>', 'via', 'then'])
const METRIC_NAMES = Object.freeze(['acc', 'f1', 'loss', 'p50', 'p99', 'recall', 'bleu', 'rouge', 'mae', 'rmse', 'auc', 'ppl', 'wer', 'cer',
  'latency', 'qps', 'precision', 'mape', 'ndcg', 'mrr', 'em', 'top1', 'top5', 'kl', 'brier'])
const NUMBERINGS = Object.freeze(['dot', 'paren', 'bracket', 'hash', 'dash', 'rule', 'section', 'bare'])

const WORKSPACE_SHAPES: readonly WorkspaceShape[] = Object.freeze([
  // A codebase module map.
  {
    start: (w) => {
      const root = w.chance(4) ? `${w.one(['packages', 'apps', 'crates', 'cmd'])}/${w.word()}` : w.one(ROOTS)
      const ext = w.one(EXTENSIONS)
      const sep = w.one(SEPARATORS)
      const layout = w.below(3)
      return {
        title: `${capital(w.word())} ${w.one(['modules', 'files', 'tree', 'layout', 'sources', 'map', 'index'])} ${w.code()}`,
        line: (i) => {
          const path = `${root}/${w.one(COMPONENTS)}/${w.word()}${w.chance(2) ? `_${i}` : w.chance(2) ? `-${w.int(1, 99)}` : ''}.${ext}`
          const exports = w.chance(2) ? typeName(w) : `${typeName(w)}${w.one([', ', ' + ', ' & ', ' and '])}${typeName(w)}`
          const extra = fields(w, [
            () => `${w.key(new Set())} = ${w.int(1, 99_999)}`,
            () => `${w.int(20, 4_000)} lines`,
            () => `deps ${w.int(1, 40)}`,
            () => `day ${w.int(1, 365)}`,
            () => `cov ${w.int(10, 99)}%`,
          ], w.int(1, 2), ', ')
          switch (layout) {
            case 0: return `${path}${sep}${exports}; ${extra}; ${note(w)}`
            case 1: return `${exports}${sep}${path} (${extra}) ${note(w)}`
            default: return `${path}${sep}${extra}, ${exports} - ${note(w)}`
          }
        },
      }
    },
  },
  // A service route catalog.
  {
    start: (w) => {
      const arrow = w.one(['->', '=>', '|', ':', '>>', '~>', 'to', 'via'])
      const prefix = w.one(['/', '/api/', `/v${w.int(1, 4)}/`, `/${w.word(1)}/`])
      const idStyle = w.below(4)
      return {
        title: `${capital(w.word())} ${w.one(['routes', 'endpoints', 'paths', 'API', 'handlers', 'surface'])} ${w.date()}`,
        line: (i) => {
          const id = idStyle === 0 ? String(i) : idStyle === 1 ? `:${w.one(COMPONENTS)}Id` : idStyle === 2 ? `{${w.word(1)}}` : w.word(1)
          const route = `${w.one(METHODS)} ${prefix}${w.word()}/${w.one(COMPONENTS)}/${id}`
          const handler = `${typeName(w)}.${w.one(HANDLER_VERBS)}${capital(w.word(1))}`
          return `${route} ${arrow} ${handler} ${fields(w, [
            () => `${w.int(5, 9_999)}ms`,
            () => `p95=${w.int(5, 9_999)}ms`,
            () => `timeout ${w.int(100, 99_999)}ms`,
            () => `retry ${w.below(10)}x${w.int(10, 9_999)}ms`,
            () => `rate ${w.int(10, 9_999)}/min`,
            () => `${w.one(STATUSES)} ${w.date()}`,
            () => `owner ${w.name()}`,
            () => `${w.date()} ${w.clock()}`,
            () => `since ${version(w)} ${w.name()}`,
          ], w.int(2, 4), w.one([', ', ' ', '; ', ' | ']))}`
        },
      }
    },
  },
  // A feature flag registry.
  {
    start: (w) => {
      const syntax = w.below(9)
      const comment = w.chance(5) ? '' : w.one(COMMENTS)
      const booleans = w.one(BOOLEANS)
      const keyCase = w.below(4)
      return {
        title: `${capital(w.word())} ${w.one(['flags', 'toggles', 'switches', 'features', 'gates', 'experiments'])}, ${w.date()}`,
        line: (i) => {
          const parts = [w.one(COMPONENTS), w.word(), w.chance(2) ? w.one(COMPONENTS) : `${w.word(1)}${w.int(1, 99)}`]
          const key = keyCase === 0 ? `${parts.join('_')}_${i}` : keyCase === 1 ? parts.join('.') : keyCase === 2 ? `${parts.join('-')}-${w.int(1, 99)}` : parts.join('_').toUpperCase()
          let value: string
          switch (w.below(5)) {
            case 0: case 1: value = booleans[w.below(2)]!; break
            case 2: value = String(w.int(1, 99_999)); break
            case 3: value = `${w.int(1, 100)}%`; break
            default: value = w.chance(2) ? `${w.one(MODES)}:${w.int(1, 99)}` : `"${w.one(MODES)}-${w.word(1)}"`
          }
          let line: string
          switch (syntax) {
            case 0: line = `${key} = ${value}`; break
            case 1: line = `${key}: ${value}`; break
            case 2: line = `set ${key} ${value}`; break
            case 3: line = `flag ${key}=${value}`; break
            case 4: line = `export ${key.toUpperCase().replace(/[.-]/g, '_')}=${value}`; break
            case 5: line = `option ${key} ${value}`; break
            case 6: line = `${key} := ${value}`; break
            case 7: line = `--${key.replace(/[._]/g, '-')}=${value}`; break
            default: line = `${key} ${value}`
          }
          return comment === '' ? (w.chance(2) ? line : `${line}  (${note(w)})`) : `${line} ${comment} ${note(w)}`
        },
      }
    },
  },
  // A data schema manifest.
  {
    start: (w) => {
      const format = w.below(8)
      const table = `${w.word()}_${w.one(COMPONENTS)}s`
      const titles = [`Table ${table}, ${w.code()}`, `${capital(w.word())} schema ${w.code()}`, `${table} fields (${w.date()})`, `Model ${capital(w.word())}${w.one(SUFFIXES)} ${version(w)}`]
      return {
        title: w.one(titles),
        line: (i) => {
          // End every column name on a fresh 2-syllable word or number (not a short fixed component list) so adjacent
          // column + type + syntax spans stay unique across 350-line schemas.
          const column = w.chance(2) ? `${w.one(COMPONENTS)}_${w.word()}` : `${w.word()}_${w.word(1)}_${w.int(1, 99)}`
          const size = w.int(1, 4_096)
          const constraint = w.chance(3) ? `DEFAULT ${w.int(0, 9_999)}` : w.chance(4) ? `CHECK ${column} > ${w.int(0, 999)}` : w.one(CONSTRAINTS)
          const remark = w.chance(3) ? '' : note(w)
          const commentMark = w.one(['//', '#', '--', ';'])
          switch (format) {
            case 0: return `${column} ${w.one(SQL_TYPES).toUpperCase()}(${size}) ${constraint},${remark ? ` -- ${remark}` : ''}`
            case 1: return `${column}: ${w.one(SQL_TYPES)}/${size}, ${constraint.toLowerCase()}${remark ? ` ${commentMark} ${remark}` : ''}`
            case 2: return `${capital(w.word())}${capital(w.word(1))} ${w.one(GO_TYPES)} \`${w.one(TAGS)}:"${column}"\`${remark ? ` // ${remark}` : ''}`
            case 3: return `${column}${w.chance(2) ? '?' : ''}: ${w.one(TS_TYPES)}; ${commentMark} ${remark || `${w.one(SIZE_LABELS)} ${size} (${w.code()})`}`
            case 4: return `${w.one(['repeated ', 'optional ', 'packed ', ''] )}${w.one(PROTO_TYPES)} ${column} = ${i};${remark ? ` ${commentMark} ${remark}` : ''}`
            case 5: return `${column},${w.one(SQL_TYPES)},${size},${constraint},${remark.replace(/,/g, '')}`
            case 6: return `${column} ${capital(w.one(SQL_TYPES))}(${size})${w.chance(2) ? '?' : ''} ${w.one(ORM_ATTRS)}(${w.int(0, 9_999)})${remark ? ` ${commentMark} ${remark}` : ''}`
            default: return `"${column}": [${w.int(1, 999)}, "${w.one(SQL_TYPES)}", ${size}, "${remark || constraint}"],`
          }
        },
      }
    },
  },
  // A release and incident ledger.
  {
    start: (w) => {
      const sep = w.one([' | ', ' ; ', ', ', ' / ', '  ', ' :: ', ' - '])
      const order = w.below(3)
      return {
        title: `${capital(w.word())} ${w.one(LEDGERS)} ${w.date()}`,
        line: () => {
          const summary = w.chance(2)
            ? `${w.one(VERBS)} ${w.one(COMPONENTS)} ${w.word()} x${w.int(2, 999)}`
            : note(w)
          const cells = [version(w), w.date(), w.one(STATUSES), w.name(), summary]
          if (order === 1) cells.reverse()
          if (order === 2) cells.push(cells.shift()!)
          return cells.join(sep)
        },
      }
    },
  },
  // A logistics schedule.
  {
    start: (w) => {
      const label = w.one(LABELS)
      const arrow = w.one(ARROWS)
      const sep = w.one([', ', ' | ', '; ', '  ', ' / '])
      const layout = w.below(3)
      return {
        title: `${w.name()} ${w.one(TOPICS)} ${w.one(['schedule', 'plan', 'rota', 'board', 'manifest', 'timetable', 'runs'])}`,
        line: () => {
          const when = `${w.date()} ${w.clock()}`
          const route = `${w.name()} ${arrow} ${w.name()}`
          const load = `${w.count(999)} ${w.one(UNITS)} ${w.one(ITEMS)} ${w.code()}`
          const place = `${label} ${w.int(1, 99)}`
          switch (layout) {
            case 0: return [when, route, load, place, `by ${w.name()}`].join(sep)
            case 1: return [place, when, load, route].join(sep)
            default: return [w.code(), route, when, `${w.count(999)} ${w.one(UNITS)}`, place, note(w)].join(sep)
          }
        },
      }
    },
  },
  // An experiment and benchmark registry.
  {
    start: (w) => {
      const sep = w.one([': ', ' | ', ', ', ' -> ', '  ', ' = '])
      const sizeLabel = w.one(['n', 'N', 'samples', 'size', 'count', 'rows'])
      const seedLabel = w.one(['seed', 'rng', 'run', 'trial', 'shard', 'fold'])
      return {
        title: `${capital(w.word())} ${w.one(['runs', 'benchmarks', 'evals', 'trials', 'sweeps', 'results'])} ${w.code()}`,
        line: () => `${w.code()}${sep}${fields(w, [
          () => `${w.one(METRIC_NAMES)} ${w.decimal()}`,
          () => `${w.one(COMPONENTS)} ${w.decimal()}`,
          () => `${w.one(METRIC_NAMES)}=${w.decimal()}`,
          () => `${sizeLabel} ${w.int(2, 9_999)}`,
          () => `${seedLabel} ${w.int(1, 99_999)}`,
        ], w.int(3, 5), w.one([', ', ' ', '; ']))} (${w.name()}, ${w.chance(2) ? w.date() : version(w)})`,
      }
    },
  },
  // A support and policy guide.
  {
    start: (w) => {
      const numbering = w.one(NUMBERINGS)
      const sep = w.one([' - ', ': ', '. ', ' -- ', ', '])
      return {
        title: `${w.name()} ${w.one(TOPICS)} ${w.one(['guide', 'policy', 'handbook', 'rules', 'playbook', 'runbook', 'notes'])}`,
        line: (i) => {
          const number = numbering === 'dot' ? `${i}.` : numbering === 'paren' ? `${i})` : numbering === 'bracket' ? `(${i})`
            : numbering === 'hash' ? `#${i}` : numbering === 'dash' ? '-' : numbering === 'rule' ? `Rule ${i}:` : numbering === 'section' ? `S${i}` : `${i}`
          const clause = w.chance(2)
            ? `${w.name()} ${w.one(VERBS)} ${w.count(999)} ${w.one(ITEMS)}`
            : `${w.one(MATERIALS)} ${w.one(ITEMS)} x${w.int(2, 999)} ${w.one(['to', 'for', 'with', 'via', 'from'])} ${w.name()}`
          const limit = w.chance(2)
            ? `${w.one(['after', 'past', 'beyond', 'over'])} ${w.int(2, 400)} ${w.one(['days', 'weeks', 'shifts', 'cycles', 'runs'])}`
            : `${w.one(['within', 'under', 'inside', 'below'])} ${w.int(1, 96)} ${w.one(['hours', 'mins', 'turns', 'steps'])} of ${w.code()}`
          return `${number} ${w.code()} ${capital(w.one(TOPICS))}${sep}${clause}; ${note(w)} ${limit}.`
        },
      }
    },
  },
])

/** How many workspaces a system prompt describes one of. */
export const WORKSPACE_SHAPE_COUNT = WORKSPACE_SHAPES.length

/** The workspace (0 to `WORKSPACE_SHAPE_COUNT` - 1) the system prompt of `nonce` describes: its writer's first pick. */
export function workspaceShapeOf(nonce: string): number {
  assertNonce(nonce)
  return writerOf(`sys-${nonce}`).below(WORKSPACE_SHAPES.length)
}

/**
 * The agent's system prompt, 16,000 to 18,500 characters (about 4,000 to 5,000 tokens): line 1 is the nonce behind a
 * short prefix, then who the assistant is and how it answers, in either order; then one of several workspaces (a
 * module map, a route catalog, a flag registry, a schema manifest, a release ledger, a logistics schedule, a benchmark
 * registry, a policy guide), each in a syntax of its own, every line of it drawn from the nonce.
 */
export function systemPrompt(nonce: string): string {
  assertNonce(nonce)
  const w = writerOf(`sys-${nonce}`)
  const shape = WORKSPACE_SHAPES[w.below(WORKSPACE_SHAPES.length)]!
  const role = roleSentence(w)
  const reply = replySentence(w)
  const lead = `${w.one(NONCE_PREFIXES)}${nonce}${w.one(NONCE_SEPARATORS)}`
  const workspace = shape.start(w)
  const lines = [`${lead}${w.chance(4) ? `${reply} ${role}` : `${role} ${reply}`}`, workspace.title]
  const target = SYSTEM_PROMPT_CHARS + w.below(2_500)
  let length = lines.reduce((sum, line) => sum + line.length + 1, 0)
  while (length < target) {
    const line = workspace.line(lines.length - 1)
    lines.push(line)
    length += line.length + 1
  }
  return lines.join('\n')
}

/** The least length of a system prompt, in characters, before its last line. */
const SYSTEM_PROMPT_CHARS = 16_000
/** The least length of a standard turn before its question, in characters (about 950 characters, ~420 tokens in all). */
const TURN_CHARS = 900
/** The least length of a long turn before its question, in characters (about 3,050 characters, ~1,300 tokens in all). */
const LONG_TURN_CHARS = 3_000

/** Turn `k`'s user message: a tool result of about 15 entries (about 950 characters, ~420 tokens) and a question about one of them. */
export function userTurn(nonce: string, k: number): BillingTurn {
  return toolTurn(nonce, k, 'turn', TURN_CHARS)
}

/**
 * Turn `k`'s long user message: a tool result of about 45 entries (about 3,050 characters, ~1,300 tokens) and a question. A session of long turns
 * shows a cache that keeps only the system prompt, or lags turns behind, at its true lower recognition.
 */
export function longUserTurn(nonce: string, k: number): BillingTurn {
  return toolTurn(nonce, k, 'long', LONG_TURN_CHARS)
}

/** One kind of tool result: its header lines, an entry binding a key to a value, and its closing lines. */
interface ToolResultShape {
  open: (w: TextWriter) => string[]
  entry: (w: TextWriter, key: string, value: number) => string
  close: string[]
}

const READS = Object.freeze(['Read', 'Opened', 'Fetched', 'Loaded', 'Got', 'Pulled'])
const METRICS = Object.freeze(['metrics', 'stats', 'gauges', 'counters', 'samples'])
const KEY_COLUMNS = Object.freeze(['Key', 'Name', 'Id', 'Field', 'Setting'])
const VALUE_COLUMNS = Object.freeze(['Value', 'Amount', 'Count', 'Level', 'Limit'])
const COLUMN_WORDS = Object.freeze(['owner', 'status', 'date', 'region', 'note', 'source', 'grade', 'batch'])

const TOOL_RESULT_SHAPES: readonly ToolResultShape[] = Object.freeze([
  // Code constants.
  {
    open: (w) => [`${w.one(READS)} src/${w.one(COMPONENTS)}/${w.word()}.ts`, '```ts'],
    entry: (w, key, value) => `const ${key} = ${value}; // ${w.one(ADJECTIVES)} ${w.one(COMPONENTS)}, ${w.name()}`,
    close: ['```'],
  },
  // An env file.
  {
    open: (w) => [`${w.one(READS)} ${w.word()}.env ${w.one(PREPOSITIONS)} ${w.name()}`],
    entry: (w, key, value) => `${key}=${value} # ${w.one(ADJECTIVES)} ${w.one(ITEMS)} ${w.code()}`,
    close: [],
  },
  // YAML settings.
  {
    open: (w) => [`${w.name()} ${w.one(COMPONENTS)} ${w.one(SETTINGS)}, ${w.date()}`],
    entry: (w, key, value) => `- ${key}: ${value} (${w.one(STATUSES)}, ${w.name()})`,
    close: [],
  },
  // Pipe-table rows.
  {
    open: (w) => [`${w.name()} ${w.one(COMPONENTS)} ${w.code()}`, `| ${w.one(KEY_COLUMNS)} | ${w.one(VALUE_COLUMNS)} | ${capital(w.one(COLUMN_WORDS))} | ${capital(w.one(COLUMN_WORDS))} |`],
    entry: (w, key, value) => `| ${key} | ${value} | ${w.one(STATUSES)} | ${w.name()} |`,
    close: [],
  },
  // CSV records.
  {
    open: (w) => [`${w.word()}_${w.int(1, 999)}.csv`, `${w.one(KEY_COLUMNS).toLowerCase()},${w.one(VALUE_COLUMNS).toLowerCase()},${w.one(COLUMN_WORDS)},${w.one(COLUMN_WORDS)}`],
    entry: (w, key, value) => `${key},${value},${w.name()},${w.date()}`,
    close: [],
  },
  // Log metrics.
  {
    open: (w) => [`${w.word()}-${w.int(1, 99)} ${w.one(METRICS)} ${w.date()}`],
    entry: (w, key, value) => `${w.clock(true)} ${w.word()}-${w.below(10)} ${w.one(STATUSES)} ${key}=${value} ${w.one(UNITS)} in ${w.int(2, 9_999)} ms`,
    close: [],
  },
])

/** How many shapes a turn's tool result takes. */
export const TOOL_RESULT_SHAPE_COUNT = TOOL_RESULT_SHAPES.length

/** The shape (0 to `TOOL_RESULT_SHAPE_COUNT` - 1) of turn `k`'s tool result, standard or long: its writer's first pick. */
export function toolResultShapeOf(nonce: string, k: number, kind: 'turn' | 'long'): number {
  assertNonce(nonce)
  return writerOf(`${kind}-${nonce}-${k}`).below(TOOL_RESULT_SHAPES.length)
}

const QUESTION_VERBS = Object.freeze(['What is', 'Value of', 'Give me', 'State', 'Report', 'Quote', 'Read out', 'Print', 'Tell me', 'Look up',
  'Return', 'Find', 'Fetch', 'Show', 'Pull', 'Grab', 'Check', 'Recall', 'Echo', 'Name'])
const QUESTION_LEADS = Object.freeze(['Please', 'Kindly', 'Now', 'Next', 'Then', 'Also', 'And', 'Quick', 'Lastly', 'Right'])
const QUESTION_JOINS = Object.freeze(['. ', ' - ', ', ', '; ', ': '])
const QUESTION_FORMS = Object.freeze(['Digits', 'Number', 'Value', 'Integer', 'A number', 'The value', 'One value', 'Its value', 'Bare digits',
  'Raw value', 'Whole number', 'Exact value', 'The integer'])
const QUESTION_ONLY = Object.freeze(['only', 'alone'])
const QUESTION_ENDS = Object.freeze(['.', '.', '', '!', '?'])

/**
 * The last line of a turn: a short question or request for the number of `key`, in one of several phrasings with no
 * fixed opening, that asks for the number alone. Only a few short words stand on either side of the key, so no stretch
 * of the line is the same from one turn to the next.
 */
function question(w: TextWriter, key: string): string {
  const tail = `${w.one(QUESTION_FORMS)} ${w.one(QUESTION_ONLY)}${w.one(QUESTION_ENDS)}`
  const join = w.one(QUESTION_JOINS)
  switch (w.below(8)) {
    case 0: return `${w.one(QUESTION_VERBS)} ${key}${join}${tail}`
    case 1: return `${key}? ${tail}`
    case 2: return `${w.name()} needs ${key}${join}${tail}`
    case 3: return `${w.one(QUESTION_LEADS)}, ${w.one(QUESTION_VERBS).toLowerCase()} ${key}${join}${tail}`
    case 4: return `What is ${key}? ${tail}`
    case 5: return `${key} for ${w.name()}${join}${tail}`
    case 6: return `Need ${key}${join}${tail}`
    default: return `Value at ${key}? ${tail}`
  }
}

/**
 * A tool result of entries, each binding an uppercase key to a whole number from 1 to 99,999, written until it is
 * `chars` characters long, and a question for the number of one key; its expected answer is that number.
 */
function toolTurn(nonce: string, k: number, kind: 'turn' | 'long', chars: number): BillingTurn {
  assertNonce(nonce)
  if (!Number.isSafeInteger(k) || k < 1) throw new RangeError(`turn ${k} is not a positive whole number`)
  const w = writerOf(`${kind}-${nonce}-${k}`)
  const shape = TOOL_RESULT_SHAPES[w.below(TOOL_RESULT_SHAPES.length)]!
  const lines = shape.open(w)
  const keys = new Set<string>()
  const entries: Array<{ key: string; value: number }> = []
  let length = lines.reduce((sum, line) => sum + line.length + 1, 0)
  while (length < chars) {
    const entry = { key: w.key(keys), value: w.int(1, 99_999) }
    const line = shape.entry(w, entry.key, entry.value)
    entries.push(entry)
    lines.push(line)
    length += line.length + 1
  }
  const asked = entries[w.below(entries.length)]!
  lines.push(...shape.close, question(w, asked.key))
  return { text: lines.join('\n'), expect: String(asked.value) }
}

/**
 * Whether `text` is billing prompt text: non-empty lines, each of which every honest tokenizer of the audited families
 * counts alike (`isSafeProbe` of the line after one space). Every system prompt, turn and edit this module writes is.
 */
export function isBillingPromptText(text: string): boolean {
  if (text.length === 0) return false
  return text.split('\n').every((line) => line.length > 0 && isSafeProbe(` ${line}`))
}

/** The texts of a view in order: the system prompt, then each user turn and, except after the last, its answer. */
export function piecesOf(view: BillingPromptView): string[] {
  const last = view.turns.length - 1
  return [view.system, ...view.turns.flatMap((turn, i) => (i < last ? [turn.user, turn.answer] : [turn.user]))]
}

/**
 * The texts two views share from their start, in order: every piece the same in both, then, at the first piece that
 * differs, the characters it starts with in both (when there are any). An edit's unchanged prefix, piece by piece, for
 * the reference to count in tokens.
 */
export function unchangedPrefixPieces(before: BillingPromptView, after: BillingPromptView): string[] {
  const left = piecesOf(before)
  const right = piecesOf(after)
  const shared: string[] = []
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const a = left[index]!
    const b = right[index]!
    if (a === b) { shared.push(a); continue }
    let same = 0
    while (same < a.length && same < b.length && a[same] === b[same]) same++
    if (same > 0) shared.push(a.slice(0, same))
    break
  }
  return shared
}

function fromPieces(pieces: readonly string[], view: BillingPromptView): BillingPromptView {
  return {
    system: pieces[0]!,
    // The last turn's answer is not a piece (it is not sent): it is kept as it was.
    turns: view.turns.map((turn, i) => ({ user: pieces[1 + 2 * i]!, answer: pieces[2 + 2 * i] ?? turn.answer })),
  }
}

/** Changes every line from its first character on: a marker in front and each digit moved by `salt`. */
export function mutateLines(text: string, salt: number): string {
  return text.split('\n').map((line) => `#${salt} ${line.replace(/[0-9]/g, (d) => String((Number(d) + salt) % 10))}`).join('\n')
}

/**
 * The view with everything after `kept` of its characters changed, the cut moved on to the next line start; and the
 * share actually kept. At `kept` 0 every line from character 0 is changed; at `kept` 1 nothing is.
 */
export function editView(view: BillingPromptView, kept: number, salt: number): BillingEdit {
  assertShare(kept)
  assertSalt(salt)
  const pieces = piecesOf(view)
  const total = pieces.reduce((sum, piece) => sum + piece.length, 0)
  const target = Math.round(kept * total)
  let used = 0
  let cut = false
  const out: string[] = []
  for (const piece of pieces) {
    if (cut) { out.push(mutateLines(piece, salt)); continue }
    if (used + piece.length <= target) { out.push(piece); used += piece.length; continue }
    const within = target - used
    const newline = within <= 0 ? 0 : piece.indexOf('\n', within)
    const at = within <= 0 ? 0 : newline < 0 ? piece.length : newline + 1
    out.push(piece.slice(0, at) + (at < piece.length ? mutateLines(piece.slice(at), salt) : ''))
    used += at
    cut = true
  }
  return { view: fromPieces(out, view), kept: total === 0 ? 1 : used / total }
}

/**
 * The view with a later message edited: every piece before `pieceIndex` (the system prompt is piece 0) unchanged, the
 * piece itself cut at the line start at or after `keepWithinPiece` of its characters, and everything after the cut
 * changed. The cut always lands inside the piece, never in an earlier one: when no line starts after the share, it is
 * moved back to the piece's last line start. `pieceIndex` must name a user turn or an answer (1 or more).
 */
export function editLaterMessage(view: BillingPromptView, pieceIndex: number, keepWithinPiece: number, salt: number): BillingEdit {
  assertShare(keepWithinPiece)
  assertSalt(salt)
  const pieces = piecesOf(view)
  if (!Number.isSafeInteger(pieceIndex) || pieceIndex < 1 || pieceIndex >= pieces.length) {
    throw new RangeError(`piece ${pieceIndex} is not a later message of a view of ${pieces.length} pieces`)
  }
  const total = pieces.reduce((sum, piece) => sum + piece.length, 0)
  const piece = pieces[pieceIndex]!
  const within = Math.round(keepWithinPiece * piece.length)
  const newline = within <= 0 ? -1 : piece.indexOf('\n', within - 1)
  let at = within <= 0 ? 0 : newline < 0 ? piece.lastIndexOf('\n') + 1 : newline + 1
  if (at >= piece.length) at = piece.lastIndexOf('\n', piece.length - 2) + 1
  const out = pieces.map((text, i) => (i < pieceIndex ? text : i > pieceIndex ? mutateLines(text, salt) : text.slice(0, at) + mutateLines(text.slice(at), salt)))
  const used = pieces.slice(0, pieceIndex).reduce((sum, text) => sum + text.length, 0) + at
  return { view: fromPieces(out, view), kept: total === 0 ? 1 : used / total }
}

// ---------------------------------------------------------------------------------------------------------------------
// Request bodies, in each API the verifier probes natively.

/** The probe variants: native Messages with breakpoints, Responses with a cache key, Chat with or without breakpoints. */
export type BillingProbeVariant = 'messages+cc' | 'responses+key' | 'chat+cc' | 'chat'

export const BILLING_PROBE_VARIANTS: readonly BillingProbeVariant[] = Object.freeze(['messages+cc', 'responses+key', 'chat+cc', 'chat'])

/** The Anthropic API version a Messages probe sends. */
export const ANTHROPIC_VERSION = '2023-06-01'
/** The least `max_output_tokens` a Responses probe asks for: above the API's minimum, with room for reasoning. */
export const RESPONSES_MIN_OUTPUT_TOKENS = 256

const EPHEMERAL = Object.freeze({ type: 'ephemeral' })

export interface BillingBodyInput {
  /** The model name the seller serves (the request's `model`). */
  service: string
  view: BillingPromptView
  /** The reply limit. */
  maxTokens: number
  /** The seller's thinking suppression, as for its questions; the fixed fields are set after it, so it changes none. */
  thinking?: OutputRequestThinking | null
}

/**
 * Renders every conversation turn in order: a user item for every turn (`isLast` on the final one)
 * and a historical assistant reply only for completed non-final turns.
 */
function conversationTurns<T>(
  turns: BillingPromptView['turns'],
  renderUser: (text: string, isLast: boolean) => T,
  renderAssistant: (text: string) => T,
): T[] {
  const last = turns.length - 1
  const items: T[] = []
  turns.forEach((turn, i) => {
    const isLast = i === last
    items.push(renderUser(turn.user, isLast))
    if (!isLast) items.push(renderAssistant(turn.answer))
  })
  return items
}

/**
 * A native Messages body: the system prompt and the last user turn each carry an ephemeral `cache_control`
 * breakpoint, as coding agent clients send them.
 */
export function buildMessagesBody(input: BillingBodyInput): Record<string, unknown> {
  assertBodyInput(input)
  const messages = conversationTurns<Record<string, unknown>>(
    input.view.turns,
    (text, isLast) => ({ role: 'user', content: [{ type: 'text', text, ...(isLast ? { cache_control: { ...EPHEMERAL } } : {}) }] }),
    (text) => ({ role: 'assistant', content: [{ type: 'text', text }] }),
  )
  if (input.thinking?.assistantPrefill) messages.push({ role: 'assistant', content: [{ type: 'text', text: input.thinking.assistantPrefill }] })
  return {
    ...input.thinking?.overrides,
    model: input.service,
    max_tokens: input.maxTokens,
    system: [{ type: 'text', text: input.view.system, cache_control: { ...EPHEMERAL } }],
    messages,
    stream: false,
  }
}

/**
 * A native Responses body: `store: false`, so no server-side state outlives the request, the system prompt as a
 * developer message, and `prompt_cache_key` when `cacheKey` is given. `max_output_tokens` is at least
 * `RESPONSES_MIN_OUTPUT_TOKENS`.
 */
export function buildResponsesBody(input: BillingBodyInput & { cacheKey?: string }): Record<string, unknown> {
  assertBodyInput(input)
  if (input.cacheKey !== undefined && (typeof input.cacheKey !== 'string' || !/^[A-Za-z0-9:_-]{1,64}$/.test(input.cacheKey))) {
    throw new RangeError('a prompt cache key is 1 to 64 letters, digits, colons, underscores or dashes')
  }
  const items: Array<Record<string, unknown>> = [
    { role: 'developer', content: input.view.system },
    ...conversationTurns<Record<string, unknown>>(
      input.view.turns,
      (content) => ({ role: 'user', content }),
      (content) => ({ role: 'assistant', content }),
    ),
  ]
  if (input.thinking?.assistantPrefill) items.push({ role: 'assistant', content: input.thinking.assistantPrefill })
  return {
    ...input.thinking?.overrides,
    model: input.service,
    max_output_tokens: Math.max(input.maxTokens, RESPONSES_MIN_OUTPUT_TOKENS),
    store: false,
    input: items,
    stream: false,
    ...(input.cacheKey !== undefined ? { prompt_cache_key: input.cacheKey } : {}),
  }
}

/**
 * A native Chat Completions body. With `cacheControl` (`chat+cc`) the system prompt and the last user turn are content
 * parts with an ephemeral `cache_control` breakpoint; without it (`chat`, also the fallback after a seller refuses
 * `chat+cc` with HTTP 400) every content is a plain string.
 */
export function buildChatBody(input: BillingBodyInput & { cacheControl: boolean }): Record<string, unknown> {
  assertBodyInput(input)
  const cc = input.cacheControl === true
  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: cc ? [{ type: 'text', text: input.view.system, cache_control: { ...EPHEMERAL } }] : input.view.system },
    ...conversationTurns<Record<string, unknown>>(
      input.view.turns,
      (text, isLast) => ({ role: 'user', content: cc && isLast ? [{ type: 'text', text, cache_control: { ...EPHEMERAL } }] : text }),
      (content) => ({ role: 'assistant', content }),
    ),
  ]
  if (input.thinking?.assistantPrefill) messages.push({ role: 'assistant', content: input.thinking.assistantPrefill })
  return {
    ...input.thinking?.overrides,
    model: input.service,
    messages,
    max_tokens: input.maxTokens,
    stream: false,
  }
}

/** One probe request: the buyer proxy path, the headers beside the mandatory ones, and the body. */
export interface BillingProbeRequest {
  variant: BillingProbeVariant
  path: VerifierProbePath
  headers: Readonly<Record<string, string>>
  body: Record<string, unknown>
}

/** The buyer proxy path each variant is posted to. */
const BILLING_PATHS: Readonly<Record<BillingProbeVariant, VerifierProbePath>> = Object.freeze({
  'messages+cc': '/v1/messages',
  'responses+key': '/v1/responses',
  'chat+cc': '/v1/chat/completions',
  chat: '/v1/chat/completions',
})

/** The buyer proxy path a variant is posted to: the one mapping for sending, reporting and the fingerprint. */
export function billingPathOf(variant: BillingProbeVariant): VerifierProbePath {
  return BILLING_PATHS[variant]
}

/** The request of a variant. `cacheKey` is required by `responses+key` and ignored by the others. */
export function buildBillingRequest(variant: BillingProbeVariant, input: BillingBodyInput & { cacheKey?: string }): BillingProbeRequest {
  switch (variant) {
    case 'messages+cc':
      return { variant, path: billingPathOf(variant), headers: { 'anthropic-version': ANTHROPIC_VERSION }, body: buildMessagesBody(input) }
    case 'responses+key': {
      if (input.cacheKey === undefined) throw new RangeError('responses+key needs a prompt cache key')
      return { variant, path: billingPathOf(variant), headers: {}, body: buildResponsesBody(input) }
    }
    case 'chat+cc':
    case 'chat':
      return { variant, path: billingPathOf(variant), headers: {}, body: buildChatBody({ ...input, cacheControl: variant === 'chat+cc' }) }
    default:
      throw new RangeError(`unknown billing probe variant ${String(variant)}`)
  }
}

/** The variant a refused (HTTP 400) variant falls back to once: `chat+cc` to plain `chat`; null for the others. */
export function billingFallbackVariant(variant: BillingProbeVariant): BillingProbeVariant | null {
  return variant === 'chat+cc' ? 'chat' : null
}

/** Whether a model name is Claude-class: its sellers cache on explicit breakpoints. */
export function isClaudeModel(model: string): boolean {
  return /(^|[^a-z])claude([^a-z]|$)/i.test(model)
}

/** The APIs the billing check probes natively, in the order a variant is chosen from them. */
export const BILLING_NATIVE_PROTOCOLS = Object.freeze(['anthropic-messages', 'openai-responses', 'openai-chat-completions'] as const)

/**
 * The native variant for a seller, from the APIs it advertises for the service: Messages with breakpoints when it
 * speaks Messages and the model is Claude-class or Messages is all it speaks; else Responses with a cache key when it
 * speaks Responses; else Chat, with breakpoints for a Claude-class model. A seller that advertises none of the three
 * is probed with plain Chat.
 */
export function chooseBillingVariant(input: { protocols?: readonly string[] | null; model: string }): BillingProbeVariant {
  const protocols = new Set(input.protocols ?? [])
  const claude = isClaudeModel(input.model)
  const native = BILLING_NATIVE_PROTOCOLS.filter((protocol) => protocols.has(protocol))
  if (protocols.has('anthropic-messages') && (claude || native.length === 1)) return 'messages+cc'
  if (protocols.has('openai-responses')) return 'responses+key'
  if (protocols.has('openai-chat-completions') && claude) return 'chat+cc'
  return 'chat'
}

function assertNonce(nonce: string): void {
  if (!/^[0-9a-f]{16}$/.test(nonce)) throw new RangeError('a billing nonce is 16 lowercase hex digits')
}

function assertShare(share: number): void {
  if (typeof share !== 'number' || !Number.isFinite(share) || share < 0 || share > 1) throw new RangeError(`share ${share} is not in [0, 1]`)
}

function assertSalt(salt: number): void {
  if (!Number.isSafeInteger(salt) || salt < 1 || salt > 9) throw new RangeError(`salt ${salt} is not a whole number from 1 to 9`)
}

function assertBodyInput(input: BillingBodyInput): void {
  if (typeof input.service !== 'string' || input.service.length === 0) throw new RangeError('a billing probe names its model')
  if (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 1) throw new RangeError('a billing probe reply limit is a positive whole number')
  if (input.view.turns.length === 0) throw new RangeError('a billing probe has at least one user turn')
}
