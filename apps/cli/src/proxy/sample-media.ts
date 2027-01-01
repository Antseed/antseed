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

/** A field every required input has by now, so a missing one is a bug here. */
function fieldOf(field: string | null | undefined): string {
  if (field == null) throw new Error('no field for a required video input')
  return field
}

/**
 * The field to send each media input a seller's video model requires in, one it announces for it. A seller can
 * announce several fields for a reference image without saying which one it requires, so this gives one choice of
 * fields for each. Throws on inputs no seller can announce, as above.
 */
function videoInputFields(capabilities: CatalogServiceCapabilities | undefined): Array<Array<[kind: VideoInputKind, field: string]>> {
  const { requiredInputs: required = [] } = capabilities?.video ?? {}
  if (!Array.isArray(required) || new Set(required).size !== required.length
    || !required.every((kind) => typeof kind === 'string' && Object.hasOwn(VIDEO_INPUT_FIELDS, kind))) throw new Error('invalid video.requiredInputs')

  const announces = (field: string) => capabilities?.supportedParameters?.includes(field) === true
  const fieldsFor = (kind: VideoInputKind, imageUrlLast = false): string[] => {
    const fields = VIDEO_INPUT_FIELDS[kind]
    const announced = (imageUrlLast ? [...fields.filter((name) => name !== 'image_url'), 'image_url'] : fields).filter(announces)
    return announced.length > 0 ? announced : [fieldOf(fields[0])]
  }

  // `image_url` is the character or style of a video that is edited, and the opening frame of any other.
  const isEdit = required.includes('video') || announces('video_url')
  const frames = fieldsFor('first_frame', isEdit)
  const references = required.includes('reference_image') ? fieldsFor('reference_image', !isEdit) : [null]
  // Two images need two fields, unless the seller announces only one.
  const apart = required.includes('first_frame') ? references.filter((reference) => frames.some((frame) => frame !== reference)) : references
  return (apart.length > 0 ? apart : references).map((reference) => required.map((kind) => [
    kind,
    kind === 'reference_image' ? fieldOf(reference)
      : kind === 'first_frame' ? frames.find((frame) => frame !== reference) ?? fieldOf(frames[0])
        : fieldOf(fieldsFor(kind)[0]),
  ]))
}

function sampleMedia(kind: VideoInputKind, field: string, seconds: number): unknown {
  if (field === 'elements') return [{ frontal_image_url: SAMPLE_IMAGE, reference_image_urls: [SAMPLE_IMAGE] }]
  const value = kind === 'audio' ? sampleAudio(seconds)
    : kind === 'video' || kind === 'reference_video' ? sampleVideo(seconds)
      : SAMPLE_IMAGE
  return field.endsWith('_urls') ? [value] : value
}

/** What to ask a seller's video model for: each length it lists, `withMedia` with the media it requires on every create, as long as that. */
export function* sampleVideos(capabilities: CatalogServiceCapabilities | undefined, withMedia: boolean): Generator<{ seconds: number; media: Record<string, unknown> }> {
  const choices = videoInputFields(capabilities)
  for (const seconds of videoDurations(capabilities)) {
    for (const fields of choices) {
      yield { seconds, media: withMedia ? Object.fromEntries(fields.map(([kind, field]) => [field, sampleMedia(kind, field, seconds)])) : {} }
    }
  }
}
