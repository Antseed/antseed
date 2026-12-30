import { utils } from '@phala/dcap-qvl'
import { describe, expect, it } from 'vitest'
import { authority, crl, der, signJson, testPki, utcTime } from './intel-collateral.fixture.js'
import { authenticParts, type QuoteCollateral } from './intel-collateral.js'

const DAY = 24 * 3600
const NOW = Date.UTC(2030, 0, 1) / 1000
const PKI = testPki(NOW - 365 * DAY)

const PCK_CRL = Buffer.from(crl(PKI.platformCa, NOW - DAY, utcTime(NOW + 30 * DAY), ['machine-c']))
/** The CRL's three parts: what is signed, the algorithm and the signature. */
const [SIGNED, ALGORITHM, SIGNATURE] = (() => {
  const signedEnd = 4 + 4 + PCK_CRL.readUInt16BE(6)
  const algorithmEnd = signedEnd + 2 + PCK_CRL.readUInt8(signedEnd + 1)
  return [PCK_CRL.subarray(4, signedEnd), PCK_CRL.subarray(signedEnd, algorithmEnd), PCK_CRL.subarray(algorithmEnd)] as const
})()

type Signer = typeof PKI.root
const signedBy = (signer: Signer, name: 'tcb_info' | 'qe_identity', id: string) => {
  const json = JSON.stringify({ id, fmspc: '00', issueDate: new Date((NOW - DAY) * 1000).toISOString(), nextUpdate: new Date((NOW + DAY) * 1000).toISOString() })
  return { [name]: json, [`${name}_signature`]: signJson(signer, json), [`${name}_issuer_chain`]: signer.chain }
}

/** The names of the parts that pass, with some parts of genuine collateral replaced. */
const passing = (replaced: Partial<QuoteCollateral> = {}) => Object.keys(authenticParts({
  ...signedBy(PKI.tcbSigner, 'tcb_info', 'TDX'),
  ...signedBy(PKI.tcbSigner, 'qe_identity', 'TD_QE'),
  pck_crl: [...PCK_CRL],
  pck_crl_issuer_chain: PKI.platformCa.chain,
  root_ca_crl: crl(PKI.root, NOW - DAY, utcTime(NOW + 30 * DAY)),
  ...replaced,
} as QuoteCollateral, { tee: 'tdx', fmspc: '00', ca: 'platform' }, PKI.root.der, NOW))
// Without the other parts, whose signatures take most of the time.
const crlPasses = (bytes: Buffer) => passing({ pck_crl: [...bytes], tcb_info_issuer_chain: '', qe_identity_issuer_chain: '' }).includes('pckCrl')

describe('authentic parts of Intel collateral', () => {
  it('passes every genuine part', () => {
    expect(der(0x30, SIGNED, ALGORITHM, SIGNATURE)).toEqual(PCK_CRL)
    expect(passing()).toEqual(['tcbInfo', 'qeIdentity', 'pckCrl', 'rootCrl'])
  })

  it('passes no CRL with a changed bit, so none that the DCAP library cannot read', () => {
    expect(() => utils.CertificateList.decode(PCK_CRL, 'der')).not.toThrow()
    const accepted: string[] = []
    for (let bit = 0; bit < PCK_CRL.length * 8; bit++) {
      const changed = Buffer.from(PCK_CRL)
      changed[bit >> 3]! ^= 1 << (bit & 7)
      if (!crlPasses(changed)) continue
      let readable = true
      try { utils.CertificateList.decode(changed, 'der') } catch { readable = false }
      accepted.push(`byte ${bit >> 3}, bit ${bit & 7}, ${readable ? 'readable' : 'unreadable'}`)
    }
    expect(accepted).toEqual([])
  }, 30_000)

  it.each<[string, Buffer]>([
    ['another CRL after it', Buffer.concat([PCK_CRL, PCK_CRL])],
    ['a byte after it', Buffer.concat([PCK_CRL, Buffer.from([0])])],
    ['a fourth element', der(0x30, SIGNED, ALGORITHM, SIGNATURE, der(0x05))],
    ['another algorithm than the signed one', der(0x30, SIGNED, der(0x30, der(0x06, Buffer.from('2a8648ce3d040303', 'hex'))), SIGNATURE)],
    ['a length that is not the shortest', Buffer.concat([Buffer.from([0x30, 0x83, 0]), PCK_CRL.subarray(2)])],
    ['a long length where a short one fits', der(0x30, SIGNED, Buffer.concat([Buffer.from([0x30, 0x81]), ALGORITHM.subarray(1)]), SIGNATURE)],
  ])('does not pass a CRL with %s', (_case, bytes) => {
    expect(crlPasses(bytes)).toBe(false)
  })

  it.each<[string, Signer]>([
    ['a machine', PKI.machine],
    ['the authority of the machines', PKI.platformCa],
    ['the root', PKI.root],
    ['an authority with the name of the TCB signer', authority('Intel SGX TCB Signing', true, NOW - DAY, PKI.root)],
    ['a TCB signer whose end date cannot be read', authority('Intel SGX TCB Signing', false, NOW - DAY, PKI.root, der(0x17, Buffer.from('301301000000Z')))],
  ])('does not pass a TCB info or QE identity signed by %s', (_case, signer) => {
    expect(passing({ ...signedBy(signer, 'tcb_info', 'TDX'), ...signedBy(signer, 'qe_identity', 'TD_QE') })).toEqual(['pckCrl', 'rootCrl'])
  })
})
