import { describe, expect, it } from 'vitest'
import { TEE_LEVEL, imageDigestBytes32, teeLevelFromVerify } from './tee-level.js'
import { GPU_CAP_ID } from './caps/gpu-nvidia.js'
import { NODE_TEE_CAP_ID, PROVIDER_TEE_CAP_ID } from './caps/tee-tdx.js'
import { claimId } from './shared.js'

const DIGEST = 'ab'.repeat(32)
const node = (ok: boolean, detail = `genuine Intel TDX quote (TCB UpToDate); Antseed TEE seller image 0.0.0-test (sha256:${DIGEST}) on dstack test, bound to this connection; bound to this round (antseed-rd-v1)`) =>
  ({ claim: claimId(NODE_TEE_CAP_ID), ok, detail })
const provider = (ok: boolean) => ({ claim: claimId(PROVIDER_TEE_CAP_ID), ok })
const gpu = (ok: boolean) => ({ claim: claimId(GPU_CAP_ID), ok })

describe('teeLevelFromVerify', () => {
  it('NODE for an approved node image without an attested upstream', () => {
    const verdict = teeLevelFromVerify({ ok: true, claims: [node(true), provider(false)] })
    expect(verdict).toMatchObject({ level: TEE_LEVEL.NODE, imageDigest: `0x${DIGEST}` })
  })

  it('FULL_STACK only when the provider TDX quote and its GPUs are attested too', () => {
    expect(teeLevelFromVerify({ ok: true, claims: [node(true), provider(true), gpu(true)] }).level).toBe(TEE_LEVEL.FULL_STACK)
    expect(teeLevelFromVerify({ ok: true, claims: [node(true), provider(true), gpu(false)] }).level).toBe(TEE_LEVEL.NODE)
    expect(teeLevelFromVerify({ ok: true, claims: [node(true), gpu(true)] }).level).toBe(TEE_LEVEL.NODE)
  })

  it('NONE when the node claim fails, is missing, or names no image digest', () => {
    expect(teeLevelFromVerify({ ok: false, claims: [node(false, 'TCB status not acceptable: OutOfDate'), provider(true), gpu(true)] }))
      .toMatchObject({ level: TEE_LEVEL.NONE, imageDigest: null, reason: 'TCB status not acceptable: OutOfDate' })
    expect(teeLevelFromVerify({ ok: false, claims: [] }).level).toBe(TEE_LEVEL.NONE)
    expect(teeLevelFromVerify({ ok: true, claims: [node(true, 'genuine Intel TDX quote; MRTD 00…')] }).level).toBe(TEE_LEVEL.NONE)
  })

  it('reads each claim by its own ok, not the overall verdict', () => {
    expect(teeLevelFromVerify({ ok: false, claims: [node(true)] }).level).toBe(TEE_LEVEL.NODE)
  })
})

describe('imageDigestBytes32', () => {
  it('turns a sha256 image digest into bytes32 hex', () => {
    expect(imageDigestBytes32(`sha256:${DIGEST}`)).toBe(`0x${DIGEST}`)
    expect(() => imageDigestBytes32('sha256:12')).toThrow(/not a sha256 image digest/)
  })
})
