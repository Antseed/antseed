import { asObject, badRequest } from '../console-api/serialize.js'
import { BRANDING_MAX_LOGO_BYTES, BRANDING_MAX_NAME_LENGTH, type Branding, type BrandingLogoMimeType } from '../console-api/types.js'
import type { GatewayStore } from '../store.js'
import { recordAudit, type Actor, type ServiceContext } from './context.js'

const BRANDING_SETTING = 'branding'
/** Uploaded images only: a remote URL would report every sign-in to another host. */
const LOGO_DATA_URL = /^data:([a-z+/]+);base64,([A-Za-z0-9+/]+={0,2})$/

export function readBranding(store: GatewayStore): Branding {
  return { name: null, logo: null, logoDark: null, ...(store.getSetting<Partial<Branding>>(BRANDING_SETTING) ?? {}) }
}

function nameField(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw badRequest('name must be text or null')
  const name = value.trim()
  if (name.length > BRANDING_MAX_NAME_LENGTH) throw badRequest(`name must be at most ${BRANDING_MAX_NAME_LENGTH} characters`)
  return name || null
}

/**
 * Whether the bytes are a complete file of the format: its signature and its
 * end. Catches renamed, empty and cut-off files without an image decoder; the
 * console shows the name when a browser still cannot draw one.
 */
const LOGO_CHECKS = {
  'image/png': (bytes) => bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    && bytes.toString('latin1', 12, 16) === 'IHDR' && bytes.includes('IDAT') && bytes.includes('IEND'),
  'image/jpeg': (bytes) => bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) && bytes.includes(Buffer.from('ffd9', 'hex')),
  'image/webp': (bytes) => bytes.length > 20 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
    && bytes.readUInt32LE(4) + 8 <= bytes.length,
  'image/svg+xml': (bytes) => /<svg[\s>/][\s\S]*(?:<\/svg\s*>|\/>)/.test(bytes.toString('utf8')),
} satisfies Record<BrandingLogoMimeType, (bytes: Buffer) => boolean>

function isLogoMimeType(value: string): value is BrandingLogoMimeType {
  return Object.hasOwn(LOGO_CHECKS, value)
}

function logoField(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  const invalidLogo = () => badRequest(`${field} must be a PNG, JPEG, WebP or SVG image as a base64 data URL, or null`)
  if (typeof value !== 'string') throw invalidLogo()
  const [, mimeType, base64] = LOGO_DATA_URL.exec(value) ?? []
  if (!mimeType || !base64 || !isLogoMimeType(mimeType)) throw invalidLogo()
  if (Buffer.byteLength(base64, 'base64') > BRANDING_MAX_LOGO_BYTES) throw badRequest(`${field} must be at most ${BRANDING_MAX_LOGO_BYTES / 1024} KiB`)
  if (!LOGO_CHECKS[mimeType](Buffer.from(base64, 'base64'))) throw badRequest(`${field} is not a valid ${mimeType} image`)
  return value
}

/** Replaces the branding; a field left out or null goes back to the default. */
export function setBranding(ctx: ServiceContext, actor: Actor, body: unknown): Branding {
  const input = asObject(body)
  const branding: Branding = {
    name: nameField(input['name']),
    logo: logoField(input['logo'], 'logo'),
    logoDark: logoField(input['logoDark'], 'logoDark'),
  }
  if (branding.logoDark && !branding.logo) throw badRequest('logoDark needs a logo')
  if (branding.logo && !branding.name) throw badRequest('A logo needs a name: it is the text alternative and the tab title')
  ctx.store.setSetting(BRANDING_SETTING, branding.name ? branding : null)
  // The images themselves stay out of the audit log.
  recordAudit(ctx, actor, 'settings.branding.update', { kind: 'settings', id: 'branding', label: 'Branding' }, {
    name: branding.name, logo: branding.logo !== null, logoDark: branding.logoDark !== null,
  })
  return branding
}
