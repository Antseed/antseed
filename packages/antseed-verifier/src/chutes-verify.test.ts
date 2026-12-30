import { describe, expect, it, vi } from 'vitest'
import { createHash, generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto'
import type { GpuVerifyFn } from './caps/gpu-nvidia.js'
import type { TdMeasurements, VerifyQuoteFn } from './caps/tee-tdx.js'
import {
  CHUTES_MAX_ATTESTED_BODY_BYTES,
  chutesBoundReportData,
  chutesKeyBinding,
  isChutesWorkloadBoundVersion,
  parseChutesVersion,
  parseChutesWorkload,
  reshapeChutesGpuEvidence,
  spkiSha256FromCertDerB64,
  validateChutesE2ePubkey,
  verifyChutesInstanceEvidence,
  verifyChutesResponderProof,
  type ChutesInstanceParams,
  type ChutesResponderParams,
} from './chutes-verify.js'
import {
  CHUTE_ID, CHUTES_1_5_0, CONFIG_ID, GPUS, GPU_EVIDENCE, INSTANCE_ID, OTHER_RESPONDER_CERT, RESPONDER_CERT, RESPONDER_KEY,
  certificateFor, chutesInstance, signBody, verifyChutesQuote, type ChutesInstance,
} from './chutes-evidence.fixture.js'

const NONCE = new Uint8Array(randomBytes(32))
const KEY = randomBytes(1184).toString('base64')
const WORKLOAD = { image_digest: `sha256:${'ab'.repeat(32)}`, chute_id: CHUTE_ID, config_id: CONFIG_ID }

describe('Chutes versions', () => {
  it('compares major.minor.patch as numbers', () => {
    for (const version of ['1.6.0', '1.6.2', '1.10.0', '2.0.0', '1.6.0-rc1']) expect(isChutesWorkloadBoundVersion(version), version).toBe(true)
    for (const version of ['1.5.9', '1.4.0', '0.9.9', '1.5.10', '', 'v1.6.0', '1.6']) expect(isChutesWorkloadBoundVersion(version), version).toBe(false)
    expect(parseChutesVersion('1.10.3')).toEqual([1, 10, 3])
    expect(parseChutesVersion('latest')).toBeUndefined()
  })
})

describe('Chutes key binding', () => {
  it('accepts exactly one ML-KEM-768 key in standard base64', () => {
    expect(validateChutesE2ePubkey(KEY)).toHaveLength(1184)
    for (const bad of [
      '', 'AAAA', randomBytes(1183).toString('base64'), randomBytes(1185).toString('base64'), `${KEY}\n`, KEY.slice(0, -1), ` ${KEY}`,
      Buffer.alloc(1184, 0xff).toString('base64url'), undefined as unknown as string,
    ]) expect(() => validateChutesE2ePubkey(bad)).toThrow(/e2e_pubkey/)
  })

  it('is SHA-256(nonce_hex ‖ pubkey_b64), over 32 nonce bytes and a real key', () => {
    const want = createHash('sha256').update(Buffer.from(NONCE).toString('hex') + KEY).digest()
    expect(Buffer.from(chutesKeyBinding(NONCE, KEY)).equals(want)).toBe(true)
    expect(() => chutesKeyBinding(NONCE.subarray(1), KEY)).toThrow(/32-byte nonce/)
    expect(() => chutesKeyBinding(NONCE, 'cHVia2V5')).toThrow(/not an ML-KEM-768 public key/)
    expect(chutesKeyBinding(NONCE, 'cHVia2V5', { allowArbitraryKeyLen: true })).toHaveLength(32)
  })
})

describe('Chutes workload', () => {
  it('returns the three bound fields and refuses anything malformed', () => {
    expect(parseChutesWorkload({ ...WORKLOAD, other: 1 })).toEqual(WORKLOAD)
    for (const bad of [
      null, undefined, 'x', [], {},
      { ...WORKLOAD, image_digest: 'ab'.repeat(32) }, { ...WORKLOAD, image_digest: `sha256:${'AB'.repeat(32)}` }, { ...WORKLOAD, image_digest: `sha256:${'ab'.repeat(32)}\n` },
      { ...WORKLOAD, chute_id: '' }, { ...WORKLOAD, chute_id: 7 }, { ...WORKLOAD, chute_id: 'x'.repeat(129) }, { ...WORKLOAD, chute_id: '\ud800' },
      { ...WORKLOAD, config_id: undefined }, { ...WORKLOAD, config_id: 'x'.repeat(129) },
    ]) expect(() => parseChutesWorkload(bad)).toThrow(/chutes workload/)
    expect(parseChutesWorkload({ ...WORKLOAD, config_id: 'x'.repeat(128) }).config_id).toHaveLength(128)
  })
})

describe('bound report_data', () => {
  const n = new Uint8Array(randomBytes(32))
  const build = (over: { n?: Uint8Array; workload?: object; gpu?: string; nvswitch?: string } = {}) =>
    Buffer.from(chutesBoundReportData(over.n ?? n, { ...WORKLOAD, ...over.workload }, over.gpu ?? '[1]', over.nvswitch ?? '[]')).toString('hex')

  it('matches a value computed apart from this code', () => {
    // Python: sha256(n + digest + sha256(chute) + sha256(config) + sha256(gpu) + sha256(nvswitch)) with these inputs.
    const got = chutesBoundReportData(new Uint8Array(32).fill(1), { image_digest: `sha256:${'02'.repeat(32)}`, chute_id: 'chute', config_id: 'config' }, '[{"arch":"HOPPER"}]', '[]')
    expect(Buffer.from(got).toString('hex')).toBe('cfeae0f0e765c80ac132f40c4d7e23a05d5d249e3e219ddac112dc03d6691415')
  })

  it('changes with every input', () => {
    const values = [
      build(), build({ n: new Uint8Array(32) }), build({ gpu: '[1] ' }), build({ nvswitch: '[ ]' }),
      build({ workload: { image_digest: `sha256:${'cd'.repeat(32)}` } }), build({ workload: { chute_id: 'x' } }), build({ workload: { config_id: 'x' } }),
      build({ workload: { chute_id: CONFIG_ID, config_id: CHUTE_ID } }),
    ]
    expect(new Set(values).size).toBe(values.length)
  })

  it('refuses a short key binding, a malformed workload and NVSwitch evidence that is not a strict JSON list', () => {
    expect(() => build({ n: new Uint8Array(31) })).toThrow(/32 bytes/)
    expect(() => build({ workload: { chute_id: '' } })).toThrow(/chute_id/)
    expect(() => build({ gpu: '\ud800' })).toThrow(/not UTF-8/)
    for (const nvswitch of ['{}', 'null', '"[]"']) expect(() => build({ nvswitch })).toThrow(/not a JSON list/)
    for (const nvswitch of ['[null]', '[1]', '["x"]', '[[]]', '[{}, 1]']) expect(() => build({ nvswitch }), nvswitch).toThrow(/entry that is not an object/)
    expect(() => build({ nvswitch: JSON.stringify(Array(65).fill({})) })).toThrow(/more than 64 switches/)
    for (const nvswitch of ['', '[', '[] []', '[{"a":1,"a":2}]']) expect(() => build({ nvswitch })).toThrow()
  })
})

describe('NVSwitch evidence in the bound report_data', () => {
  it.each([['none', 0], ['the four of an HGX board', 4], ['the most a machine can have', 64]])('takes %s', (_name, count) => {
    const nvswitch = JSON.stringify(Array(count).fill({ evidence: 'c3c=', certificate: 'c3dj' }))
    expect(chutesBoundReportData(new Uint8Array(32), WORKLOAD, '[]', nvswitch)).toHaveLength(32)
  })
})

describe('responder certificate', () => {
  it('returns the RSA key and the SHA-256 of its SPKI', () => {
    const { spkiSha256, publicKey } = spkiSha256FromCertDerB64(RESPONDER_CERT)
    expect(publicKey.asymmetricKeyType).toBe('rsa')
    expect(Buffer.from(spkiSha256).equals(createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest())).toBe(true)
  })

  it('refuses another key type, PEM, trailing bytes and anything that is no certificate', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    expect(() => spkiSha256FromCertDerB64(certificateFor(ec.publicKey, RESPONDER_KEY))).toThrow(/is ec, not RSA/)
    const der = Buffer.from(RESPONDER_CERT, 'base64')
    expect(() => spkiSha256FromCertDerB64(Buffer.from(new X509Certificate(der).toString()).toString('base64'))).toThrow(/not one DER certificate/)
    expect(() => spkiSha256FromCertDerB64(Buffer.concat([der, Buffer.from('extra')]).toString('base64'))).toThrow()
    for (const bad of ['', 'AAAA', '%%%', `${RESPONDER_CERT} `]) expect(() => spkiSha256FromCertDerB64(bad)).toThrow()
  })
})

describe('GPU evidence shape', () => {
  it('turns Chutes\' list into NVIDIA\'s form, and accepts that form', () => {
    expect(reshapeChutesGpuEvidence(GPUS)).toEqual(GPU_EVIDENCE)
    expect(reshapeChutesGpuEvidence(GPU_EVIDENCE)).toEqual(GPU_EVIDENCE)
    expect(reshapeChutesGpuEvidence(undefined)).toBeUndefined()
    expect(reshapeChutesGpuEvidence(null)).toBeUndefined()
    expect(reshapeChutesGpuEvidence(Array(64).fill(GPUS[0]))?.evidence_list).toHaveLength(64)
  })

  it.each([
    ['an empty list', []], ['text', '[]'], ['an empty object', {}], ['over 64 GPUs', Array(65).fill(GPUS[0])], ['a null entry', [null]],
    ['mixed architectures', [GPUS[0], { ...GPUS[1], arch: 'BLACKWELL' }]], ['no architecture', [{ ...GPUS[0], arch: undefined }]], ['a second entry without one', [GPUS[0], { ...GPUS[1], arch: '' }]],
    ['no evidence', [{ ...GPUS[0], evidence: '' }]], ['a certificate that is not text', [{ ...GPUS[0], certificate: 1 }]],
    ['a reshaped form without entries', { arch: 'HOPPER', evidence_list: [] }], ['a reshaped form without an architecture', { evidence_list: GPU_EVIDENCE.evidence_list }],
    ['a reshaped form with a broken entry', { arch: 'HOPPER', evidence_list: [{ evidence: 'x' }] }], ['a reshaped form of mixed architectures', { arch: 'BLACKWELL', evidence_list: GPUS }],
  ])('refuses %s', (_name, raw) => {
    expect(() => reshapeChutesGpuEvidence(raw)).toThrow(/chutes GPU evidence/)
  })
})

describe('responder proof (I5)', () => {
  const instance = chutesInstance('1.6.2', NONCE)
  const legacy = chutesInstance('1.5.0', NONCE)
  const params = ({ raw, reportData, quote, version, workload }: ChutesInstance, over: Partial<ChutesResponderParams> = {}): ChutesResponderParams => ({
    reportData, quoteBytes: quote, nonce: NONCE,
    certificateB64: raw.certificate as string, signatureB64: raw.signature as string, attestedBodyB64: raw.attested_body as string,
    ...(version >= '1.6.0' ? {
      expectedGpuEvidenceRaw: raw.gpu_evidence_raw as string, expectedNvswitchEvidenceRaw: raw.nvswitch_evidence_raw as string, expectedWorkload: workload,
    } : {}),
    ...over,
  })
  const error = (over: Partial<ChutesResponderParams>, of = instance) => {
    const result = verifyChutesResponderProof(params(of, over))
    return result.ok ? 'passed' : result.error
  }
  /** The proof with a changed body, signed by the right key. */
  const signed = (change: (body: ChutesInstance['body']) => unknown, of = instance, over: Partial<ChutesResponderParams> = {}) => {
    const body = structuredClone(of.body)
    const { attested_body, signature } = signBody(change(body) ?? body)
    return error({ attestedBodyB64: attested_body, signatureB64: signature, ...over }, of)
  }

  it('passes genuine evidence of both kinds and returns what was signed', () => {
    expect(verifyChutesResponderProof(params(instance))).toEqual({
      ok: true, gpuEvidence: GPU_EVIDENCE, gpuEvidenceRaw: JSON.stringify(GPUS), nvswitchEvidenceRaw: instance.raw.nvswitch_evidence_raw, workload: instance.workload,
    })
    expect(verifyChutesResponderProof(params(legacy))).toEqual({ ok: true, gpuEvidence: GPU_EVIDENCE, gpuEvidenceRaw: JSON.stringify(GPUS) })
    // The name VM images up to 1.4 gave the quote.
    expect(signed(({ evidence }) => { evidence['tdx_quote'] = evidence['quote']; delete evidence['quote'] }, legacy)).toBe('passed')
  })

  it('needs the certificate whose key the quote commits to', () => {
    expect(error({ certificateB64: OTHER_RESPONDER_CERT })).toMatch(/not the SHA-256 of the chutes certificate key/)
    const reportData = Uint8Array.from(instance.reportData)
    reportData[63]! ^= 1
    expect(error({ reportData })).toMatch(/not the SHA-256 of the chutes certificate key/)
    expect(error({ reportData: instance.reportData.subarray(0, 63) })).toMatch(/shorter than 64/)
  })

  it('needs that key\'s signature over the exact body', () => {
    const other = signBody(instance.body, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey)
    expect(error({ signatureB64: other.signature })).toMatch(/signature does not verify/)
    expect(error({ signatureB64: 'AAAA' })).toMatch(/signature does not verify/)
    expect(error({ signatureB64: '' })).toMatch(/chutes signature/)
    const tampered = Buffer.from(`${JSON.stringify(instance.body)} `).toString('base64')
    expect(error({ attestedBodyB64: tampered })).toMatch(/signature does not verify/)
    expect(error({ attestedBodyB64: 'not base64' })).toMatch(/attested_body is not standard base64/)
  })

  it('refuses a body over the size limit before reading it', () => {
    expect(error({ attestedBodyB64: Buffer.alloc(CHUTES_MAX_ATTESTED_BODY_BYTES + 1).toString('base64') })).toMatch(/larger than 8388608 bytes/)
  })

  it.each<[string, (body: ChutesInstance['body']) => unknown, RegExp]>([
    ['another nonce', (body) => { body.nonce = '00'.repeat(32) }, /does not name this nonce/],
    ['the nonce in upper case', (body) => { body.nonce = body.nonce.toUpperCase() }, /does not name this nonce/],
    ['no nonce', ({ evidence }) => ({ evidence }), /does not name this nonce/],
    ['no evidence', ({ nonce }) => ({ nonce }), /no evidence object/],
    ['evidence that is a list', (body) => ({ ...body, evidence: [] }), /no evidence object/],
    ['a repeated key', (body) => JSON.stringify(body).replace('{', '{"nonce":"x",'), /repeats the key/],
    ['text that is not JSON', () => 'nonsense', /JSON/],
    ['another quote', ({ evidence }) => { evidence['quote'] = 'AAAA' }, /another quote/],
    ['an empty quote', ({ evidence }) => { evidence['quote'] = '' }, /attested_body quote/],
    ['two quotes', ({ evidence }) => { evidence['tdx_quote'] = evidence['quote'] }, /exactly one of quote and tdx_quote/],
    ['no quote', ({ evidence }) => { delete evidence['quote'] }, /exactly one of quote and tdx_quote/],
    ['two GPU fields', ({ evidence }) => { evidence['nvtrust_evidence'] = evidence['gpu_evidence'] }, /exactly one of gpu_evidence and nvtrust_evidence/],
    ['no GPU field', ({ evidence }) => { delete evidence['gpu_evidence'] }, /exactly one of gpu_evidence and nvtrust_evidence/],
    ['GPU evidence that is not text', ({ evidence }) => { evidence['gpu_evidence'] = GPUS }, /GPU evidence is not text/],
    ['no GPUs', ({ evidence }) => { evidence['gpu_evidence'] = '[]' }, /lists no GPU/],
    ['null GPU evidence', ({ evidence }) => { evidence['gpu_evidence'] = 'null' }, /no GPU evidence/],
    ['GPU evidence with a repeated key', ({ evidence }) => { evidence['gpu_evidence'] = '[{"arch":"A","arch":"HOPPER","evidence":"e","certificate":"c"}]' }, /repeats the key/],
    ['the same GPUs as other text', ({ evidence }) => { evidence['gpu_evidence'] = `${JSON.stringify(GPUS)} ` }, /GPU evidence differs from gpu_evidence_raw/],
    ['other NVSwitch evidence', ({ evidence }) => { evidence['nvswitch_evidence'] = '[]' }, /NVSwitch evidence differs/],
    ['no NVSwitch evidence', ({ evidence }) => { delete evidence['nvswitch_evidence'] }, /NVSwitch evidence differs/],
    ['NVSwitch evidence that is not text', ({ evidence }) => { evidence['nvswitch_evidence'] = [] }, /nvswitch_evidence is not text/],
    ['no workload', ({ evidence }) => { delete evidence['workload'] }, /workload differs/],
    ['another image', ({ evidence }) => { evidence['workload'] = { ...WORKLOAD, image_digest: `sha256:${'cd'.repeat(32)}` } }, /workload differs/],
    ['another chute', ({ evidence }) => { evidence['workload'] = { ...WORKLOAD, chute_id: 'x' } }, /workload differs/],
    ['another launch config', ({ evidence }) => { evidence['workload'] = { ...WORKLOAD, config_id: 'x' } }, /workload differs/],
    ['a malformed workload', ({ evidence }) => { evidence['workload'] = {} }, /image_digest/],
  ])('refuses a signed body with %s', (_name, change, reason) => {
    expect(signed(change)).toMatch(reason)
  })

  it('refuses a workload nobody expected', () => {
    expect(signed(({ evidence }) => { evidence['workload'] = WORKLOAD }, legacy)).toMatch(/workload differs/)
    expect(signed(({ evidence }) => { evidence['workload'] = null }, legacy)).toBe('passed')
  })
})

describe('verifyChutesInstanceEvidence', () => {
  const gpuOk: GpuVerifyFn = async () => ({ ok: true, detail: 'ok' })
  const checkDefault = (instance: ChutesInstance, over: Partial<ChutesInstanceParams> = {}, raw: Record<string, unknown> = {}) => verifyChutesInstanceEvidence({
    chuteId: CHUTE_ID, instanceId: INSTANCE_ID, e2ePubkey: instance.e2ePubkey, listedConfigId: CONFIG_ID, nonce: NONCE,
    rawEvidence: { ...instance.raw, ...raw }, verifyQuote: verifyChutesQuote, verifyGpu: gpuOk, ...over,
  })
  const check = checkDefault
  const quoteWith = (change: { status?: string; td?: Partial<TdMeasurements> | null }): VerifyQuoteFn => async (...args) => {
    const { status, td } = await verifyChutesQuote(...args)
    return { status: change.status ?? status, td: change.td === null ? null : { ...td!, ...change.td } }
  }
  const current = chutesInstance('1.6.2', NONCE)
  const legacy = chutesInstance('1.5.0', NONCE)
  const legacyQuote = (reportData: Uint8Array): VerifyQuoteFn => async (_quote, ...rest) => {
    const { status, td } = await verifyChutesQuote(legacy.quote, ...rest)
    return { status, td: { ...td!, reportData } }
  }
  /** `check` by a caller whose own list approves the older image too. */
  const checkLegacy: typeof check = (instance, over, raw) => check(instance, { approvedMeasurements: [CHUTES_1_5_0], ...over }, raw)

  it('refuses an image from before 1.6.0 by default, however genuine its evidence is', async () => {
    const verifyGpu = vi.fn(gpuOk)
    expect(await check(legacy, { verifyGpu })).toEqual({ ok: false, error: 'the quote matches no approved Chutes VM image' })
    expect(verifyGpu).not.toHaveBeenCalled()
    expect((await checkLegacy(legacy)).ok).toBe(true)
  })

  it.each(['1.5.0', '1.6.0', '1.6.1', '1.6.2'])('passes an instance on approved VM image %s, asking NVIDIA about the signed GPUs under n', async (version) => {
    const instance = chutesInstance(version, NONCE)
    const check = version === '1.5.0' ? checkLegacy : checkDefault
    const verifyGpu = vi.fn(gpuOk)
    // The unsigned copy beside the signed one is never what NVIDIA sees.
    const result = await check(instance, { verifyGpu }, { gpu_evidence: [{ arch: 'HOPPER', evidence: 'other', certificate: 'other' }] })
    expect(result).toEqual({ ok: true, instanceId: INSTANCE_ID, e2ePubkey: instance.e2ePubkey, vmVersion: version, gpuCount: 2 })
    const [evidence, nonce] = verifyGpu.mock.calls[0]!
    expect(JSON.parse(new TextDecoder().decode(evidence))).toEqual(GPU_EVIDENCE)
    expect(Buffer.from(nonce).equals(instance.n)).toBe(true)
  })

  it('needs no instance id, tee_type or listed config, but refuses wrong ones', async () => {
    expect((await check(current, { listedConfigId: undefined }, { instance_id: null, tee_type: undefined })).ok).toBe(true)
    expect((await check(current, {}, { tee_type: 'TDX' })).ok).toBe(true)
    expect(await check(current, {}, { tee_type: 'sev-snp' })).toMatchObject({ ok: false, error: expect.stringMatching(/not Intel TDX/) })
    expect(await check(current, {}, { instance_id: 'another' })).toMatchObject({ ok: false, error: expect.stringMatching(/another chutes instance/) })
    expect(await check(current, { listedConfigId: 'another' })).toMatchObject({ ok: false, error: expect.stringMatching(/another launch config/) })
    expect(await check(current, { chuteId: 'another' })).toMatchObject({ ok: false, error: expect.stringMatching(/another chute/) })
  })

  it('refuses a key that is not the instance\'s, and one that is no ML-KEM-768 key', async () => {
    for (const [instance, check] of [[current, checkDefault], [legacy, checkLegacy]] as const) {
      expect(await check(instance, { e2ePubkey: KEY })).toMatchObject({ ok: false, error: expect.stringMatching(/does not bind this nonce/) })
      expect(await check(instance, { e2ePubkey: 'cHVia2V5' })).toMatchObject({ ok: false, error: expect.stringMatching(/ML-KEM-768/) })
      expect(await check(instance, { nonce: new Uint8Array(32) })).toMatchObject({ ok: false, error: expect.stringMatching(/does not bind this nonce/) })
    }
  })

  it('refuses hardware that does not pass on its own', async () => {
    for (const [verifyQuote, reason] of [
      [quoteWith({ status: 'OutOfDate' }), /TCB status not acceptable: OutOfDate/],
      [quoteWith({ td: null }), /not an Intel TDX quote/],
      [quoteWith({ td: { debug: true } }), /debug mode is enabled/],
      [quoteWith({ td: { debug: null } }), /debug mode could not be determined/],
      [async () => { throw new Error('bad signature') }, /quote verification failed: bad signature/],
    ] as [VerifyQuoteFn, RegExp][]) expect(await check(current, { verifyQuote })).toMatchObject({ ok: false, error: expect.stringMatching(reason) })
    for (const quote of [undefined, '', 'not base64']) expect((await check(current, {}, { quote })).ok).toBe(false)
  })

  it('takes the VM image only from an approved Chutes measurement', async () => {
    const reason = expect.stringMatching(/no approved Chutes VM image/)
    for (const register of ['mrTd', 'rtMr1', 'rtMr2', 'rtMr3'] as const) {
      expect(await check(current, { verifyQuote: quoteWith({ td: { [register]: new Uint8Array(48) } }) }), register).toMatchObject({ ok: false, error: reason })
    }
    const { td } = await verifyChutesQuote(current.quote, undefined, 0)
    const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
    const entry = { name: 'x', provider: 'Chutes', source: 'https://x.example', origins: [], vmVersion: '1.6.2', mrtd: hex(td!.mrTd), rtmr1: hex(td!.rtMr1), rtmr2: hex(td!.rtMr2), rtmr3: hex(td!.rtMr3) }
    expect((await check(current, { approvedMeasurements: [entry] })).ok).toBe(true)
    for (const other of [[], [{ ...entry, provider: 'Other' }], [{ ...entry, vmVersion: undefined }], [{ ...entry, rtmr3: undefined }]]) {
      expect(await check(current, { approvedMeasurements: other })).toMatchObject({ ok: false, error: reason })
    }
    expect(await check(current, { approvedMeasurements: [{ ...entry, vmVersion: 'latest' }] })).toMatchObject({ ok: false, error: expect.stringMatching(/cannot be read/) })
  })

  it('never reads a workload-bound image as an older one', async () => {
    // An unbound report_data and no workload, from a VM measured as 1.6.2.
    const measured = async (): Promise<TdMeasurements> => ({ ...(await verifyChutesQuote(current.quote, undefined, 0)).td!, reportData: legacy.reportData })
    const verifyQuote: VerifyQuoteFn = async () => ({ status: 'UpToDate', td: await measured() })
    expect(await check(legacy, { verifyQuote })).toMatchObject({ ok: false, error: expect.stringMatching(/workload/) })
    expect(await check(legacy, { verifyQuote }, { workload: WORKLOAD, gpu_evidence_raw: JSON.stringify(GPUS), nvswitch_evidence_raw: '[]' }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/does not bind this nonce, key, workload/) })
  })

  it.each(['workload', 'gpu_evidence_raw', 'nvswitch_evidence_raw', 'certificate', 'signature', 'attested_body'])('needs %s from a 1.6.0+ image', async (field) => {
    for (const value of [undefined, null, '']) expect((await check(current, {}, { [field]: value })).ok).toBe(false)
  })

  it('refuses changed evidence from a 1.6.0+ image', async () => {
    for (const raw of [
      { gpu_evidence_raw: `${JSON.stringify(GPUS)} ` }, { nvswitch_evidence_raw: '[]' },
      { workload: { ...WORKLOAD, image_digest: `sha256:${'cd'.repeat(32)}` } },
    ]) expect(await check(current, {}, raw)).toMatchObject({ ok: false, error: expect.stringMatching(/does not bind/) })
    expect(await check(current, {}, { certificate: OTHER_RESPONDER_CERT })).toMatchObject({ ok: false, error: expect.stringMatching(/certificate key/) })
    expect(await check(current, {}, signBody({ ...current.body, nonce: 'x' }))).toMatchObject({ ok: false, error: expect.stringMatching(/does not name this nonce/) })
  })

  it('holds an older image to its signature', async () => {
    expect(await checkLegacy(legacy, {}, { workload: WORKLOAD })).toMatchObject({ ok: false, error: expect.stringMatching(/names a workload/) })
    for (const field of ['certificate', 'signature', 'attested_body']) expect((await checkLegacy(legacy, {}, { [field]: undefined })).ok, field).toBe(false)
    expect(await checkLegacy(legacy, {}, { gpu_evidence_raw: '[]' })).toMatchObject({ ok: false, error: expect.stringMatching(/differs from gpu_evidence_raw/) })
  })

  it('notices when an older image\'s signature was taken off', async () => {
    const unsigned = { certificate: undefined, signature: null, attested_body: undefined }
    const verifyGpu = vi.fn(gpuOk)
    // The quote names the key of the VM's attestation service, so there was a signature to send.
    expect(await checkLegacy(legacy, { verifyGpu }, unsigned)).toMatchObject({ ok: false, error: expect.stringMatching(/chutes certificate/) })
    // One set byte anywhere in that half is enough.
    for (const at of [32, 47, 63]) {
      const reportData = Uint8Array.from(legacy.reportData).fill(0, 32)
      reportData[at] = 1
      expect((await checkLegacy(legacy, { verifyGpu, verifyQuote: legacyQuote(reportData) }, unsigned)).ok, String(at)).toBe(false)
    }
    expect(verifyGpu).not.toHaveBeenCalled()

    // Only a VM without that service has nothing there.
    const verifyQuote = legacyQuote(Uint8Array.from(legacy.reportData).fill(0, 32))
    expect((await checkLegacy(legacy, { verifyQuote }, unsigned)).ok).toBe(true)
    expect((await checkLegacy(legacy, { verifyQuote })).ok, 'a signature the quote does not commit to').toBe(false)
    expect(await checkLegacy(legacy, { verifyQuote }, { ...unsigned, gpu_evidence: undefined })).toMatchObject({ ok: false, error: expect.stringMatching(/no GPU evidence/) })
    expect((await checkLegacy(legacy, { verifyQuote }, { ...unsigned, gpu_evidence: [] })).ok).toBe(false)
  })

  it('needs NVIDIA\'s verdict, and says when there was none to get', async () => {
    const failed = await check(current, { verifyGpu: async () => ({ ok: false, detail: 'not genuine' }) })
    expect(failed).toEqual({ ok: false, error: 'GPU attestation failed: not genuine' })
    expect(await check(current, { verifyGpu: async () => ({ ok: false, transient: true, detail: 'unreachable' }) })).toMatchObject({ ok: false, transient: true })
    expect(await check(current, { verifyGpu: async () => { throw new Error('boom') } })).toEqual({ ok: false, error: 'boom' })
  })

  it('refuses evidence that is not an object', async () => {
    for (const rawEvidence of [undefined, null, 'x', [], 7]) expect((await check(current, { rawEvidence })).ok).toBe(false)
  })
})
