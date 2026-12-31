import type { ApprovedMeasurement } from './caps/measured-image.js'

/** One approved TEE provider: its own origins and the base system it runs on. */
export interface ApprovedProvider extends ApprovedMeasurement {
  provider: string
  origins: readonly string[]
  rtmr1: string
  rtmr2: string
}

/** The firmware both providers' dstack VMs boot. */
const DSTACK_MRTD = '2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70'

/**
 * The model providers a buyer approves when it sets no measured-image policy of its own.
 *
 * This approves the provider, not the exact app it runs. A match needs a quote that is bound to the
 * round and that a verified seller node fetched from the provider's own origin, the only one the node
 * sends prompts to, plus the base system: firmware (MRTD), kernel (RTMR1), and kernel command line
 * and initrd (RTMR2). Two registers are left out on purpose:
 * - RTMR0 holds the VM's shape, which changes when the provider resizes it.
 * - RTMR3 holds the app and the instance id, so it changes with every release and every replica.
 *
 * Other apps can run on the same base system, so the origin is what names the provider. A provider
 * that moves to another base system stops matching until its new values are reviewed and listed here.
 */
export const APPROVED_PROVIDERS: readonly ApprovedProvider[] = [
  {
    provider: 'Phala',
    origins: ['https://inference.phala.com'],
    mrtd: DSTACK_MRTD,
    rtmr1: '21d36d7a206505748362d8d6621add7d1ffd286f9f0621a9186f78f4cf83d7534453349f8ba88e4855e43c083628c33a',
    rtmr2: 'd234c5ee806a40c0290470f72eba805ef56d002a03b671b663370d9567a4fde7e0e9b16860a12bf4c5bbafa75f5a85a6',
  },
  {
    provider: '0G',
    origins: ['https://router-api.0g.ai'],
    mrtd: DSTACK_MRTD,
    rtmr1: '2f72a4db2f7de90adeabe55607b0c1cf209fc243bc773f5862d1b00d3bb198e835e99d502e90a24005f0d1368dd24f29',
    rtmr2: '3d9910a33a26a769c5146dea31bea0d2924a7746ad09e121dabe709eddd5c647716f4d89279e0e24d8dbb93f9cdb605b',
  },
]
