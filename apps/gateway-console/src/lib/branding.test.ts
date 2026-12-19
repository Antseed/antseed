import { describe, expect, it } from 'vitest'
import { draftAfterSave, logoFileError } from './branding'

describe('branding form', () => {
  it('keeps an edit made while the save ran, and drops a draft that was saved', () => {
    const submitted = { name: 'Example Co' }
    expect(draftAfterSave(submitted, submitted)).toBeNull()
    const edited = { ...submitted, name: 'Example Company' }
    expect(draftAfterSave(edited, submitted)).toBe(edited)
  })

  it('refuses files the gateway would refuse', () => {
    expect(logoFileError({ type: 'image/svg+xml', size: 256 * 1024 })).toBeNull()
    expect(logoFileError({ type: 'image/gif', size: 10 })).toMatch(/PNG/)
    expect(logoFileError({ type: 'image/png', size: 256 * 1024 + 1 })).toMatch(/256 KiB/)
  })
})
