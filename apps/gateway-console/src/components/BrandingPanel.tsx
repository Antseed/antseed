import { useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, TextField, useToast } from '@antseed/ui'
import { api } from '../api'
import type { Branding } from '../api/types'
import { qk, useBranding } from '../lib/queries'
import { ErrorAlert, Panel, QueryView } from './ui'

const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml']
/** Matches the gateway's limit (`services/branding.ts`). */
const MAX_LOGO_KIB = 256

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(new Error('Could not read the file'))
    reader.readAsDataURL(file)
  })
}

function LogoField({ label, hint, theme, value, onChange }: {
  label: string; hint: string; theme: 'light' | 'dark'; value: string | null; onChange: (value: string | null) => void
}) {
  const input = useRef<HTMLInputElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pick = async (file: File | undefined) => {
    if (!file) return
    if (!LOGO_TYPES.includes(file.type)) return setError('Use a PNG, JPEG, WebP or SVG image.')
    if (file.size > MAX_LOGO_KIB * 1024) return setError(`Use an image of at most ${MAX_LOGO_KIB} KiB.`)
    try {
      onChange(await readDataUrl(file))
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
        <input ref={input} type="file" hidden accept={LOGO_TYPES.join(',')} onChange={(event) => {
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
  const toast = useToast()
  const [name, setName] = useState(current.name ?? '')
  const [logo, setLogo] = useState(current.logo)
  const [logoDark, setLogoDark] = useState(current.logoDark)
  const missingName = logo !== null && !name.trim()
  const save = useMutation({
    mutationFn: () => api.settings.setBranding({ name: name.trim() || null, logo, logoDark: logo ? logoDark : null }),
    onSuccess: (saved) => {
      queryClient.setQueryData(qk.branding, saved)
      setName(saved.name ?? '')
      setLogoDark(saved.logoDark)
      toast('Branding saved')
    },
  })
  return (
    <form className="gc-stack" onSubmit={(event) => { event.preventDefault(); save.mutate() }}>
      <TextField label="Company name" maxLength={40} placeholder="Antseed" value={name} onChange={(event) => setName(event.target.value)}
        error={missingName ? 'A logo needs a name.' : undefined} />
      <LogoField label="Logo" theme="light" value={logo} onChange={setLogo}
        hint={`PNG, JPEG, WebP or SVG, up to ${MAX_LOGO_KIB} KiB. Also the browser tab icon. Without one, the name shows as text.`} />
      {logo && <LogoField label="Logo for dark mode" theme="dark" value={logoDark} onChange={setLogoDark} hint="Optional. Without one, dark mode uses the logo above." />}
      {save.error ? <ErrorAlert error={save.error} title="Could not save" /> : null}
      <div className="gc-actions"><Button type="submit" disabled={save.isPending || missingName}>{save.isPending ? 'Saving…' : 'Save'}</Button></div>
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
