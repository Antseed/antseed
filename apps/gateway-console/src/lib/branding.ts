import { BRANDING_LOGO_MIME_TYPES, BRANDING_MAX_LOGO_BYTES } from '../../../cli/src/gateway/console-api/types.ts'

/** Why a picked file cannot be a logo, or null. */
export function logoFileError(file: { type: string; size: number }): string | null {
  if (!BRANDING_LOGO_MIME_TYPES.includes(file.type)) return 'Use a PNG, JPEG, WebP or SVG image.'
  if (file.size > BRANDING_MAX_LOGO_BYTES) return `Use an image of at most ${BRANDING_MAX_LOGO_BYTES / 1024} KiB.`
  return null
}

/** The draft once `submitted` is saved: gone (null), unless it was edited while the save ran. */
export function draftAfterSave<T>(draft: T | null, submitted: T | null): T | null {
  return draft === submitted ? null : draft
}
