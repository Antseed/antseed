import type { CatalogServiceCapabilities, VideoInputKind } from '@antseed/node'

/** A complete 1x1 PNG, since a router may decode the image of a request it is asked about. */
export const SAMPLE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4//8/AAX+Av4zEpUUAAAAAElFTkSuQmCC', 'base64')

/** A complete MP4 of one black 16x16 frame, with `TIME` in place of its length in seconds. */
const SAMPLE_MP4 = Buffer.from(
  'AAAAGGZ0eXBpc29tAAACAGlzb21hdmMxAAACX21vb3YAAABsbXZoZAAAAAAAAAAAAAAAAAAAAAFUSU1FAAEAAAEAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAA' +
  'AAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAHrdHJhawAAAFx0a2hkAAAAAwAAAAAAAAAAAAAAAQAAAABUSU1FAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAA' +
  'AAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAQAAAAEAAAAAABh21kaWEAAAAgbWRoZAAAAAAAAAAAAAAAAAAAAAFUSU1FVcQAAAAAACFoZGxyAAAAAAAAAAB2aWRlAAAAAAAAAAAAAAAAAAAA' +
  'AT5taW5mAAAAFHZtaGQAAAABAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAD+c3RibAAAAJZzdHNkAAAAAAAAAAEAAACGYXZjMQAAAAAAAAABAAAA' +
  'AAAAAAAAAAAAAAAAAAAQABAASAAAAEgAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABj//wAAADBhdmNDAULACv/hABdnQsAKphF7ARAAAAMAEAAAAwAg8SJh' +
  'GAEABmjIQg8sgAAAABhzdHRzAAAAAAAAAAEAAAABVElNRQAAABxzdHNjAAAAAAAAAAEAAAABAAAAAQAAAAEAAAAYc3RzegAAAAAAAAAAAAAAAQAAABIAAAAUc3RjbwAAAAAAAAABAAAC' +
  'fwAAABptZGF0AAAADmWIggK///+HooAAoW/A',
  'base64',
).toString('latin1')

/** The fields a video create sends each media input in, the common name first: sellers announce which of them they take. */
const VIDEO_INPUT_FIELDS: Record<VideoInputKind, readonly string[]> = {
  first_frame: ['image_url', 'start_image_url', 'first_frame_url', 'first_image_url'],
  last_frame: ['end_image_url', 'tail_image_url', 'last_frame_url', 'last_image_url'],
  reference_image: ['reference_image_urls', 'reference_image_url', 'ref_image_urls', 'image_urls', 'image_url', 'elements'],
  video: ['video_url'],
  reference_video: ['reference_video_urls', 'video_urls'],
  audio: ['audio_url', 'reference_audio_urls', 'audio_urls'],
}

const SAMPLE_IMAGE = `data:image/png;base64,${SAMPLE_PNG.toString('base64')}`

/** The longest video a seller can list. */
const MAX_SECONDS = 3600

function uint32(value: number): Buffer {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(value)
  return bytes
}

/** An MP4 that lasts `seconds`: a source video must be as long as the `duration` beside it. */
function sampleVideo(seconds: number): string {
  const bytes = Buffer.from(SAMPLE_MP4.replaceAll('TIME', () => uint32(seconds).toString('latin1')), 'latin1')
  return `data:video/mp4;base64,${bytes.toString('base64')}`
}

/** A silent WAV that lasts `seconds`, for the same reason. Its low sample rate keeps an hour of it under 10 KB. */
function sampleAudio(seconds: number): string {
  const rate = 2
  const wav = Buffer.alloc(44 + seconds * rate, 0x80)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20) // PCM
  wav.writeUInt16LE(1, 22) // mono
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate, 28)
  wav.writeUInt16LE(1, 32)
  wav.writeUInt16LE(8, 34) // bits per sample
  wav.write('data', 36)
  wav.writeUInt32LE(seconds * rate, 40)
  return `data:audio/wav;base64,${wav.toString('base64')}`
}

/** The lengths to ask for a video of, in the seller's order. Throws on ones no seller can announce, which a saved peer may still hold. */
function videoDurations(capabilities: CatalogServiceCapabilities | undefined): Set<number> {
  const { durationsSeconds: listed = [] } = capabilities?.video ?? {}
  if (!Array.isArray(listed) || !listed.every((seconds) => Number.isInteger(seconds) && seconds >= 1 && seconds <= MAX_SECONDS)) {
    throw new Error('invalid video.durationsSeconds')
  }
  return new Set(listed.length > 0 ? listed : [5])
}

/** The field one input is sent in on a round, going through them in turn. Every input has at least one. */
function fieldOfRound(fields: readonly string[], round: number): string {
  const field = fields[round % fields.length]
  if (field === undefined) throw new Error('a required video input has no field')
  return field
}

/**
 * The fields to send the media inputs a seller's video model requires in, ones it announces for them. A seller can
 * announce several fields for an input without saying which one it requires, so `first` has each of them at least
 * once, and `others` the remaining combinations. Throws on inputs no seller can announce, as above.
 */
function videoInputFields(capabilities: CatalogServiceCapabilities | undefined): { required: VideoInputKind[]; first: string[][]; others: string[][] } {
  const { requiredInputs: required = [] } = capabilities?.video ?? {}
  if (!Array.isArray(required) || new Set(required).size !== required.length
    || !required.every((kind) => typeof kind === 'string' && Object.hasOwn(VIDEO_INPUT_FIELDS, kind))) throw new Error('invalid video.requiredInputs')

  const announces = (field: string) => capabilities?.supportedParameters?.includes(field) === true
  // `image_url` is the character or style of a video that is edited, and the opening frame of any other.
  const isEdit = required.includes('video') || announces('video_url')
  const options = required.map((kind) => {
    const fields = VIDEO_INPUT_FIELDS[kind]
    const imageUrlLast = kind === (isEdit ? 'first_frame' : 'reference_image')
    const announced = (imageUrlLast ? [...fields.filter((name) => name !== 'image_url'), 'image_url'] : fields).filter(announces)
    return announced.length > 0 ? announced : fields.slice(0, 1)
  })
  const combinations = options.reduce<string[][]>((made, fields) => made.flatMap((start) => fields.map((field) => [...start, field])), [[]])
  // Two inputs need two fields, unless the seller announces only one for both.
  const distinct = (fields: string[]) => new Set(fields).size
  const most = Math.max(...combinations.map(distinct))
  const usable = combinations.filter((fields) => distinct(fields) === most)
  const rounds = Math.max(1, ...options.map((fields) => fields.length))
  const first = Array.from({ length: rounds }, (_, round) => options.map((fields) => fieldOfRound(fields, round)))
    .filter((fields) => distinct(fields) === most)
  // A round that gave two inputs one field is left out: the fields only it had come in other combinations.
  const missing = (fields: string[]) => fields.filter((field, input) => !first.some((tried) => tried[input] === field)).length
  for (;;) {
    const next = usable.reduce<string[]>((best, fields) => (missing(fields) > missing(best) ? fields : best), [])
    if (missing(next) === 0) break
    first.push(next)
  }
  const tried = new Set(first.map((fields) => fields.join()))
  return { required, first, others: usable.filter((fields) => !tried.has(fields.join())) }
}

function sampleSource(kind: VideoInputKind, seconds: number): string {
  if (kind === 'audio') return sampleAudio(seconds)
  if (kind === 'video' || kind === 'reference_video') return sampleVideo(seconds)
  return SAMPLE_IMAGE
}

function sampleMedia(kind: VideoInputKind, field: string, seconds: number): unknown {
  if (field === 'elements') return [{ frontal_image_url: SAMPLE_IMAGE, reference_image_urls: [SAMPLE_IMAGE] }]
  const source = sampleSource(kind, seconds)
  return field.endsWith('_urls') ? [source] : source
}

/**
 * What to ask a seller's video model for: each length it lists, `withMedia` with the media it requires on every create,
 * as long as that. Every length comes with each announced field once before any other combination of fields.
 */
export function* sampleVideos(capabilities: CatalogServiceCapabilities | undefined, withMedia: boolean): Generator<{ seconds: number; media: Record<string, unknown> }> {
  const { required, first, others } = videoInputFields(capabilities)
  const durations = videoDurations(capabilities)
  for (const choices of [first, others]) {
    for (const seconds of durations) {
      for (const fields of choices) {
        yield { seconds, media: withMedia ? Object.fromEntries(required.map((kind, index) => [fields[index], sampleMedia(kind, fields[index] ?? '', seconds)])) : {} }
      }
    }
  }
}
