import type { ApprovedMeasurement } from './caps/measured-image.js'

/** One approved TEE provider: its own origins, the base system it runs on and its public code. */
export type ApprovedProvider = ApprovedMeasurement & Required<Pick<ApprovedMeasurement, 'provider' | 'origins' | 'rtmr1' | 'rtmr2' | 'code'>>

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
 * What a match does not prove:
 * - It covers the copy (replica) of the provider that answered the attestation check. Prompts are tied
 *   to the provider's address (origin), not to that copy.
 * - The match with the public GitHub code covers Phala's gateway, not the software on the model servers
 *   behind it.
 * - Settings the provider's operator passes in at runtime are not measured.
 *
 * A provider that moves to another base system stops matching until its new values are reviewed and
 * listed here.
 */
export const APPROVED_PROVIDERS: readonly ApprovedProvider[] = [
  {
    provider: 'Phala',
    origins: ['https://inference.phala.com'],
    mrtd: '2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70',
    rtmr1: '21d36d7a206505748362d8d6621add7d1ffd286f9f0621a9186f78f4cf83d7534453349f8ba88e4855e43c083628c33a',
    rtmr2: 'd234c5ee806a40c0290470f72eba805ef56d002a03b671b663370d9567a4fde7e0e9b16860a12bf4c5bbafa75f5a85a6',
    // Its report holds a hex quote bound to a keyset digest. Only the `aci` adapter reads those, and it
    // passes on the boot log and deployment file from the same report. Through the evidence URL setting
    // this provider's quote is not genuine to a buyer in the first place, so there is no code to prove.
    // Only `gateway-stable` releases: `gateway-rapid` ones are for other addresses.
    code: {
      kind: 'signed-release',
      repository: 'Dstack-TEE/private-ai-gateway',
      signer: String.raw`https://github\.com/Dstack-TEE/private-ai-gateway/\.github/workflows/gateway-release\.yml@refs/tags/gateway-stable-[0-9-]+`,
      predicateType: 'https://github.com/Dstack-TEE/private-ai-gateway/gateway-measurements/v2',
      file: 'app_compose.json',
      builtAfter: '2026-12-15T00:00:00Z',
    },
  },
]

export function approvedProviderAt(origin: string | undefined): ApprovedProvider | undefined {
  return origin === undefined ? undefined : APPROVED_PROVIDERS.find((p) => p.origins.includes(origin))
}
