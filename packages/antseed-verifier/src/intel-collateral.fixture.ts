import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'

/** A stand-in for Intel's certificates: real signatures under a test root, for collateral tests. */

const DAY = 24 * 3600
/** A DER element, with the long length form where it is needed. */
export function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const content = Buffer.concat(parts)
  const length = content.length < 0x80 ? [content.length] : [0x82, content.length >> 8, content.length & 0xff]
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
function authority(cn: string, ca: boolean, issuedAt: number, issuer?: Authority): Authority {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const constraints = der(0x30, der(0x06, bytes(0x55, 0x1d, 0x13)), der(0x01, bytes(0xff)), der(0x04, der(0x30, ...(ca ? [der(0x01, bytes(0xff))] : []))))
  const certificate = signed(der(0x30,
    der(0xa0, der(0x02, bytes(2))), der(0x02, bytes(1)), ECDSA_SHA256, name(issuer?.cn ?? cn),
    der(0x30, utcTime(issuedAt), utcTime(issuedAt + 3650 * DAY)), name(cn),
    publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, der(0x30, constraints)),
  ), issuer?.key ?? privateKey)
  const pem = `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64')}\n-----END CERTIFICATE-----\n`
  return { cn, key: privateKey, der: certificate, chain: pem + (issuer?.chain ?? '') }
}

export function testPki(issuedAt: number) {
  const root = authority('Intel SGX Root CA', true, issuedAt)
  return {
    root,
    platformCa: authority('Intel SGX PCK Platform CA', true, issuedAt, root),
    processorCa: authority('Intel SGX PCK Processor CA', true, issuedAt, root),
    tcbSigner: authority('Intel SGX TCB Signing', false, issuedAt, root),
  }
}

/** A CRL laid out as Intel's, with extensions after its dates. It names the revoked machines. */
export function crl(issuer: Authority, thisUpdate: number, nextUpdate: Buffer = Buffer.alloc(0), revoked: string[] = []): number[] {
  const extensions = der(0xa0, der(0x30, der(0x30, der(0x06, bytes(0x2a)), der(0x04, Buffer.alloc(200)))))
  const entries = der(0x30, ...revoked.map((machine) => Buffer.from(`revoked:${machine}`)))
  return [...signed(der(0x30, der(0x02, bytes(1)), ECDSA_SHA256, name(issuer.cn), utcTime(thisUpdate), nextUpdate, entries, extensions), issuer.key)]
}

/** Intel's signature over a TCB info or QE identity: the two raw numbers, not DER. */
export function signJson(signer: Authority, json: string): number[] {
  return [...sign('sha256', Buffer.from(json), { key: signer.key, dsaEncoding: 'ieee-p1363' })]
}
