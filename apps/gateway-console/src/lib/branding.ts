import type { Branding } from '../api/types'
import { BRANDING_LOGO_MIME_TYPES, BRANDING_MAX_LOGO_BYTES } from '../../../cli/src/gateway/console-api/types.ts'

/** Why a picked file cannot be a logo, or null. */
export function logoFileError(file: { type: string; size: number }): string | null {
  if (!BRANDING_LOGO_MIME_TYPES.some((type) => type === file.type)) return 'Use a PNG, JPEG, WebP or SVG image.'
  if (file.size > BRANDING_MAX_LOGO_BYTES) return `Use an image of at most ${BRANDING_MAX_LOGO_BYTES / 1024} KiB.`
  return null
}

/** Whether Save may send the draft: not while a picked logo is still being read, which would save without it. */
export function canSaveBranding(draft: Branding | null, state: { readingLogos: number; saving: boolean }): draft is Branding {
  return draft !== null && state.readingLogos === 0 && !state.saving && (draft.logo === null || Boolean(draft.name?.trim()))
}

/** The image for each theme, skipping those that failed to load; null shows the name. */
export function brandLogos(branding: Branding, failed: readonly string[]): { light: string | null; dark: string | null } {
  const working = (logo: string | null) => (logo && !failed.includes(logo) ? logo : null)
  const light = working(branding.logo)
  return { light, dark: working(branding.logoDark) ?? light }
}

/** The draft once `submitted` is saved: gone (null), unless it was edited while the save ran. */
export function draftAfterSave<T>(draft: T | null, submitted: T | null): T | null {
  return draft === submitted ? null : draft
}
