import { lookup, type LookupAddress } from 'node:dns';
import { lookup as lookupPromises } from 'node:dns/promises';
import net from 'node:net';

export type DialAddressLookup = (hostname: string, options: { all: true }) => Promise<LookupAddress[] | string[]>;
const defaultLookup: DialAddressLookup = (hostname, options) => lookupPromises(hostname, options);

export class BlockedAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockedAddressError';
  }
}

export function isForbiddenIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return isBlockedV4(ip);
  if (family === 6) return isBlockedV6(ip);
  return true;
}

function isBlockedV4Prefix(a: number, b: number): boolean {
  return (
    a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || a >= 224
  );
}

function isBlockedV4(ip: string): boolean {
  const [a = 0, b = 0] = ip.split('.').map(Number);
  return isBlockedV4Prefix(a, b);
}

function isBlockedV6(ip: string): boolean {
  const h = expandHextets(ip.toLowerCase());
  if (!h) return true;

  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
  const zero0to3 = (h0 | h1 | h2 | h3) === 0;
  if (zero0to3 && (h4 | h5 | h6) === 0 && (h7 === 0 || h7 === 1)) return true; // :: / ::1
  if ((h0 & 0xfe00) === 0xfc00 || (h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0 || (h0 & 0xff00) === 0xff00) {
    return true; // ULA fc00::/7, link-local fe80::/10, site-local fec0::/10, multicast ff00::/8
  }
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) return true; // RFC 8215 local-use NAT64 64:ff9b:1::/48
  const blockedWord = (word: number): boolean => isBlockedV4Prefix(word >>> 8, word & 0xff);
  // IPv4-mapped (::ffff:0:0/96), IPv4-compat (::/96), IPv4-translated (::ffff:0:0:0/96), NAT64 (64:ff9b::/96)
  const embedsTrailingV4 = (zero0to3 && h4 === 0 && (h5 === 0 || h5 === 0xffff))
    || (zero0to3 && h4 === 0xffff && h5 === 0)
    || (h0 === 0x0064 && h1 === 0xff9b && (h2 | h3 | h4 | h5) === 0);
  if (embedsTrailingV4 && blockedWord(h6)) return true;
  if (h0 === 0x2002 && blockedWord(h1)) return true; // 6to4 2002::/16
  // Teredo (2001:0::/32): client IPv4 is XOR 0xffff in the last two hextets
  if (h0 === 0x2001 && h1 === 0x0000 && blockedWord(h6 ^ 0xffff)) return true;
  return false;
}

function expandHextets(lower: string): number[] | null {
  let str = lower;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(str);
  if (dotted && net.isIP(dotted[1]!) === 4) {
    const [a, b, c, d] = dotted[1]!.split('.').map(Number) as [number, number, number, number];
    str = `${str.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = str.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 0) return null;
  const words = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...tail];
  if (words.length !== 8 || words.some((w) => !/^[0-9a-f]{1,4}$/.test(w))) return null;
  return words.map((w) => parseInt(w, 16));
}

/** Characters that are never valid in a dialable host: controls, whitespace and URL delimiters. */
export const UNSAFE_HOST_CHARS = /[\x00-\x1f\x7f\s/?#@\\%]/u;

function canonicalizeHost(host: string): string | null {
  const trimmed = host.trim();
  if (trimmed.length === 0 || UNSAFE_HOST_CHARS.test(trimmed)) return null;
  if (trimmed.startsWith('[') || trimmed.endsWith(']')) {
    const bracket = /^\[([^\]]+)\]$/.exec(trimmed);
    return bracket && net.isIP(bracket[1]!) === 6 ? bracket[1]!.toLowerCase() : null;
  }
  if (net.isIP(trimmed) !== 0) return trimmed.toLowerCase();
  if (trimmed.includes(':')) return null;
  // WHATWG URL normalizes non-standard IPv4 forms (0x7f000001, 127.1, 0177.0.0.1, 2130706433).
  let parsed: URL;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    return null;
  }
  if (parsed.port || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
    return null;
  }
  return parsed.hostname ? parsed.hostname.toLowerCase() : null;
}

function isBlockedCanonical(canonical: string): boolean {
  if (net.isIP(canonical) !== 0) return isForbiddenIp(canonical);
  const stripped = canonical.replace(/\.+$/, '');
  return stripped.length === 0 || stripped === 'localhost' || stripped.endsWith('.localhost');
}

export function isBlockedHost(host: string): boolean {
  const canonical = canonicalizeHost(host);
  return canonical === null || isBlockedCanonical(canonical);
}

function checkResolvedAddresses(hostname: string, addresses: readonly string[]): BlockedAddressError | null {
  if (addresses.length === 0) return new BlockedAddressError(`Refusing to dial ${hostname}: DNS returned no addresses`);
  const forbidden = addresses.find((entry) => isForbiddenIp(entry));
  return forbidden !== undefined
    ? new BlockedAddressError(`Refusing to dial ${hostname}: resolved to blocked address ${forbidden}`)
    : null;
}

export async function assertPublicDialAddress(
  host: string,
  lookupFn: DialAddressLookup = defaultLookup,
): Promise<string> {
  const canonical = canonicalizeHost(host);
  if (canonical === null || isBlockedCanonical(canonical)) {
    throw new BlockedAddressError(`Refusing to dial blocked address: ${host}`);
  }
  if (net.isIP(canonical) !== 0) return canonical;
  const records = await lookupFn(canonical, { all: true });
  const addresses = records.map((entry) => (typeof entry === 'string' ? entry : entry.address));
  const blocked = checkResolvedAddresses(host, addresses);
  if (blocked) throw blocked;
  return addresses[0]!;
}

function adaptDialLookup(
  lookupFn: DialAddressLookup,
  validate: (hostname: string, addresses: readonly string[]) => Error | null,
): net.LookupFunction {
  return (hostname, options, callback) => {
    void Promise.resolve().then(() => lookupFn(hostname, { all: true })).then(
      (raw) => {
        const records: LookupAddress[] = raw.map((entry) =>
          typeof entry === 'string' ? { address: entry, family: net.isIP(entry) === 6 ? 6 : 4 } : entry,
        );
        const failure = validate(hostname, records.map((entry) => entry.address));
        if (failure) { callback(failure as NodeJS.ErrnoException, options.all ? [] : ''); return; }
        const filtered = options.family === 4 || options.family === 6
          ? records.filter((entry) => entry.family === options.family)
          : records;
        if (filtered.length === 0) {
          const err = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
          callback(err as NodeJS.ErrnoException, options.all ? [] : '');
          return;
        }
        if (options.all) callback(null, filtered);
        else callback(null, filtered[0]!.address, filtered[0]!.family);
      },
      (err) => callback((err instanceof Error ? err : new Error(String(err))) as NodeJS.ErrnoException, options.all ? [] : ''),
    );
  };
}

function createPermissiveLookup(lookupFn: DialAddressLookup): net.LookupFunction {
  return adaptDialLookup(lookupFn, (hostname, addresses) =>
    addresses.length === 0 ? new Error(`DNS returned no addresses for ${hostname}`) : null,
  );
}

// net.connect / http.request skip lookup for IP literals, so callers must also check isBlockedHost().
export function createGuardedLookup(lookupFn?: DialAddressLookup): net.LookupFunction {
  if (lookupFn) return adaptDialLookup(lookupFn, checkResolvedAddresses);
  return (hostname, options, callback) => {
    lookup(hostname, options, (err, address, family) => {
      if (err) { callback(err, address, family); return; }
      const resolved = Array.isArray(address) ? (address as LookupAddress[]).map((entry) => entry.address) : [address];
      callback(checkResolvedAddresses(hostname, resolved), address, family);
    });
  };
}

export const guardedLookup: net.LookupFunction = createGuardedLookup();

export function selectDialLookup(allowPrivate: boolean, lookupFn?: DialAddressLookup): net.LookupFunction | undefined {
  if (!allowPrivate) return lookupFn ? createGuardedLookup(lookupFn) : guardedLookup;
  return lookupFn ? createPermissiveLookup(lookupFn) : undefined;
}

/** True only when discovery is isolated from official bootstrap nodes and explicitly allows private IPs. */
export function isPrivateDiscoveryNetwork(config?: {
  noOfficialBootstrap?: boolean;
  allowPrivateIPs?: boolean;
}): boolean {
  return config?.noOfficialBootstrap === true && config?.allowPrivateIPs === true;
}
