import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'

/** A stand-in for Intel's certificates: real signatures under a test root, for collateral tests. */

const DAY = 24 * 3600
/** A DER element, with its length in the shortest form. */
export function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const content = Buffer.concat(parts)
  const size = content.length
  const length = size < 0x80 ? [size] : size < 0x100 ? [0x81, size] : [0x82, size >> 8, size & 0xff]
  return Buffer.concat([Buffer.from([tag, ...length]), content])
}
const bytes = (...values: number[]) => Buffer.from(values)
const digits = (secs: number) => new Date(secs * 1000).toISOString().replace(/[-:T]|\.000/g, '')
export const utcTime = (secs: number) => der(0x17, Buffer.from(digits(secs).slice(2)))
export const generalizedTime = (secs: number) => der(0x18, Buffer.from(digits(secs)))

const ECDSA_SHA256 = der(0x30, der(0x06, Buffer.from('2a8648ce3d040302', 'hex')))
const name = (cn: string) => der(0x30, der(0x31, der(0x30, der(0x06, bytes(0x55, 4, 3)), der(0x0c, Buffer.from(cn)))))
const signed = (tbs: Buffer, key: KeyObject) => der(0x30, tbs, ECDSA_SHA256, der(0x03, bytes(0), sign('sha256', tbs, key)))

interface Authority { cn: string; key: KeyObject; der: Buffer; chain: string }

/** A certificate for `cn` with a new key, issued by `issuer` or by itself. Its chain has the leaf first. */
export function authority(cn: string, ca: boolean, issuedAt: number, issuer?: Authority, validTo = utcTime(issuedAt + 3650 * DAY)): Authority {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const constraints = der(0x30, der(0x06, bytes(0x55, 0x1d, 0x13)), der(0x01, bytes(0xff)), der(0x04, der(0x30, ...(ca ? [der(0x01, bytes(0xff))] : []))))
  const certificate = signed(der(0x30,
    der(0xa0, der(0x02, bytes(2))), der(0x02, bytes(1)), ECDSA_SHA256, name(issuer?.cn ?? cn),
    der(0x30, utcTime(issuedAt), validTo), name(cn),
    publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, der(0x30, constraints)),
  ), issuer?.key ?? privateKey)
  const pem = `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64')}\n-----END CERTIFICATE-----\n`
  return { cn, key: privateKey, der: certificate, chain: pem + (issuer?.chain ?? '') }
}

export function testPki(issuedAt: number) {
  const root = authority('Intel SGX Root CA', true, issuedAt)
  const platformCa = authority('Intel SGX PCK Platform CA', true, issuedAt, root)
  return {
    root,
    platformCa,
    /** What every TDX machine has. */
    machine: authority('Intel SGX PCK Certificate', false, issuedAt, platformCa),
    processorCa: authority('Intel SGX PCK Processor CA', true, issuedAt, root),
    tcbSigner: authority('Intel SGX TCB Signing', false, issuedAt, root),
  }
}

/** A CRL laid out as Intel's, readable by the DCAP library. A revoked machine's serial number spells its name. */
export function crl(issuer: Authority, thisUpdate: number, nextUpdate: Buffer = Buffer.alloc(0), revoked: string[] = []): number[] {
  const extensions = der(0xa0, der(0x30, der(0x30, der(0x06, bytes(0x2a)), der(0x04, Buffer.alloc(200)))))
  const entries = revoked.map((machine) => der(0x30, der(0x02, Buffer.from(`revoked:${machine}`)), utcTime(thisUpdate)))
  return [...signed(der(0x30, der(0x02, bytes(1)), ECDSA_SHA256, name(issuer.cn), utcTime(thisUpdate), nextUpdate, ...(entries.length ? [der(0x30, ...entries)] : []), extensions), issuer.key)]
}

/** Intel's signature over a TCB info or QE identity: the two raw numbers, not DER. */
export function signJson(signer: Authority, json: string): number[] {
  return [...sign('sha256', Buffer.from(json), { key: signer.key, dsaEncoding: 'ieee-p1363' })]
}
