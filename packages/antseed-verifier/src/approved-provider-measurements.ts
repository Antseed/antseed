import type { ApprovedMeasurement } from './caps/measured-image.js'

/** One audited provider gateway image: every register, and the only origins its quote counts for. */
export interface ApprovedProviderMeasurement extends Required<ApprovedMeasurement> {
  provider: string
  /** The public source the image is built from. */
  source: string
}

/** The dstack CVM both gateways run in. */
const DSTACK_BASE = {
  mrtd: '2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70',
  rtmr0: 'd6118f0eeb30e9d9178d2b9106dddd002d979b6fa79bdec415051afae2021384c29a32d2f6454fa369617598378ffb5e',
}

/**
 * The provider images a buyer approves when it sets no measured-image policy of its own. A provider
 * that ships a new image stops matching until its measurements are reviewed and listed here.
 */
export const APPROVED_PROVIDER_MEASUREMENTS: readonly ApprovedProviderMeasurement[] = [
  {
    provider: 'Phala',
    source: 'https://github.com/Dstack-TEE/private-ai-gateway/tree/6f5a0d9360b605ad134c4a002e575f80e4d23a67',
    origins: ['https://inference.phala.com'],
    ...DSTACK_BASE,
    rtmr1: '21d36d7a206505748362d8d6621add7d1ffd286f9f0621a9186f78f4cf83d7534453349f8ba88e4855e43c083628c33a',
    rtmr2: 'd234c5ee806a40c0290470f72eba805ef56d002a03b671b663370d9567a4fde7e0e9b16860a12bf4c5bbafa75f5a85a6',
    rtmr3: '36c918114050aec9747e403e489cb1e87a44391ef02a63d0e2b386b1668031f36abc443782ef30e6c450fcd7d0328591',
  },
  {
    provider: '0G',
    source: 'https://github.com/0gfoundation/0g-pc-e2ee/releases/tag/release-2026.12.18.1',
    origins: ['https://router-api.0g.ai'],
    ...DSTACK_BASE,
    rtmr1: '2f72a4db2f7de90adeabe55607b0c1cf209fc243bc773f5862d1b00d3bb198e835e99d502e90a24005f0d1368dd24f29',
    rtmr2: '3d9910a33a26a769c5146dea31bea0d2924a7746ad09e121dabe709eddd5c647716f4d89279e0e24d8dbb93f9cdb605b',
    rtmr3: 'bbbe52ff8c8d6175807f3dd8615f75e8a74d0ca86511c7458518770e2fca526bf6a35c149e2c40de39020945eee179a5',
  },
]
