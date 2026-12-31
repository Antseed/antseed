import { createHash, randomBytes } from 'node:crypto'
import { APPROVED_PROVIDERS, type ApprovedProvider } from './approved-providers.js'
import { DSTACK_RUNTIME_EVENT_TYPE, runtimeEventDigest, type DstackEvent } from './dstack-event-log.js'
import type * as provenance from './image-provenance.js'
import type { ProviderCodeProof } from './provider-code.js'
import records from './provider-code.fixture.json' with { type: 'json' }

/** The gateway image that the real build record in the fixture names. */
export const ZERO_G_IMAGE = 'ghcr.io/0gfoundation/0g-pc-e2ee-gateway@sha256:a8a615ed60a0a5c89b56b313b8e9a4d1d02a72e2455280ab2cd61b605e898bcf'
/** The commit that record names. */
export const ZERO_G_COMMIT = '161c9cda7bce2b72aa59006006942280282695c9'
export const ZERO_G_COMPOSE = `services:\n  gateway:\n    image: ${ZERO_G_IMAGE}\n`

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const digestOf = (image: string) => image.split('@sha256:')[1]!

/** Made-up deployment files. Only the signed records in the fixture are real. */
const deployment = (composeFile: string, over: Record<string, unknown> = {}) => JSON.stringify({
  manifest_version: '3', runner: 'docker-compose', docker_compose_file: composeFile, allowed_envs: ['TEST_TOKEN'], init_script: [], ...over,
})
export const PHALA_APP = deployment('services:\n  gateway:\n    image: ghcr.io/example/launcher\n')
/** The same file with its slashes escaped, which is valid JSON that JSON.stringify never writes. */
export const PHALA_APP_ESCAPED = PHALA_APP.replaceAll('/', '\\/')
/** The compose file as 0G commits it: its release only fills in the image's digest. */
export const committed = (composeFile: string) => composeFile.replaceAll(/@sha256:[0-9a-f]{64}/g, ':latest')
export function zeroGApp(composeFile = ZERO_G_COMPOSE): string {
  return deployment(composeFile, { init_script: ['echo init'], pre_launch_script: 'echo pre-launch' })
}

/** The deployment file that Phala's real signed release names. */
export const PHALA_SIGNED = '9eb88e1681f6e177beb1fb61835f5d1bc4511970f5450798902df42082e057c6'

/** The real 0G record, but once verified it counts for another image and commit: see forTestDeployments. */
export const zeroGRecordFor = (image: string, commit: string) => ({ ...records.zeroG, countsFor: { image, commit } })

/**
 * For `vi.mock('./image-provenance.js')`: the real signature checks, but a verified record that names
 * Phala's real deployment file counts for PHALA_APP, and one from zeroGRecordFor() for its image and
 * commit. Also approves the settings around zeroGApp().
 */
export function forTestDeployments(real: typeof provenance): typeof provenance {
  for (const { code } of APPROVED_PROVIDERS) {
    if (code.kind === 'signed-image') (code.settings as string[]).push(sha256(zeroGApp('')))
  }
  return {
    ...real,
    verifySignedRecord: async (bundle, policy) => {
      const signed = await real.verifySignedRecord(bundle, policy)
      const { countsFor } = bundle as Partial<ReturnType<typeof zeroGRecordFor>>
      if (!countsFor) return signed
      const statement = JSON.stringify(signed.statement).replaceAll(ZERO_G_COMMIT, countsFor.commit).replaceAll(digestOf(ZERO_G_IMAGE), digestOf(countsFor.image))
      return { ...signed, statement: JSON.parse(statement) as Record<string, unknown> }
    },
    subjectDigests: (statement, name) => real.subjectDigests(statement, name).flatMap((digest) => (digest === PHALA_SIGNED ? [sha256(PHALA_APP), sha256(PHALA_APP_ESCAPED)] : [digest])),
  }
}

export interface ProviderBoot {
  eventLog: DstackEvent[]
  appCompose: string
  rtmr3: Uint8Array
  code: ProviderCodeProof
}

/** One boot of a deployment file, on a new replica each time. */
export function bootOf(appCompose: string, initScripts?: string[]): Pick<ProviderBoot, 'eventLog' | 'appCompose' | 'rtmr3'> {
  const scripts = initScripts ?? (JSON.parse(appCompose) as { init_script?: string[] }).init_script ?? []
  const event = (name: string, payload: string): DstackEvent => ({
    imr: 3, event_type: DSTACK_RUNTIME_EVENT_TYPE, event: name, event_payload: payload,
    digest: runtimeEventDigest(name, Buffer.from(payload, 'hex'), 1).toString('hex'),
  })
  const eventLog = [
    event('system-preparing', ''),
    event('compose-hash', sha256(appCompose)),
    ...scripts.map((script) => event('init-script-hash', sha256(script))),
    event('instance-id', randomBytes(20).toString('hex')),
    event('boot-mr-done', ''),
    event('system-ready', ''),
  ]
  const rtmr3 = eventLog.reduce((mr, e) => createHash('sha384').update(Buffer.concat([mr, Buffer.from(e.digest, 'hex')])).digest(), Buffer.alloc(48))
  return { eventLog, appCompose, rtmr3: new Uint8Array(rtmr3) }
}

/** An approved provider running a real release, with the real record GitHub signed for it. */
export function publicBoot(entry: ApprovedProvider): ProviderBoot {
  return entry.code.kind === 'signed-release'
    ? { ...bootOf(PHALA_APP), code: { record: records.phala } }
    : { ...bootOf(zeroGApp()), code: { record: records.zeroG, source: ZERO_G_COMMIT } }
}
