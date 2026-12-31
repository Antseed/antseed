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

/** A silent WAV that lasts `seconds`, for the same reason. Its low sample rate keeps it small. */
function sampleAudio(seconds: number): string {
  const rate = 100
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

/**
 * The media a seller's video model requires on every create, each in a field the seller announces for it. A seller
 * can announce several fields for a reference image without saying which one it requires, so this yields one set of
 * media per field. Throws on options no seller can announce, which a saved peer may still hold.
 */
export function* sampleVideoInputs(capabilities: CatalogServiceCapabilities | undefined, seconds: number): Generator<Record<string, unknown>> {
  const required = capabilities?.video?.requiredInputs ?? []
  if (!Array.isArray(required) || new Set(required).size !== required.length
    || !required.every((kind) => typeof kind === 'string' && Object.hasOwn(VIDEO_INPUT_FIELDS, kind))) throw new Error('invalid video.requiredInputs')
  if (required.length === 0) return yield {}
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_SECONDS) throw new Error('invalid video.durationsSeconds')

  const announces = (field: string) => capabilities?.supportedParameters?.includes(field) === true
  const fieldsFor = (kind: VideoInputKind, imageUrlLast = false): string[] => {
    const fields = VIDEO_INPUT_FIELDS[kind]
    const announced = (imageUrlLast ? [...fields.filter((name) => name !== 'image_url'), 'image_url'] : fields).filter(announces)
    return announced.length > 0 ? announced : [fields[0]!]
  }
  const image = `data:image/png;base64,${SAMPLE_PNG.toString('base64')}`
  const media = (kind: VideoInputKind, field: string) => {
    if (field === 'elements') return [{ frontal_image_url: image, reference_image_urls: [image] }]
    const value = kind === 'audio' ? sampleAudio(seconds)
      : kind === 'video' || kind === 'reference_video' ? sampleVideo(seconds)
        : image
    return field.endsWith('_urls') ? [value] : value
  }

  // `image_url` is the character or style of a video that is edited, and the opening frame of any other.
  const isEdit = required.includes('video') || announces('video_url')
  const frames = fieldsFor('first_frame', isEdit)
  const references = required.includes('reference_image') ? fieldsFor('reference_image', !isEdit) : [null]
  // Two images need two fields, unless the seller announces only one.
  const apart = required.includes('first_frame') ? references.filter((reference) => frames.some((frame) => frame !== reference)) : references
  for (const reference of apart.length > 0 ? apart : references) {
    yield Object.fromEntries(required.map((kind) => {
      const field = kind === 'reference_image' ? reference!
        : kind === 'first_frame' ? frames.find((frame) => frame !== reference) ?? frames[0]!
          : fieldsFor(kind)[0]!
      return [field, media(kind, field)]
    }))
  }
}
