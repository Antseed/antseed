import type { ApprovedMeasurement } from './caps/measured-image.js'

/** One approved TEE provider: its own origins, the base system it runs on and its public code. */
export type ApprovedProvider = ApprovedMeasurement & Required<Pick<ApprovedMeasurement, 'provider' | 'origins' | 'rtmr1' | 'rtmr2' | 'code'>>

/** The firmware both providers' dstack VMs boot. */
const DSTACK_MRTD = '2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70'

/**
 * The model providers a buyer approves when it sets no measured-image policy of its own.
 *
 * A match needs a quote that is bound to the round and that a verified seller node fetched from the
 * provider's own origin, the only one the node sends prompts to. The quote must show:
 * - the base system listed here: firmware (MRTD), kernel (RTMR1), and kernel command line and initrd
 *   (RTMR2). RTMR0 is left out: it holds the VM's shape, which changes when the provider resizes it.
 * - the provider's public code: RTMR3 also holds the instance id, so it is not pinned. The boot log
 *   that replays to it names the deployment file, which `code` ties to a GitHub
 *   signature (provider-code.ts). New releases pass without a change here.
 *
 * Settings the provider's operator passes in at runtime are not measured, so this says nothing about
 * them, nor about the model servers behind the gateway. A provider that moves to another base system
 * stops matching until its new values are reviewed and listed here.
 */
export const APPROVED_PROVIDERS: readonly ApprovedProvider[] = [
  {
    provider: 'Phala',
    origins: ['https://inference.phala.com'],
    mrtd: DSTACK_MRTD,
    rtmr1: '21d36d7a206505748362d8d6621add7d1ffd286f9f0621a9186f78f4cf83d7534453349f8ba88e4855e43c083628c33a',
    rtmr2: 'd234c5ee806a40c0290470f72eba805ef56d002a03b671b663370d9567a4fde7e0e9b16860a12bf4c5bbafa75f5a85a6',
    // Its report holds a hex quote bound to a keyset digest. Only the `aci` adapter reads those, and it
    // passes on the boot log and deployment file from the same report. Through the evidence URL setting
    // this provider's quote is not genuine to a buyer in the first place, so there is no code to prove.
    code: {
      kind: 'signed-release',
      repository: 'Dstack-TEE/private-ai-gateway',
      signer: String.raw`https://github\.com/Dstack-TEE/private-ai-gateway/\.github/workflows/gateway-release\.yml@refs/tags/gateway-(?:stable|rapid)-[0-9-]+`,
      predicateType: 'https://github.com/Dstack-TEE/private-ai-gateway/gateway-measurements/v2',
      file: 'app_compose.json',
      builtAfter: '2026-12-15T00:00:00Z',
    },
  },
  {
    provider: '0G',
    origins: ['https://router-api.0g.ai'],
    mrtd: DSTACK_MRTD,
    rtmr1: '2f72a4db2f7de90adeabe55607b0c1cf209fc243bc773f5862d1b00d3bb198e835e99d502e90a24005f0d1368dd24f29',
    rtmr2: '3d9910a33a26a769c5146dea31bea0d2924a7746ad09e121dabe709eddd5c647716f4d89279e0e24d8dbb93f9cdb605b',
    code: {
      kind: 'signed-image',
      repository: '0gfoundation/0g-pc-e2ee',
      composePath: 'deploy/phala/docker-compose.yml',
      service: 'gateway',
      image: 'ghcr.io/0gfoundation/0g-pc-e2ee-gateway',
      workflow: 'https://github.com/0gfoundation/0g-pc-e2ee/.github/workflows/docker.yml@refs/heads/main',
      builtAfter: '2026-12-15T00:00:00Z',
      settings: ['0ab8503887be609089a9abfacbfabb262abe4a530192f37fe4d00c1c518b5fa4'],
      eventLogUrl: 'https://router-api.0g.ai/evidences/quote.json',
      appComposeUrl: 'https://router-api.0g.ai/v1/gateway/app-compose',
      instanceHeader: 'x-0g-gateway-instance',
    },
  },
]

export function approvedProviderAt(origin: string | undefined): ApprovedProvider | undefined {
  return origin === undefined ? undefined : APPROVED_PROVIDERS.find((p) => p.origins.includes(origin))
}

/** The response header in which the approved provider behind `url` names the instance that answered, if it has one. */
export function instanceHeader(url: string): string | undefined {
  const rule = approvedProviderAt(URL.canParse(url) ? new URL(url).origin : undefined)?.code
  return rule?.kind === 'signed-image' ? rule.instanceHeader : undefined
}
