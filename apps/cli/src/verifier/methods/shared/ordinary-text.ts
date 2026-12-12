// Ordinary-looking text for the checks that bill long prompts: notes, memos, logs, tables, schedules and the like, each
// written from a random pick of shapes, words, names and numbers. Nothing in it is a fixed wrapper a seller could match
// to tell an audit apart from a buyer: no run of ten or more fixed characters, and every window of a few words crosses
// several independent picks. Every line is non-empty, starts with no space, and is printable ASCII without the
// sequences that open a control token (no apostrophe, `<` or `[`), so the probe guard accepts it line by line.

/** A random integer in [0, max). */
export type RandomPick = (max: number) => number

const words = (text: string): readonly string[] => Object.freeze(text.split(' '))

export const ITEMS = words('crates pallets valves cables filters sensors batteries lamps pumps hoses boards panels drums barrels coils rollers '
  + 'brackets gaskets fuses relays tablets ledgers folders binders badges radios helmets gloves ropes tarps nails bolts hinges pipes tanks '
  + 'jars bottles cartons sacks reels spools tiles bricks beams planks frames screens cameras printers routers monitors chargers adapters '
  + 'kits modules cartridges motors fans heaters meters gauges scales clamps wheels tyres chains')
export const MATERIALS = words('copper steel cedar oak linen wool cotton glass resin clay brass zinc nickel granite marble slate bamboo hemp '
  + 'nylon rubber vinyl ceramic carbon silver tin cork leather paper cardboard foam felt quartz basalt pine birch maple walnut acrylic silicone')
export const VERBS = words('moved checked counted shipped loaded unloaded sorted packed repaired replaced tested cleaned sealed labelled '
  + 'weighed measured stacked logged inspected returned ordered received approved rejected flagged scheduled cancelled booked delivered '
  + 'collected stored archived painted sanded drilled welded wired calibrated mounted installed removed traced restocked audited priced '
  + 'sampled filed sketched drafted reviewed signed copied scanned printed rinsed dried trimmed folded wrapped tagged split merged rebuilt')
export const ADJECTIVES = words('quiet narrow spare damp heavy light worn fresh rusty dusty bright pale dark early late steady rough smooth '
  + 'loose tight cold warm dry wet broad short tall small large old new clean muddy faded noisy silent swift slow plain sharp blunt hollow '
  + 'solid curved flat round square shallow deep')
export const ROLES = words('planner clerk courier mechanic surveyor technician steward archivist foreman buyer driver nurse chemist editor '
  + 'analyst inspector curator ranger dispatcher pilot welder carpenter baker gardener librarian tutor auditor cashier porter engineer '
  + 'designer writer translator scheduler coordinator keeper builder farmer tailor painter')
export const TOPICS = words('budget staffing timeline vendors facilities parking catering security training permits licensing recycling '
  + 'lighting heating plumbing roofing signage storage transport insurance payroll inventory maintenance procurement onboarding scheduling '
  + 'audits compliance outreach fundraising archives equipment ventilation drainage landscaping furniture printing postage cleaning laundry '
  + 'kitchens uniforms vehicles fuel rentals marketing logistics')
export const COMPONENTS = words('ledger cursor buffer packet socket record frame quota window shard token batch queue cache route epoch bucket '
  + 'stream parser lexer router worker broker gateway signer vault index tracer reaper sampler limiter backoff session tenant invoice payout '
  + 'refund wallet channel deposit receipt meter counter gauge digest anchor beacon relay mirror replica snapshot journal archive cluster '
  + 'region zone pool lease ticket badge schema field column')
export const STATUSES = words('open closed pending blocked done queued active paused resolved shipped held cleared waiting draft final '
  + 'retired stale ready late overdue partial complete reviewed approved rejected deferred escalated parked filed')
export const UNITS = words('kg grams litres metres boxes rolls sheets pairs sets units hours minutes days km trays bags packs loads ounces pounds')
export const PREPOSITIONS = words('at near by from to past behind beside under inside outside across along around toward beyond')
export const MONTHS = words('Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec')
export const WEEKDAYS = words('Mon Tue Wed Thu Fri Sat Sun')
const ONSETS = words('b c d f g h j k l m n p r s t v w z br tr kr st gr dr pl sh th')
const VOWELS = words('a e i o u ai ea ou io')
const CODAS = Object.freeze(['', '', 'n', 'r', 'l', 's', 'th', 'k', 'm', 'x'])

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/** Picks of words, names, numbers, dates and times from one random source. */
export class TextWriter {
  constructor(private readonly random: RandomPick) {}

  /** An integer in [0, max). */
  below(max: number): number {
    return this.random(max)
  }

  /** An integer in [min, max]. */
  int(min: number, max: number): number {
    return min + this.random(max - min + 1)
  }

  one<T>(items: readonly T[]): T {
    return items[this.random(items.length)]!
  }

  /** One in `n` times. */
  chance(n: number): boolean {
    return this.random(n) === 0
  }

  /** A pronounceable lowercase word of `syllables` syllables, as names of people, places and products are. */
  word(syllables = 2): string {
    let out = ''
    for (let index = 0; index < syllables; index++) out += this.one(ONSETS) + this.one(VOWELS) + this.one(CODAS)
    return out
  }

  /** A capitalized name of two or three syllables. */
  name(): string {
    return capital(this.word(this.chance(3) ? 3 : 2))
  }

  /** A short reference: letters and digits, in one of a few forms. */
  code(): string {
    const letter = () => String.fromCharCode(65 + this.random(26))
    const digits = (count: number) => Array.from({ length: count }, () => String(this.random(10))).join('')
    switch (this.random(4)) {
      case 0: return `${letter()}${letter()}-${digits(4)}`
      case 1: return `${letter()}${digits(3)}${letter()}`
      case 2: return `${digits(2)}${letter()}${letter()}${digits(2)}`
      default: return `${letter()}${letter()}${letter()}${digits(3)}`
    }
  }

  /** A day of the year in one of a few forms. */
  date(): string {
    const day = this.int(1, 28)
    const month = this.random(12)
    switch (this.random(3)) {
      case 0: return `${day} ${MONTHS[month]}`
      case 1: return `${MONTHS[month]} ${day}`
      default: return `${2020 + this.random(7)}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    }
  }

  /** A time of day, `hh:mm` or with seconds. */
  clock(seconds = false): string {
    const two = (value: number) => String(value).padStart(2, '0')
    return `${two(this.random(24))}:${two(this.random(60))}${seconds ? `:${two(this.random(60))}` : ''}`
  }

  /** A decimal number below `whole`, with one or two decimals. */
  decimal(whole = 1_000): string {
    return this.chance(2) ? `${this.random(whole)}.${this.random(10)}` : `${this.random(whole)}.${String(this.random(100)).padStart(2, '0')}`
  }

  /** A count from 2 to `max`, with a thousands separator above 999. */
  count(max = 9_999): string {
    return String(this.int(2, max)).replace(/\B(?=(\d{3})+$)/g, ',')
  }

  /** An uppercase identifier of two words and a number, not one of `taken`; added to it. */
  key(taken: Set<string>): string {
    for (;;) {
      const first = this.one(COMPONENTS).toUpperCase()
      const second = (this.chance(2) ? this.one(MATERIALS) : this.one(ADJECTIVES)).toUpperCase()
      const number = this.int(1, 99)
      const key = this.chance(2) ? `${first}_${second}_${number}` : `${first}_${number}_${second}`
      if (taken.has(key)) continue
      taken.add(key)
      return key
    }
  }
}

// ── long documents ──────────────────────────────────────────────────────────────────────────────

/**
 * One kind of document section: its title lines, any lines that set up its body (a table's column row, a sheet's
 * field names), and several line grammars its body lines are drawn from, no two consecutive lines of one grammar.
 */
interface DocumentShape {
  open: (w: TextWriter) => string[]
  head?: (w: TextWriter) => string[]
  lines: ReadonlyArray<(w: TextWriter, index: number) => string>
}

const DOCUMENT_WORDS = words('notes log memo sheet tally record report digest summary roster diary journal minutes list')
const LEADS = words('Briefly Quickly Question Also Then Now Finally Lastly Please Next')
const QUANTITIES = words('count number total share tally sum')
const LEVELS = words('INFO WARN DEBUG ERROR NOTICE TRACE')
const COLUMNS = words('Code Name Item Count Weight Price Status Owner Place Date Batch Shelf Region Supplier Grade Notes')
const SETTINGS = words('limit retries window depth timeout ratio interval budget ceiling floor margin spacing cadence offset')
const TONES = words('thanks sorry noted agreed understood confirmed sure right fine okay')

/** A clause: who did what to how many of which things, and where. */
const deed = (w: TextWriter): string => `${w.name()} ${w.one(VERBS)} ${w.count(999)} ${w.one(ITEMS)} ${w.one(PREPOSITIONS)} ${w.name()}`

/** A second, shorter clause. */
const aside = (w: TextWriter): string => {
  switch (w.below(4)) {
    case 0: return `${w.count(99)} ${w.one(UNITS)} of ${w.one(MATERIALS)} (${w.code()})`
    case 1: return `${w.one(ADJECTIVES)} ${w.one(MATERIALS)} ${w.one(ITEMS)} ${w.one(VERBS)} ${w.clock()}`
    case 2: return `${w.name()} ${w.one(VERBS)} ${w.code()} ${w.one(PREPOSITIONS)} ${w.date()}`
    default: return `${w.count(500)} ${w.one(ITEMS)} ${w.one(STATUSES)}, ${w.name()}`
  }
}

/** Sometimes a short parenthetical, mostly nothing. */
const maybeNote = (w: TextWriter): string => {
  switch (w.below(5)) {
    case 0: return ` (${w.code()})`
    case 1: return ` (${w.one(STATUSES)})`
    case 2: return ` (${w.count(99)} ${w.one(UNITS)})`
    default: return ''
  }
}

const DOCUMENT_SHAPES: readonly DocumentShape[] = Object.freeze([
  // Day notes: dated prose.
  {
    open: (w) => [`${w.name()} ${w.one(DOCUMENT_WORDS)}, ${w.date()} to ${w.date()}`],
    lines: [
      (w) => `${w.date()}, ${deed(w)}. ${capital(aside(w))}.`,
      (w) => `${w.one(WEEKDAYS)} ${w.date()} - ${w.one(ADJECTIVES)} ${w.one(TOPICS)}; ${aside(w)}`,
      (w) => `${capital(deed(w))} on ${w.date()}${maybeNote(w)}.`,
      (w) => `Around ${w.clock()} ${w.name()} ${w.one(VERBS)} ${w.count(99)} ${w.one(ITEMS)}, ${w.one(PREPOSITIONS)} ${w.name()}.`,
      (w) => `${w.date()}: ${w.one(ADJECTIVES)} day. ${capital(aside(w))}; ${aside(w)}.`,
      (w) => `Then ${w.one(VERBS)} ${w.int(2, 999)} ${w.one(MATERIALS)} ${w.one(ITEMS)}, ${w.int(2, 40)} for ${w.name()}`,
    ],
  },
  // An internal memo: labelled paragraphs.
  {
    open: (w) => [`To: ${w.name()} ${w.name()}`, `From: ${w.name()} ${w.name()}`, `Re: ${w.one(TOPICS)} ${w.code()}`],
    lines: [
      (w) => `${capital(w.one(TOPICS))}: ${deed(w)}, and ${aside(w)}.`,
      (w) => `On ${w.one(TOPICS)}, ${w.name()} wants ${w.count(99)} ${w.one(ITEMS)} ${w.one(VERBS)} by ${w.date()}.`,
      (w) => `${capital(w.one(TOPICS))} (${w.code()}): ${w.one(STATUSES)} ${w.date()}, ${w.name()}${maybeNote(w)}.`,
      (w) => `So ${deed(w)}; ${w.one(TONES)}, ${w.name()}.`,
      (w) => `${capital(w.one(TOPICS))} ${w.code()}: ${w.one(STATUSES)} for ${w.name()} since ${w.date()}.`,
      (w) => `${capital(w.one(TOPICS))} ${w.count()}, ${w.one(QUANTITIES)} ${w.decimal(100)} kept for ${w.name()}.`,
    ],
  },
  // An operations log: stamped lines.
  {
    open: (w) => [`${w.name()}-${w.int(1, 99)} ${w.one(DOCUMENT_WORDS)} ${w.date()}`],
    lines: [
      (w) => `${w.clock(true)} ${w.one(LEVELS)} ${w.one(COMPONENTS)}-${w.int(1, 99)} ${w.one(VERBS)} ${w.count()} ${w.one(ITEMS)} in ${w.int(3, 9_999)} ms (${w.name()}, ${w.code()})`,
      (w) => `${w.clock(true)} ${w.one(LEVELS)} ${w.one(COMPONENTS)} ${w.one(STATUSES)}`,
      (w) => `${w.date()} ${w.clock(true)} ${w.one(COMPONENTS)}.${w.one(COMPONENTS)}#${w.int(1, 999)} ${w.one(LEVELS)} ${w.code()}`,
      (w) => `${w.one(LEVELS)} ${w.clock(true)} ${w.code()} took ${w.decimal(60)}s; ${w.int(1, 999)} queued`,
      (w) => `${w.clock(true)} ${w.one(COMPONENTS)} @ ${w.name()}: ${w.one(VERBS)} ${w.int(1, 99)}/${w.int(100, 999)}`,
      (w) => `${w.clock(true)} ${w.one(LEVELS)} ${w.one(COMPONENTS)}=${w.int(1, 9_999)} ${w.one(COMPONENTS)}=${w.one(STATUSES)} by=${w.name()}`,
    ],
  },
  // A pipe table.
  {
    open: (w) => [`${w.name()} ${w.one(TOPICS)} ${w.one(DOCUMENT_WORDS)} ${w.date()}`],
    head: (w) => [`| ${Array.from({ length: 6 }, () => w.one(COLUMNS)).join(' | ')} |`],
    lines: [
      (w) => `| ${w.code()} | ${w.name()} | ${w.one(STATUSES)} | ${w.count()} | ${w.one(ITEMS)} ${w.int(1, 999)} | ${w.decimal()} |`,
      (w) => `| ${w.name()} ${w.name()} | ${w.date()} | ${w.one(MATERIALS)} | | ${w.int(1, 99)} | ${w.one(STATUSES)} |`,
      (w) => `| ${w.int(1, 999)} | ${w.one(ADJECTIVES)} ${w.one(ITEMS)} | ${w.decimal(50)} ${w.one(UNITS)} | ${w.code()} | ${w.name()} | - |`,
      (w) => `| ${w.count()} | ${w.one(STATUSES)} | ${w.count()} | ${w.name()} | ${w.clock()} | ${w.date()} |`,
      (w) => `| ${w.code()} | ${w.one(ITEMS)} ${w.int(1, 999)} ${w.one(MATERIALS)} | ${w.decimal()} | ${w.decimal()} | ${w.name()} | ${w.int(1, 9)} |`,
    ],
  },
  // A field narrative: longer prose with times of day.
  {
    open: (w) => [`${w.name()} ${w.one(DOCUMENT_WORDS)} ${w.one(PREPOSITIONS)} ${w.name()}, ${w.date()}`],
    lines: [
      (w) => `By ${w.clock()} the ${w.count(99)} ${w.one(ADJECTIVES)} ${w.one(ITEMS)} ${w.one(PREPOSITIONS)} ${w.name()} were ${w.one(VERBS)}; ${deed(w)} before ${w.clock()}.`,
      (w) => `Ground ${w.one(PREPOSITIONS)} ${w.name()} was ${w.one(ADJECTIVES)} at ${w.clock()}, so ${w.name()} ${w.one(VERBS)} ${w.int(2, 99)} ${w.one(ITEMS)} by ${w.clock()}.`,
      (w) => `Reached ${w.name()} after ${w.int(2, 90)} ${w.one(UNITS)}${maybeNote(w)}; ${aside(w)}.`,
      (w) => `${w.name()} counted ${w.count(999)}, ${w.name()} ${w.count(999)}, ${w.name()} ${w.count(999)}.`,
      (w) => `At ${w.clock()}, ${w.one(ADJECTIVES)}; at ${w.clock()}, ${w.one(ADJECTIVES)} at ${w.name()}.`,
      (w) => `${w.name()} ${w.one(VERBS)} ${w.count(999)} ${w.one(MATERIALS)} ${w.one(ITEMS)} for ${w.name()} ${w.one(PREPOSITIONS)} ${w.name()}.`,
    ],
  },
  // A numbered checklist.
  {
    open: (w) => [`${w.name()} ${w.one(TOPICS)} ${w.one(DOCUMENT_WORDS)} ${w.code()}`],
    lines: [
      (w, index) => `${index + 1}) ${capital(w.one(VERBS))} ${w.count(999)} ${w.one(ITEMS)} ${w.one(PREPOSITIONS)} ${w.name()} - ${w.name()} - ${w.one(STATUSES)} ${w.date()}`,
      (w, index) => `${index + 1}) ${capital(w.one(ITEMS))} ${w.code()} - ${w.one(STATUSES)} - ${w.name()}`,
      (w, index) => `${index + 1}. ${capital(w.one(VERBS))} ${w.count(99)} ${w.one(MATERIALS)} ${w.one(ITEMS)} - ask ${w.name()}${maybeNote(w)}`,
      (w, index) => `${index + 1}) ${w.code()} - ${w.int(1, 99)} ${w.one(UNITS)} - due ${w.one(WEEKDAYS)} ${w.clock()}`,
      (w, index) => `${index + 1}) ${capital(w.one(ADJECTIVES))} ${w.one(ITEMS)} to ${w.name()}, ${w.name()} signs - ${w.clock()}`,
      (w, index) => `${index + 1}) ${w.name()} ${w.one(TOPICS)} - ${w.code()} ${w.one(STATUSES)} - ${w.name()} has ${w.count(99)}`,
    ],
  },
  // A support thread: messages with sender and time.
  {
    open: (w) => [`${w.code()} ${w.one(TOPICS)} ${w.name()} ${w.date()}`],
    lines: [
      (w) => `From: ${w.name()} ${w.name()}, ${w.one(WEEKDAYS)} ${w.date()} ${w.clock()}`,
      (w) => `${capital(deed(w))}; ${aside(w)}.`,
      (w) => `${capital(w.one(TONES))}, ${w.name()}. ${w.code()} is ${w.one(STATUSES)}, ${w.count(99)} ${w.one(ITEMS)} with ${w.name()}.`,
      (w) => `News on ${w.code()}? Asked ${w.name()} ${w.date()}.`,
      (w) => `${w.name()}, ${w.date()}: ${w.count(99)} ${w.one(ITEMS)} at ${w.clock()}, ${w.one(ADJECTIVES)} ${w.code()}.`,
      (w) => `${w.code()} ${w.one(STATUSES)} at ${w.clock()} - ${w.one(TONES)}, ${w.name()}`,
    ],
  },
  // An inventory sheet: comma-separated records.
  {
    open: (w) => [`${w.name()} ${w.one(DOCUMENT_WORDS)} ${w.code()}`],
    head: (w) => [Array.from({ length: 7 }, () => w.one(COLUMNS).toLowerCase()).join(',')],
    lines: [
      (w) => `${w.code()},${w.one(MATERIALS)} ${w.one(ITEMS)},${w.int(2, 9_999)},${w.name()},${w.one(STATUSES)},${w.date()},${w.decimal()}`,
      (w) => `${w.code()},${w.one(ITEMS)},,${w.name()},${w.one(STATUSES)},,`,
      (w) => `${w.int(1, 99_999)},${w.one(ADJECTIVES)} ${w.one(MATERIALS)} ${w.one(ITEMS)},${w.decimal()},${w.decimal()},${w.name()} ${w.name()},${w.date()},${w.one(STATUSES)}`,
      (w) => `"${w.name()}, ${w.name()}",${w.code()},${w.int(2, 999)},${w.one(UNITS)},${w.one(STATUSES)},${w.clock()},0`,
      (w) => `${w.code()};${w.one(ITEMS)};${w.int(2, 999)};${w.name()};${w.date()}`,
      (w) => `${w.code()},${w.one(MATERIALS)},${w.int(2, 99)},${w.int(2, 99)},${w.int(2, 99)},${w.name()},${w.one(STATUSES)}`,
    ],
  },
  // An experiment schedule: runs with settings and results.
  {
    open: (w) => [`${w.name()} ${w.one(TOPICS)} runs, ${w.date()}`],
    lines: [
      (w) => `Run ${w.code()} ${w.date()} ${w.clock()}, ${w.one(COMPONENTS)} ${w.decimal()}, ${w.one(COMPONENTS)} ${w.decimal()}, ${w.name()} saw ${w.count(999)} ${w.one(ADJECTIVES)} ${w.one(ITEMS)} ${w.code()}`,
      (w) => `${w.code()}: ${w.one(SETTINGS)} ${w.int(1, 999)} x ${w.one(SETTINGS)} ${w.decimal(10)} gave ${w.decimal()} (${w.int(2, 40)} trials)`,
      (w) => `${w.one(WEEKDAYS)} ${w.clock()} - ${w.clock()} for ${w.name()}, ${w.one(MATERIALS)} batch ${w.code()}`,
      (w) => `Redo ${w.code()}, ${w.one(SETTINGS)} ${w.decimal(100)}%, ${w.name()} ${w.date()}`,
      (w) => `${w.date()} / ${w.name()} / ${w.one(COMPONENTS)} ${w.decimal(100)} / ${w.one(COMPONENTS)} ${w.decimal(100)} / ${w.one(STATUSES)}`,
      (w) => `Arm ${w.int(1, 9)}: ${w.count(999)} ${w.one(ITEMS)}, mean ${w.decimal(100)}, spread ${w.decimal(10)}`,
    ],
  },
  // Configuration entries: lowercase keys and values.
  {
    open: (w) => [`${w.one(COMPONENTS)} ${w.one(SETTINGS)} for ${w.name()} ${w.code()}`],
    lines: [
      (w) => `${w.one(COMPONENTS)}.${w.one(SETTINGS)} = ${w.int(1, 9_999)}`,
      (w) => `${w.one(COMPONENTS)}_${w.one(SETTINGS)}=${w.decimal(100)}  # ${w.one(ADJECTIVES)}, ${w.name()} ${w.date()}`,
      (w) => `${w.one(COMPONENTS)}-${w.int(1, 999)}.${w.one(SETTINGS)} = ${w.one(STATUSES)}:${w.int(1, 9_999)}`,
      (w) => `${w.one(SETTINGS)} = ${w.int(1, 99)} ${w.one(UNITS)}, ${w.one(SETTINGS)} = ${w.int(1, 99)} ${w.one(UNITS)}`,
      (w) => `# ${w.name()} ${w.one(VERBS)} ${w.code()} on ${w.date()}${maybeNote(w)}`,
      (w) => `${w.one(COMPONENTS)}-${w.int(1, 99)}.host = ${w.word(2)}.${w.word(2)}.${w.one(COMPONENTS)}`,
    ],
  },
  // A shipping manifest: slash-separated consignments.
  {
    open: (w) => [`${w.name()} to ${w.name()} ${w.code()}, ${w.one(WEEKDAYS)} ${w.date()}`],
    lines: [
      (w) => `${w.code()} / ${w.count(99)} ${w.one(ITEMS)} / ${w.decimal(900)} kg / ${w.name()}`,
      (w) => `${w.code()} ${w.one(MATERIALS)} ${w.one(ITEMS)} x${w.int(2, 99)} ~ ${w.decimal(90)} m3 ~ bay ${w.int(1, 40)}`,
      (w) => `seal ${w.code()} on ${w.int(1, 9)}/${w.int(10, 99)}, driver ${w.name()}, ${w.clock()} out`,
      (w) => `${w.int(1, 999)} + ${w.int(1, 999)} ${w.one(UNITS)} for ${w.name()} (${w.one(STATUSES)})`,
      (w) => `${w.name()} ${w.name()} @ ${w.name()} dock ${w.int(1, 20)} / ${w.date()} / ${w.count(999)} ${w.one(UNITS)}`,
    ],
  },
  // A ledger: signed amounts with payees.
  {
    open: (w) => [`${w.name()} ${w.one(TOPICS)} ledger ${w.code()}, ${w.date()}`],
    lines: [
      (w) => `${w.date()}  +${w.count()}.${String(w.below(100)).padStart(2, '0')}  ${w.name()} ${w.one(TOPICS)}`,
      (w) => `${w.date()}  -${w.decimal(9_000)}  ${w.one(ITEMS)} from ${w.name()}${maybeNote(w)}`,
      (w) => `${w.code()} ${w.one(TOPICS)} ${w.decimal(500)} x ${w.int(2, 40)} = ${w.decimal(20_000)}`,
      (w) => `carried ${w.count()} to ${w.one(MONTHS)}, left ${w.decimal(99_999)}`,
      (w) => `${w.one(MONTHS)} ${w.int(1, 28)} refund ${w.code()} ${w.decimal(300)} to ${w.name()} ${w.name()}`,
      (w) => `${w.int(10, 99)}% of ${w.count()} for ${w.one(TOPICS)}, ${w.int(10, 99)}% for ${w.name()}`,
    ],
  },
])

/** A section title after the first: one of several heading or transition styles, or the shape's own title. */
function sectionTitle(w: TextWriter, shape: DocumentShape): string[] {
  switch (w.below(8)) {
    case 0: return [`${capital(w.one(TOPICS))} ${w.one(DOCUMENT_WORDS)} ${w.code()}`]
    case 1: return [`${w.name()} ${w.one(DOCUMENT_WORDS)}, ${w.one(WEEKDAYS)} ${w.date()}`]
    case 2: return [`${w.int(2, 9)}. ${capital(w.one(TOPICS))} (${w.name()})`]
    case 3: return [`${w.name()} ${w.name()} on ${w.one(TOPICS)}, ${w.date()}:`]
    case 4: return [`-- ${w.one(TOPICS)} ${w.one(DOCUMENT_WORDS)} ${w.date()} --`]
    case 5: return [`${capital(w.one(ADJECTIVES))} ${w.one(TOPICS)} ${w.one(DOCUMENT_WORDS)} from ${w.name()}`]
    case 6: return [`${w.one(MONTHS)} ${w.int(1, 28)} ${w.one(TOPICS)} update, ${w.name()}`]
    default: return shape.open(w)
  }
}

const NOTE_VERBS = words('note log list count mark flag file tally')
const SHOW_VERBS = words('show give reach hold need carry')
const ASK_OPENERS = words('Can Could Would Will')
const CHECK_VERBS = words('check confirm see verify find say tell')
const SUMMARY_VERBS = words('Summarize Recap Condense Outline Shorten Digest Review Skim')
const HANDOVERS = Object.freeze(['send it to', 'pass it to', 'share it with', 'post it for', 'mail it to', 'hand it to', 'copy in'])
const RANK_VERBS = words('rank sort order group split sum')
const CLOSING_TAILS = Object.freeze(['', '', '', ' please', ' when you can', ' by tonight', ' for me', ' first thing'])

/**
 * The closing line of a long document: a question in one of several phrasings with no fixed opening word, a short
 * request, a note or a total, every few words a pick of its own. Null for a document that simply ends on a body line.
 */
function documentClosing(w: TextWriter): string | null {
  // Sometimes behind a short lead word (`Also, which ...`), most often not.
  const lead = w.chance(3) ? `${w.one(LEADS)}, ` : ''
  const led = (text: string): string => (lead === '' ? capital(text) : lead + text)
  const tail = w.one(CLOSING_TAILS)
  switch (w.below(18)) {
    // Questions.
    case 0: return led(`${w.name()}: what ${w.one(QUANTITIES)} of ${w.one(ITEMS)} were ${w.one(VERBS)} ${w.one(PREPOSITIONS)} ${w.name()}?`)
    case 1: return led(`which ${w.one(ADJECTIVES)} ${w.one(ITEMS)} did ${w.name()} ${w.one(NOTE_VERBS)} ${w.one(PREPOSITIONS)} ${w.date()}?`)
    case 2: return `Who ${w.one(VERBS)} the ${w.one(MATERIALS)} ${w.one(ITEMS)} ${w.one(PREPOSITIONS)} ${w.name()}${tail}?`
    case 3: return `${w.name()}, what ${w.one(STATUSES)} ${w.one(QUANTITIES)} do ${w.code()} and ${w.name()} ${w.one(SHOW_VERBS)}?`
    case 4: return `How many ${w.one(ITEMS)} did ${w.name()} ${w.one(NOTE_VERBS)} after ${w.date()}${tail}?`
    case 5: return `${w.one(ASK_OPENERS)} you ${w.one(CHECK_VERBS)} if ${w.code()} was ${w.one(VERBS)} before ${w.clock()} on ${w.date()}?`
    case 6: return `Why are ${w.count(99)} ${w.one(ITEMS)} still ${w.one(STATUSES)} at ${w.name()} since ${w.date()}?`
    case 7: return `Is ${w.code()} ${w.one(STATUSES)} or ${w.one(STATUSES)} for ${w.name()} ${w.name()} now?`
    case 8: return `Where did the ${w.count(999)} ${w.one(MATERIALS)} ${w.one(ITEMS)} from ${w.name()} end up${tail}?`
    // Requests, notes and totals: no question mark.
    case 9: return `${w.one(SUMMARY_VERBS)} the ${w.one(TOPICS)} lines for ${w.name()} in ${w.int(2, 9)} bullets${tail}.`
    case 10: return `${capital(w.one(RANK_VERBS))} the ${w.one(ADJECTIVES)} ${w.one(ITEMS)} by ${w.one(COLUMNS).toLowerCase()} then ${w.one(HANDOVERS)} ${w.name()}${tail}.`
    case 11: return `${w.name()} needs the ${w.one(TOPICS)} ${w.one(QUANTITIES)} by ${w.one(WEEKDAYS)} ${w.clock()}`
    case 12: return `End of ${w.one(DOCUMENT_WORDS)} ${w.code()}, ${w.count()} entries, ${w.name()} ${w.date()}`
    case 13: return `Total ${w.count()} ${w.one(UNITS)} over ${w.int(2, 99)} ${w.one(ITEMS)}, checked ${w.date()} by ${w.name()}.`
    case 14: return `Signed ${w.name()} ${w.name()}, ${w.one(WEEKDAYS)} ${w.clock()}`
    case 15: return led(`flag anything ${w.one(STATUSES)} past ${w.date()} for ${w.name()}${tail}.`)
    case 16: return `List what ${w.name()} ${w.one(VERBS)} ${w.one(PREPOSITIONS)} ${w.code()}, newest first${tail}.`
    default: return null
  }
}

/** How many sections a long document has, at least and at most. */
const SECTIONS_MIN = 4
const SECTIONS_MAX = 6

/** The sections of a sequence: its first picks, distinct shapes in order, as `writeOrdinaryDocument` makes them. */
function pickDocumentSections(w: TextWriter): number[] {
  // The first pick of a seeded sequence can follow its seed closely (`fixedSequence`): it decides nothing.
  w.below(2)
  const order = Array.from({ length: DOCUMENT_SHAPES.length }, (_, shape) => shape)
  const count = SECTIONS_MIN + w.below(SECTIONS_MAX - SECTIONS_MIN + 1)
  // A partial Fisher-Yates shuffle: `count` shapes, none twice.
  for (let index = 0; index < count; index += 1) {
    const swap = index + w.below(order.length - index)
    ;[order[index], order[swap]] = [order[swap]!, order[index]!]
  }
  return order.slice(0, count)
}

/** How many shapes a long document's sections are drawn from. */
export const ORDINARY_DOCUMENT_SHAPES = DOCUMENT_SHAPES.length

/** The section shapes (each 0 to `ORDINARY_DOCUMENT_SHAPES` - 1, none twice) `writeOrdinaryDocument` gives a fresh sequence of `random`. */
export function ordinaryDocumentSections(random: RandomPick): number[] {
  return pickDocumentSections(new TextWriter(random))
}

/** The shape of the first section `writeOrdinaryDocument` gives a fresh sequence of `random`. */
export function ordinaryDocumentShape(random: RandomPick): number {
  return ordinaryDocumentSections(random)[0]!
}

/**
 * A long ordinary document of at least `minChars` characters, its length drawn afresh: four to six sections of
 * distinct shapes, each with its own title and body lines drawn from several line grammars, the length split unevenly
 * between them, and mostly a closing line (a question, a request, a note or a total), sometimes none. The target length
 * is drawn from `minChars` to 1.5 times `minChars`, and the text stops on the first line that reaches it, so a
 * document can run past 1.5 times `minChars` by up to one line. Lines are joined by newlines. The same `random`
 * sequence gives the same document.
 */
export function writeOrdinaryDocument(random: RandomPick, minChars: number): string {
  const w = new TextWriter(random)
  const sections = pickDocumentSections(w).map((index) => DOCUMENT_SHAPES[index]!)
  const target = minChars + w.below(Math.floor(minChars / 2) + 1)
  const weights = sections.map(() => 2 + w.below(4))
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0)
  const closing = documentClosing(w)
  const closingLength = closing === null ? 0 : closing.length + 1
  const lines: string[] = []
  // Lines are joined by newlines: the text is `length` - 1 characters long before its closing line.
  let length = 0
  const push = (line: string): void => {
    lines.push(line)
    length += line.length + 1
  }
  let budget = 0
  sections.forEach((shape, section) => {
    const last = section === sections.length - 1
    budget += Math.round(((target - closingLength) * weights[section]!) / totalWeight)
    for (const line of section === 0 ? shape.open(w) : sectionTitle(w, shape)) push(line)
    for (const line of shape.head?.(w) ?? []) push(line)
    let index = 0
    let previous = -1
    const grammars = shape.lines.length
    // At least two body lines a section; the last section runs until the document is long enough.
    while (index < 2 || (last ? length - 1 + closingLength < target : length < budget)) {
      const grammar = previous < 0 ? w.below(grammars) : (previous + 1 + w.below(grammars - 1)) % grammars
      previous = grammar
      push(shape.lines[grammar]!(w, index))
      index += 1
    }
  })
  if (closing !== null) push(closing)
  return lines.join('\n')
}
