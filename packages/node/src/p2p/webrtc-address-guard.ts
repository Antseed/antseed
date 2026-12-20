import net from 'node:net';
import { BlockedAddressError, isForbiddenIp } from '../discovery/address-guard.js';
import { unwrapBracketedHost } from '../discovery/public-address.js';

// Native ICE resolves hostnames outside Node's guardedLookup, so public-only mode requires public IP literals.
function isPublicIceLiteral(address: string): boolean {
  return !isForbiddenIp(unwrapBracketedHost(address));
}

function isTricklePlaceholder(address: string): boolean {
  return address === '0.0.0.0' || address === '::';
}

function isAllowedSdpAddress(address: string, family: 4 | 6): boolean {
  return net.isIP(address) === family && (isTricklePlaceholder(address) || !isForbiddenIp(address));
}

function requireSdpAddress(family: string, address: string, kind: 'connection' | 'rtcp'): void {
  if (!isAllowedSdpAddress(address, family === '4' ? 4 : 6)) {
    throw new BlockedAddressError(`Refusing WebRTC SDP ${kind} address: ${address}`);
  }
}

function parseAllowedIceCandidateAddress(candidate: string): { address: string; family: 4 | 6 } | null {
  const trimmed = candidate.trim();
  const body = trimmed.startsWith('a=') ? trimmed.slice(2) : trimmed;
  if (!/^candidate:/i.test(body)) {
    return null;
  }
  const tokens = body.split(/\s+/);
  if (tokens.length < 8 || tokens[6]?.toLowerCase() !== 'typ') {
    return null;
  }
  const portText = tokens[5] ?? '';
  if (!/^\d+$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const address = unwrapBracketedHost(tokens[4] ?? '');
  if (!isPublicIceLiteral(address)) return null;
  const family = net.isIP(address);
  return family === 4 || family === 6 ? { address, family } : null;
}

export function isAllowedRemoteIceCandidate(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || /^(?:a=)?end-of-candidates$/i.test(trimmed)) {
    return true;
  }
  return parseAllowedIceCandidateAddress(trimmed) !== null;
}

type SectionCandidateSummary = {
  hasConnectionLine: boolean;
  hasAnyPublic: boolean;
  publicV4?: string;
  publicV6?: string;
};

function selectReplacementConnectionAddress(
  family: 4 | 6,
  sectionIndex: number,
  sections: readonly SectionCandidateSummary[],
): string | null {
  if (sectionIndex > 0) {
    const media = sections[sectionIndex];
    if (!media?.hasAnyPublic) return null;
    const sameFamily = family === 4 ? media.publicV4 : media.publicV6;
    return sameFamily ?? (family === 4 ? '0.0.0.0' : '::');
  }
  // Session-level c=: only rewrite when media sections exist and every section inheriting it has a public candidate.
  const mediaSections = sections.slice(1);
  if (mediaSections.length === 0) return null;
  const inheriting = mediaSections.filter((section) => !section.hasConnectionLine);
  const targets = inheriting.length > 0 ? inheriting : mediaSections;
  if (targets.some((section) => !section.hasAnyPublic)) return null;
  for (const section of targets) {
    const sameFamily = family === 4 ? section.publicV4 : section.publicV6;
    if (sameFamily) return sameFamily;
  }
  return family === 4 ? '0.0.0.0' : '::';
}

export function sanitizeRemoteRtcSdp(sdp: string): string {
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);

  // Index permitted public candidates per SDP section (0 = session, 1..n = media sections).
  const sections: SectionCandidateSummary[] = [{ hasConnectionLine: false, hasAnyPublic: false }];
  let currentSection = 0;
  for (const line of lines) {
    if (line.startsWith('m=')) {
      currentSection = sections.length;
      sections.push({ hasConnectionLine: false, hasAnyPublic: false });
      continue;
    }
    const section = sections[currentSection]!;
    if (line.startsWith('c=')) {
      section.hasConnectionLine = true;
    } else if (/^a=candidate:/i.test(line)) {
      const allowed = parseAllowedIceCandidateAddress(line);
      if (allowed) {
        section.hasAnyPublic = true;
        if (allowed.family === 4 && !section.publicV4) section.publicV4 = allowed.address;
        if (allowed.family === 6 && !section.publicV6) section.publicV6 = allowed.address;
      }
    }
  }

  const filtered: string[] = [];
  currentSection = 0;

  for (const line of lines) {
    if (line.startsWith('m=')) {
      currentSection += 1;
    }

    if (line.startsWith('c=')) {
      const match = /^c=IN\s+IP([46])\s+(\S+)$/i.exec(line);
      if (!match || match[2]!.includes('/')) {
        throw new BlockedAddressError(`Refusing WebRTC SDP connection line: ${line}`);
      }
      const family: 4 | 6 = match[1] === '4' ? 4 : 6;
      const address = match[2]!;
      if (net.isIP(address) !== family) {
        throw new BlockedAddressError(`Refusing WebRTC SDP connection address: ${address}`);
      }
      if (!isAllowedSdpAddress(address, family)) {
        const replacement = selectReplacementConnectionAddress(family, currentSection, sections);
        if (!replacement) {
          throw new BlockedAddressError(`Refusing WebRTC SDP connection address: ${address}`);
        }
        filtered.push(`c=IN IP${family} ${replacement}`);
        continue;
      }
    } else if (/^a=rtcp:/i.test(line)) {
      const match = /^a=rtcp:\d+(?:\s+IN\s+IP([46])\s+(\S+))?$/i.exec(line);
      if (!match) {
        throw new BlockedAddressError(`Refusing WebRTC SDP rtcp line: ${line}`);
      }
      if (match[1] && match[2]) {
        requireSdpAddress(match[1], match[2], 'rtcp');
      }
    } else if (/^a=remote-candidates:/i.test(line)) {
      const tokens = line.slice('a=remote-candidates:'.length).trim().split(/\s+/);
      if (tokens.length < 3 || tokens.length % 3 !== 0) {
        throw new BlockedAddressError(`Refusing malformed WebRTC SDP remote-candidates line`);
      }
      for (let i = 1; i < tokens.length; i += 3) {
        if (!isPublicIceLiteral(tokens[i]!)) {
          throw new BlockedAddressError(`Refusing WebRTC SDP remote-candidate address: ${tokens[i]}`);
        }
      }
    } else if (/^a=candidate:/i.test(line) && !isAllowedRemoteIceCandidate(line)) {
      continue;
    }

    filtered.push(line);
  }

  return filtered.join(eol);
}
