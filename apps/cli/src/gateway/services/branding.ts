import { asObject, badRequest } from '../console-api/serialize.js'
import type { Branding } from '../console-api/types.js'
import type { GatewayStore } from '../store.js'
import { recordAudit, type Actor, type ServiceContext } from './context.js'

const BRANDING_SETTING = 'branding'
const MAX_NAME_LENGTH = 40
/** Every visitor to the sign-in page downloads the logos, so they stay small. */
const MAX_LOGO_BYTES = 256 * 1024
/** Uploaded images only: a remote URL would report every sign-in to another host. */
const LOGO_DATA_URL = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,([A-Za-z0-9+/]+={0,2})$/

export function readBranding(store: GatewayStore): Branding {
  return { name: null, logo: null, logoDark: null, ...(store.getSetting<Partial<Branding>>(BRANDING_SETTING) ?? {}) }
}

function nameField(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw badRequest('name must be text or null')
  const name = value.trim()
  if (name.length > MAX_NAME_LENGTH) throw badRequest(`name must be at most ${MAX_NAME_LENGTH} characters`)
  return name || null
}

function logoField(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  const base64 = typeof value === 'string' ? LOGO_DATA_URL.exec(value)?.[1] : undefined
  if (!base64) throw badRequest(`${field} must be a PNG, JPEG, WebP or SVG image as a base64 data URL, or null`)
  if (Buffer.byteLength(base64, 'base64') > MAX_LOGO_BYTES) throw badRequest(`${field} must be at most ${MAX_LOGO_BYTES / 1024} KiB`)
  return value as string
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
