import { createHash, randomBytes } from 'node:crypto'
import type { ApprovedProvider } from './approved-providers.js'
import { DSTACK_RUNTIME_EVENT_TYPE, runtimeEventDigest, type DstackEvent } from './dstack-event-log.js'
import type { ProviderCodeProof } from './provider-code.js'
import real from './provider-code.fixture.json' with { type: 'json' }

/** The gateway image that the real build record in the fixture names. */
export const ZERO_G_IMAGE = 'ghcr.io/0gfoundation/0g-pc-e2ee-gateway@sha256:a8a615ed60a0a5c89b56b313b8e9a4d1d02a72e2455280ab2cd61b605e898bcf'
export const ZERO_G_COMPOSE = `services:\n  gateway:\n    image: ${ZERO_G_IMAGE}\n`

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/** 0G's real start scripts and settings around a compose file. */
export function zeroGApp(composeFile = ZERO_G_COMPOSE): string {
  return real.zeroG.settings.replace(/("docker_compose_file": ?)""/, (_, key: string) => key + JSON.stringify(composeFile))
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
    ? { ...bootOf(real.phala.appCompose), code: { record: real.phala.record } }
    : { ...bootOf(zeroGApp()), code: { record: real.zeroG.record, release: 'release-2026.12.31.1' } }
}
