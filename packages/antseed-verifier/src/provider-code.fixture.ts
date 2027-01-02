import { createHash, randomBytes } from 'node:crypto'
import { DSTACK_RUNTIME_EVENT_TYPE, runtimeEventDigest, type DstackEvent } from './dstack-event-log.js'
import type * as provenance from './image-provenance.js'
import type { ProviderCodeProof } from './provider-code.js'
import records from './provider-code.fixture.json' with { type: 'json' }

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/** A made-up deployment file. Only the signed record in the fixture is real. */
export const PHALA_APP = JSON.stringify({
  manifest_version: '3', runner: 'docker-compose', docker_compose_file: `services:\n  gateway:\n    image: ghcr.io/example/launcher@sha256:${'ab'.repeat(32)}\n`, allowed_envs: ['TEST_TOKEN'], init_script: ['echo init'],
})
/** The same file with its slashes escaped, which is valid JSON that JSON.stringify never writes. */
export const PHALA_APP_ESCAPED = PHALA_APP.replaceAll('/', '\\/')

/** The same app without init scripts, which Phala Cloud's CLI writes as an empty string. */
export const PHALA_APP_NO_INIT = PHALA_APP.replace('["echo init"]', '""')

/** The deployment file that Phala's real signed release names. */
export const PHALA_SIGNED = '9eb88e1681f6e177beb1fb61835f5d1bc4511970f5450798902df42082e057c6'

/** The deployment file that the real signed record of Phala's gateway-rapid-2026-12-24 names. */
export const PHALA_RAPID_SIGNED = 'e9385c9f691aa4150aa8a2fc96ba59d277d4a82f7eaf0cbe519c5555f3d2f8bd'

const PIN = `@sha256:${'ab'.repeat(32)}`
/** The same app with another compose file. */
const phalaAppWith = (compose: string) => JSON.stringify({ ...JSON.parse(PHALA_APP) as object, docker_compose_file: compose })
const pinned = `services:\n  gateway:\n    image: ghcr.io/example/launcher${PIN}\n`
/** Deployment files that count as signed although they do not fix every image. */
export const PHALA_APPS_UNPINNED = [
  'services:\n  gateway:\n    image: ghcr.io/example/launcher\n',
  'services:\n  gateway:\n    image: ghcr.io/example/launcher:1.2\n',
  `services:\n  gateway:\n    image: \${REGISTRY}/launcher${PIN}\n`,
  `${pinned}  other:\n    "im\\u0061ge": ghcr.io/example/other:2\n`,
  `${pinned}  other: {image: ghcr.io/example/other}\n`,
  `${pinned}  other:\n    restart: always\n`,
  `${pinned}    build: .\n`,
  `${pinned}  other:\n    image: ghcr.io/example/other${PIN}\n    extends: {file: other.yml, service: other}\n`,
  `${pinned}include: [oci://ghcr.io/example/more:latest]\n`,
  `x-base: &base\n  build: .\n${pinned}    <<: *base\n`,
  `${pinned}    volumes: [./start.sh:/start.sh]\n`,
  `${pinned}    volumes: [{type: bind, source: ./start.sh, target: /start.sh}]\n`,
  `${pinned}    volumes: [{type: bind, source: start.sh, target: /start.sh}]\n`,
  `${pinned}    volumes: [{type: image, source: 'ghcr.io/example/tools:latest', target: /tools}]\n`,
  `${pinned}    volumes: ['/run/../dstack/.host-shared/.user-config:/start.sh:ro']\n`,
  `${pinned}    pre_start: [{image: 'ghcr.io/example/other:latest'}]\n`,
  `${pinned}    env_file: .env\n`,
  `${pinned}configs: {start: {file: ./start.sh, content: !reset x}}\n`,
  `${pinned}secrets: {start: {file: ./start.sh}}\n`,
  `${pinned}volumes: {code: {driver_opts: {type: none, o: bind, device: ./code}}}\n`,
  `${pinned}configs:\n  start:\n    file: ./start.sh\n`,
  'services: {}\n', '', 'services: [', `${pinned}---\n${pinned}`,
].map(phalaAppWith)
/** And ones that do, however they write it. */
export const PHALA_APPS_PINNED = [
  `# image: ghcr.io/example/old\n${pinned}`,
  `services: {gateway: {"image": 'ghcr.io/example/launcher:1.2${PIN}'}}\n`,
  `x-base: &base\n  image: ghcr.io/example/launcher${PIN}\nservices:\n  a:\n    <<: *base\n  b: *base\n`,
  `${pinned}    labels: {build: '12', image: mine}\nconfigs:\n  app:\n    content: |\n      image: not-a-service\n`,
  `${pinned}    volumes: [data:/data, '/run/app.sock:/run/app.sock', {type: volume, target: /tmp}, {type: bind, source: /etc/machine-id, target: /id}]\nvolumes: {data: }\nsecrets: {key: {environment: KEY}}\n`,
].map(phalaAppWith)

/**
 * For `vi.mock('./image-provenance.js')`: the real signature checks, but a verified record that names
 * Phala's real deployment file counts for the made-up ones.
 */
export function forTestDeployments(real: typeof provenance): typeof provenance {
  return {
    ...real,
    subjectDigests: (statement, name) => real.subjectDigests(statement, name).flatMap((digest) => (digest === PHALA_SIGNED ? [PHALA_APP, PHALA_APP_ESCAPED, PHALA_APP_NO_INIT, ...PHALA_APPS_UNPINNED, ...PHALA_APPS_PINNED].map(sha256) : [digest])),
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

/** Phala running a real release, with the real record GitHub signed for it. */
export function publicBoot(): ProviderBoot {
  return { ...bootOf(PHALA_APP), code: { record: records.phala } }
}
