/**
 * The campaign code a new setup came from (`antseed.com/skill.md?ref=<code>`).
 *
 * The installers save it as `<dataDir>/campaign.json`, for new setups only,
 * and send nothing. `antseed gateway campaign --confirm` sends one claim: the
 * code, the gateway's default wallet address and the CLI version, signed by
 * that wallet. Antseed's download server checks the signature and records the
 * three values in Antseed's Google Analytics. It is sent only after the user agreed, whatever the telemetry
 * setting, and nothing else ever reads or sends the code.
 *
 * The code pattern and the signed message must match
 * apps/download-proxy/src/claim.ts, and the pattern the two installers in
 * apps/website/static/.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { signUtf8, type Identity } from '@antseed/node'

export const CAMPAIGN_FILE = 'campaign.json'
export const CAMPAIGN_CODE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
export const DEFAULT_CLAIM_URL = 'https://download.antseed.com/claim'
const CLAIM_TIMEOUT_MS = 10_000

export type CampaignStatus = 'pending' | 'claimed' | 'declined'

export interface CampaignRecord {
  code: string
  status: CampaignStatus
}

export interface CampaignClaim {
  code: string
  wallet: string
  cliVersion: string
}

/** The text the wallet signs. */
export function claimMessage(code: string, wallet: string): string {
  return `antseed-campaign-claim-v1|${code}|${wallet}`
}

/** The saved code, or null when there is none or the file is not one the installers write. */
export function readCampaign(dataDir: string): CampaignRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dataDir, CAMPAIGN_FILE), 'utf8')) as Record<string, unknown> | null
    const code = parsed?.['code']
    if (typeof code !== 'string' || !CAMPAIGN_CODE_RE.test(code)) return null
    const status = parsed?.['status']
    return { code, status: status === 'claimed' || status === 'declined' ? status : 'pending' }
  } catch {
    return null
  }
}

export function writeCampaign(dataDir: string, record: CampaignRecord): void {
  const file = join(dataDir, CAMPAIGN_FILE)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  renameSync(tmp, file)
}

/** `ANTSEED_CAMPAIGN_CLAIM_URL` points a test at its own Worker. */
export function claimUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env['ANTSEED_CAMPAIGN_CLAIM_URL']?.trim() || DEFAULT_CLAIM_URL
}

export function campaignClaim(code: string, identity: Identity, cliVersion: string): CampaignClaim {
  return { code, wallet: identity.wallet.address.toLowerCase(), cliVersion }
}

const REFUSALS: Record<string, string> = {
  bad_signature: 'the wallet signature was refused',
  invalid_claim: 'the claim was refused as malformed',
}

/** Signs and sends the claim. Resolves once the server recorded it; throws otherwise. */
export async function sendClaim(
  claim: CampaignClaim,
  identity: Identity,
  options: { url?: string; fetch?: typeof fetch } = {},
): Promise<void> {
  const signature = signUtf8(identity.wallet, claimMessage(claim.code, claim.wallet))
  let response: Response
  try {
    response = await (options.fetch ?? fetch)(options.url ?? claimUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...claim, signature }),
      signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
    })
  } catch {
    throw new Error('could not reach Antseed')
  }
  const body = await response.json().catch(() => null) as { status?: unknown; error?: unknown } | null
  if (response.ok && body?.status === 'recorded') return
  const code = typeof body?.error === 'string' ? body.error : ''
  throw new Error(Object.hasOwn(REFUSALS, code) ? REFUSALS[code]! : `the server answered ${response.status}`)
}
