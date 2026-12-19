import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button, TextField } from '@antseed/ui'
import { BRANDING_LOGO_MIME_TYPES, BRANDING_MAX_LOGO_BYTES, BRANDING_MAX_NAME_LENGTH } from '../../../cli/src/gateway/console-api/types.ts'
import { api } from '../api'
import type { Branding } from '../api/types'
import { draftAfterSave, logoFileError } from '../lib/branding'
import { useConsoleMutation } from '../lib/mutations'
import { qk, useBranding } from '../lib/queries'
import { ErrorAlert, Panel, QueryView } from './ui'

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(new Error('Could not read the file'))
    reader.readAsDataURL(file)
  })
}

/** Rejects when the browser cannot show the image (a damaged file). */
function checkImage(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve()
    image.onerror = () => reject(new Error('This file is damaged or is not an image.'))
    image.src = url
  })
}

function LogoField({ label, hint, theme, value, onChange }: {
  label: string; hint: string; theme: 'light' | 'dark'; value: string | null; onChange: (value: string | null) => void
}) {
  const input = useRef<HTMLInputElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pick = async (file: File | undefined) => {
    if (!file) return
    const refused = logoFileError(file)
    if (refused) return setError(refused)
    try {
      const url = await readDataUrl(file)
      await checkImage(url)
      onChange(url)
      setError(null)
    } catch (cause) {
      setError((cause as Error).message)
    }
  }
  return (
    <div className="gc-stack gc-stack--tight">
      <span className="gc-logo-field__label">{label}</span>
      <div className="gc-logo-field">
        <span className={`gc-logo-field__preview gc-logo-field__preview--${theme}`}>{value ? <img src={value} alt={`${label} preview`} /> : 'None'}</span>
        <input ref={input} type="file" hidden accept={BRANDING_LOGO_MIME_TYPES.join(',')} onChange={(event) => {
          void pick(event.target.files?.[0])
          // Picking the same file again still fires a change.
          event.target.value = ''
        }} />
        <Button size="sm" variant="outline" aria-label={`${value ? 'Replace' : 'Upload'} ${label.toLowerCase()}`} onClick={() => input.current?.click()}>{value ? 'Replace' : 'Upload'}</Button>
        {value && <Button size="sm" variant="ghost" aria-label={`Remove ${label.toLowerCase()}`} onClick={() => onChange(null)}>Remove</Button>}
      </div>
      <p className="gc-fineprint" role={error ? 'alert' : undefined}>{error ?? hint}</p>
    </div>
  )
}

function BrandingForm({ current }: { current: Branding }) {
  const queryClient = useQueryClient()
  // Null until edited, so an untouched form follows branding saved elsewhere.
  const [draft, setDraft] = useState<Branding | null>(null)
  const { name, logo, logoDark } = draft ?? current
  const edit = (patch: Partial<Branding>) => setDraft((previous) => ({ ...(previous ?? current), ...patch }))
  const missingName = logo !== null && !name?.trim()
  const save = useConsoleMutation({
    mutationFn: (submitted: Branding) => api.settings.setBranding({ ...submitted, logoDark: submitted.logo ? submitted.logoDark : null }),
    onSuccess: (saved, submitted) => {
      queryClient.setQueryData(qk.branding, saved)
      setDraft((latest) => draftAfterSave(latest, submitted))
    },
    toast: 'Branding saved',
  })
  return (
    <form className="gc-stack" onSubmit={(event) => { event.preventDefault(); if (draft) save.mutate(draft) }}>
      <TextField label="Company name" maxLength={BRANDING_MAX_NAME_LENGTH} placeholder="Antseed" value={name ?? ''} onChange={(event) => edit({ name: event.target.value })}
        error={missingName ? 'A logo needs a name.' : undefined} />
      <LogoField label="Logo" theme="light" value={logo} onChange={(value) => edit({ logo: value })}
        hint={`PNG, JPEG, WebP or SVG, up to ${BRANDING_MAX_LOGO_BYTES / 1024} KiB. Also the browser tab icon. Without one, the name shows as text.`} />
      {logo && <LogoField label="Logo for dark mode" theme="dark" value={logoDark} onChange={(value) => edit({ logoDark: value })} hint="Optional. Without one, dark mode uses the logo above." />}
      {save.error ? <ErrorAlert error={save.error} title="Could not save" /> : null}
      <div className="gc-actions"><Button type="submit" disabled={!draft || save.isPending || missingName}>{save.isPending ? 'Saving…' : 'Save'}</Button></div>
    </form>
  )
}

/** Settings → General: the operator's own name and logo across the console. */
export function BrandingPanel() {
  const branding = useBranding()
  return (
    <Panel title="Branding" description="Show your company's name and logo in the console and on its sign-in page. Anyone who can open the sign-in page sees them.">
      <QueryView query={branding}>{(data) => <BrandingForm current={data} />}</QueryView>
    </Panel>
  )
}
