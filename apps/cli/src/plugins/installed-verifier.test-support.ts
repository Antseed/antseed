import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { SellerReach } from './verifier.js'

/**
 * Test support: this repository's built verifier, installed the way a user has it (the published files
 * in a plugins directory of their own home) and loaded by the CLI's own loader, unlike the copies other
 * tests import by path. Everything runs as shipped but `@phala/dcap-qvl`, whose check of Intel's
 * signature only a quote from real hardware passes: a stand-in reads the measurements off the quote.
 *
 * The plugins directory follows the home directory and is read once, so a test file installs one
 * verifier, before it imports anything of the CLI.
 */

const VERIFIER = '@antseed/antseed-verifier'
const REPO = fileURLToPath(new URL('../../../../', import.meta.url))
const SOURCE = join(REPO, 'packages/antseed-verifier')

const PRIVATE_KEY = '03'.repeat(32)
const BINDING = 'c'.repeat(64)
const MRTD = '07'.repeat(48)
const IMAGE = { version: '0.0.0-test', digest: `sha256:${'ee'.repeat(32)}` }
const OS_IMAGE = { name: 'dstack test', hash: 'aa'.repeat(32) }
const PROVIDER_ORIGIN = 'https://upstream.example'
const SERVICE = 'example-model'

/** A quote here is its report data, then RTMR3. */
const DCAP_STAND_IN = `
const parse = (quote) => ({ status: 'UpToDate', report: { asTd10: () => ({
  mrTd: new Uint8Array(48).fill(7), rtMr0: new Uint8Array(48), rtMr1: new Uint8Array(48), rtMr2: new Uint8Array(48),
  rtMr3: new Uint8Array(quote.subarray(64, 112)), reportData: new Uint8Array(quote.subarray(0, 64)), tdAttributes: new Uint8Array(8),
}) } })
export const verify = parse
export const getCollateralAndVerify = async (quote) => parse(quote)
`

function installedPackage(name: string): string {
  const found = [SOURCE, REPO].map((root) => join(root, 'node_modules', name)).find((path) => existsSync(path))
  if (!found) throw new Error(`${name} is not installed`)
  return found
}

export interface InstalledVerifier {
  peerId: string
  /** The seller's service whose prompts go to the attested provider. */
  service: { provider: string; serviceId: string }
  pluginsDir: string
  /** The seller: answers an attestation request with evidence for a measured node and provider, both bound to the round. */
  seller: SellerReach
  remove: () => void
}

/**
 * `entry` replaces the package's own entry point, for a verifier that answers differently.
 * `addToConfig` changes the measured seller config, whose one provider is `inference`.
 */
export async function installVerifier({ entry, addToConfig }: { entry?: string; addToConfig?: (providers: Record<string, any>) => void } = {}): Promise<InstalledVerifier> {
  const home = mkdtempSync(join(tmpdir(), 'antseed-installed-verifier-'))
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  if (homedir() !== home) throw new Error('the home directory did not move')
  const pluginsDir = join(home, '.antseed', 'plugins')
  const modules = join(pluginsDir, 'node_modules')
  const installed = join(modules, VERIFIER)
  const manifest = JSON.parse(readFileSync(join(SOURCE, 'package.json'), 'utf8')) as { files: string[]; dependencies: Record<string, string> }
  mkdirSync(installed, { recursive: true })
  for (const file of ['package.json', ...manifest.files]) {
    if (existsSync(join(SOURCE, file))) cpSync(join(SOURCE, file), join(installed, file), { recursive: true })
  }
  if (entry !== undefined) writeFileSync(join(installed, 'dist/index.js'), entry)
  for (const name of Object.keys(manifest.dependencies)) {
    const target = join(modules, name)
    mkdirSync(dirname(target), { recursive: true })
    if (name !== '@phala/dcap-qvl') {
      symlinkSync(installedPackage(name), target, 'junction')
      continue
    }
    mkdirSync(target)
    writeFileSync(join(target, 'package.json'), JSON.stringify({ name, version: '0.0.0', type: 'module', main: 'index.js' }))
    writeFileSync(join(target, 'index.js'), DCAP_STAND_IN)
  }

  for (const name of Object.keys(process.env)) if (name.startsWith('ANTSEED_VERIFIER_')) delete process.env[name]
  const zero = '00'.repeat(48)
  process.env['ANTSEED_VERIFIER_NODE_BUILDS'] = JSON.stringify({
    os: [{ name: 'dstack test', mrtd: MRTD, rtmr0: zero, rtmr1: zero, rtmr2: zero }], osImages: [OS_IMAGE], images: [IMAGE],
  })

  const part = (file: string): Promise<any> => import(pathToFileURL(join(installed, 'dist', file)).href)
  const [shared, tdx, bound, reportData, compose, eventLog] = await Promise.all(
    ['shared.js', 'caps/tee-tdx.js', 'caps/seller-bound.js', 'report-data.js', 'dstack-app-compose.js', 'dstack-event-log.js'].map(part))
  const peerId = bound.evmAddressFromPrivateKey(PRIVATE_KEY) as string
  const sign = bound.signerFromPrivateKey(PRIVATE_KEY) as (message: Uint8Array) => Promise<Uint8Array>

  // The reference deployment with its placeholders filled in, and the boot events that measure it.
  const reference = JSON.parse(readFileSync(join(REPO, 'deploy/tee-seller/docker-compose.json'), 'utf8')
    .replace('sha256:<release digest>', IMAGE.digest)
    .replace('<seller peer id, 40 hex, no 0x>', peerId)
    .replace('https://<upstream host>', PROVIDER_ORIGIN)
    .replace('<service-id>', SERVICE)) as { services: { seller: { configs: Array<Record<string, string>> } }; configs: Record<string, { content: string }> }
  const [config] = Object.values(reference.configs)
  if (addToConfig) {
    const content = JSON.parse(config!.content)
    addToConfig(content.seller.providers)
    config!.content = JSON.stringify(content)
  }
  const configName = compose.sellerConfigName(config!.content) as string
  reference.services.seller.configs[0]!['source'] = configName
  reference.configs = { [configName]: config! }
  const appCompose = JSON.stringify({
    manifest_version: 2, name: 'antseed-seller', runner: 'docker-compose', docker_compose_file: JSON.stringify(reference),
    kms_enabled: true, gateway_enabled: true, public_logs: false, public_sysinfo: true, local_key_provider_enabled: false,
    allowed_envs: ['ANTSEED_IDENTITY_HEX', 'OPENAI_API_KEY'], no_instance_id: false, secure_time: false,
  })
  const events = ([
    ['system-preparing', ''], ['app-id', '11'.repeat(20)], ['compose-hash', createHash('sha256').update(appCompose).digest('hex')],
    ['instance-id', '22'.repeat(20)], ['boot-mr-done', ''],
  ] as const).map(([event, payload]) => ({
    imr: 3, event_type: eventLog.DSTACK_RUNTIME_EVENT_TYPE as number, event, event_payload: payload,
    digest: (eventLog.runtimeEventDigest(event, Buffer.from(payload, 'hex'), 1) as Buffer).toString('hex'),
  }))
  const rtmr3 = events.reduce((mr, event) => createHash('sha384').update(Buffer.concat([mr, Buffer.from(event.digest, 'hex')])).digest(), Buffer.alloc(48))
  process.env['ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY'] = JSON.stringify({
    approvedMeasurements: [{ mrtd: MRTD, rtmr0: zero, rtmr1: zero, rtmr2: zero, rtmr3: rtmr3.toString('hex') }],
  })

  const seller: SellerReach = async (request) => {
    const { nonce } = shared.decodeAttestRequest(request.body ?? new Uint8Array()) as { nonce: Uint8Array }
    const quote = (report: Uint8Array): Uint8Array => Buffer.concat([report, rtmr3])
    const scheme = 'nonce-pubkey-sha256-v1'
    const e2ePubkey = 'cHVia2V5'
    const bundle = {
      'seller-node-tee-genuine': tdx.encodeTeeTdxEvidence(quote(shared.computeReportData(nonce, peerId, BINDING)), undefined, undefined, { eventLog: events, appCompose }),
      'seller-provider-tee-genuine': tdx.encodeTeeTdxEvidence(quote(reportData.noncePubkeySha256V1.build(nonce, { e2ePubkey })), undefined,
        { scheme, ingredients: { e2ePubkey } }, { origin: PROVIDER_ORIGIN }),
    }
    const signature = await sign(shared.sellerBoundPreimage(nonce, shared.bundleDigest(bundle), peerId))
    return { statusCode: 200, headers: {}, channelBinding: BINDING, body: shared.encodeAttestResponse({ ...bundle, 'seller-bound': signature }) }
  }
  return {
    peerId, service: { provider: 'openai', serviceId: SERVICE }, pluginsDir, seller,
    remove: () => rmSync(home, { recursive: true, force: true }),
  }
}
