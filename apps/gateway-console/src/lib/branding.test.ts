import { describe, expect, it } from 'vitest'
import { brandLogos, canSaveBranding, draftAfterSave, logoFileError } from './branding'

describe('branding form', () => {
  it('keeps an edit made while the save ran, and drops a draft that was saved', () => {
    const submitted = { name: 'Example Co' }
    expect(draftAfterSave(submitted, submitted)).toBeNull()
    const edited = { ...submitted, name: 'Example Company' }
    expect(draftAfterSave(edited, submitted)).toBe(edited)
  })

  it('does not save while a picked logo is still being read', () => {
    const draft = { name: 'Example Co', logo: null, logoDark: null }
    expect(canSaveBranding(draft, { readingLogos: 1, saving: false })).toBe(false)
    expect(canSaveBranding(draft, { readingLogos: 0, saving: false })).toBe(true)
    expect(canSaveBranding(draft, { readingLogos: 0, saving: true })).toBe(false)
    expect(canSaveBranding({ ...draft, name: ' ', logo: 'light' }, { readingLogos: 0, saving: false })).toBe(false)
    expect(canSaveBranding(null, { readingLogos: 0, saving: false })).toBe(false)
  })

  it('keeps the working logo when the other one fails to load', () => {
    const branding = { name: 'Example Co', logo: 'light', logoDark: 'dark' }
    expect(brandLogos(branding, [])).toEqual({ light: 'light', dark: 'dark' })
    expect(brandLogos(branding, ['dark'])).toEqual({ light: 'light', dark: 'light' })
    expect(brandLogos(branding, ['light'])).toEqual({ light: null, dark: 'dark' })
    expect(brandLogos({ ...branding, logoDark: null }, ['light'])).toEqual({ light: null, dark: null })
  })

  it('refuses files the gateway would refuse', () => {
    expect(logoFileError({ type: 'image/svg+xml', size: 256 * 1024 })).toBeNull()
    expect(logoFileError({ type: 'image/gif', size: 10 })).toMatch(/PNG/)
    expect(logoFileError({ type: 'image/png', size: 256 * 1024 + 1 })).toMatch(/256 KiB/)
  })
})
