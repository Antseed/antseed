import type { ApprovedMeasurement } from './caps/measured-image.js'

/**
 * Provider software a buyer accepts without its own ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY: what a
 * provider's TDX quote must match for the seller-provider-measured-image claim. Each entry is one
 * exact build whose public source was read, not a provider as such: a new release of the same
 * provider fails until its measurements are added here.
 *
 * On dstack the MRTD and RTMR0-2 are only the OS and VM shape, which anyone can boot. The app is in
 * RTMR3, so a dstack entry without it would approve every dstack app.
 */
export interface ApprovedProviderMeasurement extends ApprovedMeasurement {
  /** Build and release; shown in claim details. */
  name: string
  provider: string
  /** The public source or reference values the entry was checked against. */
  source: string
  /**
   * The provider's own https origins. A quote proves which software made it, not who answered: any
   * relay can pass the round's nonce on to the provider and return the genuine quote as its own.
   */
  origins: readonly string[]
}

/** dstack firmware on Phala Cloud's tdx.2xlarge VM (16 vCPU, 32 GiB), which both gateways below run on. */
const DSTACK_2XLARGE = {
  mrtd: '2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70',
  rtmr0: 'd6118f0eeb30e9d9178d2b9106dddd002d979b6fa79bdec415051afae2021384c29a32d2f6454fa369617598378ffb5e',
}

/**
 * Chutes' confidential GPU VM images, from https://api.chutes.ai/servers/tdx/measurements. RTMR0 is
 * left out because it differs for every VM shape (vCPUs, memory, NUMA layout) of a release.
 *
 * Chutes' own API sits in front of these VMs and reads any prompt sent to it in plain text, so an entry
 * counts only when the seller encrypts prompts to the attested instance (the chutes-e2ee plugin) and the
 * instance's GPUs are attested too.
 *
 * Images before 1.6.0 are left out on purpose: their quotes commit to neither the workload nor the GPU
 * evidence, so nothing shows which chute runs in the VM.
 */
const CHUTES_MRTD = '261ce538b435e2d0e85fc97e254bc99154c507b7a8e13d59b69f8532384f1d0bfaadfddf3fccc6e0a411203840bbee8d'
const CHUTES_RTMR1_1_6 = 'd715721abacf639b21cdbebc48eec7872b0969938c40d542c005a964aa8ed4a1efa7ed88326413c2158a45758ec30c54'
const CHUTES_RELEASES: readonly [version: string, rtmr1: string, rtmr2: string, rtmr3: string][] = [
  ['1.6.0', CHUTES_RTMR1_1_6, 'bf258939c66258bd1f3174da42ca6fe306fa392864da1f95ab3f0efa444b2f3e28b253e5f5edcce3026104e458929431', '6656c2baad6ae4191f0cd49449da57c9eb1dd1247a7b2c405b6a749cd05bc90fd8ed2fd64e6d7c591cc8011582101431'],
  ['1.6.1', CHUTES_RTMR1_1_6, '2ffd2cb173ce25b71f940eafc0eff4bfd7dbc9ec9a97b4e5bfa804b2261977afad8857d94eecf7f2d6589d6d7349b8e9', '5d0daee83876c6e9028ae83e47c2941d23591c6f9d8c2ea7a4f5fe2b47e76cfd7275edce9b7de53cb3c21bef0913b7d7'],
  ['1.6.2', CHUTES_RTMR1_1_6, '118969d210afebb40eb2cc46147e204a3f6dd441abc95a22225bf57c06807b84aa5ab95f3afafc7ebc982a4e7d33b0b7', 'b4882bb2531ff7f6a7834b7b8b2868c6d6871e638bb7be0564f7cd3b52b6ed3feb6e5dc0c62f36d10739879d98ba0e9f'],
]

export const APPROVED_PROVIDER_MEASUREMENTS: readonly ApprovedProviderMeasurement[] = [
  {
    // app_compose sha256 9eb88e1681f6e177beb1fb61835f5d1bc4511970f5450798902df42082e057c6 replays into
    // RTMR3: private-ai-launcher@sha256:f1036f4008ade50ce894e1daa43c0cf997b534a004d014798c2cb9b782d1b236,
    // dstack-ingress 2.8, privatemode-proxy and dstack-verifier 0.6.5, without allow_non_tee_domains.
    name: 'Phala Private AI Gateway (private-ai-gateway@6f5a0d9)',
    provider: 'Phala',
    source: 'https://github.com/Dstack-TEE/private-ai-gateway/tree/6f5a0d9360b605ad134c4a002e575f80e4d23a67',
    origins: ['https://inference.phala.com'],
    ...DSTACK_2XLARGE,
    rtmr1: '21d36d7a206505748362d8d6621add7d1ffd286f9f0621a9186f78f4cf83d7534453349f8ba88e4855e43c083628c33a',
    rtmr2: 'd234c5ee806a40c0290470f72eba805ef56d002a03b671b663370d9567a4fde7e0e9b16860a12bf4c5bbafa75f5a85a6',
    rtmr3: '36c918114050aec9747e403e489cb1e87a44391ef02a63d0e2b386b1668031f36abc443782ef30e6c450fcd7d0328591',
  },
  {
    // 0g-pc-e2ee-gateway@sha256:dade407e858dab6d43a3760ecbdc80391ef3921f45328790596bc50ba2d60a3a, build
    // provenance in 0gfoundation/0g-pc-trust (registry/provenance.json). It attests the GPU providers
    // behind it (DCAP, OS allow-list, on-chain TEE signer) on each request.
    name: '0G Private Computer Gateway (release-2026.12.18.1)',
    provider: '0G',
    source: 'https://github.com/0gfoundation/0g-pc-e2ee/releases/tag/release-2026.12.18.1',
    origins: ['https://router-api.0g.ai'],
    ...DSTACK_2XLARGE,
    rtmr1: '2f72a4db2f7de90adeabe55607b0c1cf209fc243bc773f5862d1b00d3bb198e835e99d502e90a24005f0d1368dd24f29',
    rtmr2: '3d9910a33a26a769c5146dea31bea0d2924a7746ad09e121dabe709eddd5c647716f4d89279e0e24d8dbb93f9cdb605b',
    rtmr3: 'bbbe52ff8c8d6175807f3dd8615f75e8a74d0ca86511c7458518770e2fca526bf6a35c149e2c40de39020945eee179a5',
  },
  ...CHUTES_RELEASES.map(([version, rtmr1, rtmr2, rtmr3]) => ({
    name: `Chutes TDX VM ${version}`,
    provider: 'Chutes',
    source: 'https://github.com/chutesai/chutes-vm-images',
    vmVersion: version,
    origins: ['https://api.chutes.ai'],
    requiredPlugins: ['chutes-e2ee'],
    requireGpuCc: true,
    requiredBindingSchemes: ['chutes-workload-v1'],
    mrtd: CHUTES_MRTD,
    rtmr1,
    rtmr2,
    rtmr3,
  })),
]
