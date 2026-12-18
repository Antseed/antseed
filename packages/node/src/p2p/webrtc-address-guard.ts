import net from 'node:net';
import { BlockedAddressError, isForbiddenIp } from '../discovery/address-guard.js';

// Native ICE resolves hostnames outside Node's guardedLookup, so public-only mode requires public IP literals.
function isPublicIceLiteral(address: string): boolean {
  const trimmed = address.trim();
  const bare = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  return net.isIP(bare) !== 0 && !isForbiddenIp(bare);
}

function isTricklePlaceholder(address: string): boolean {
  return address === '0.0.0.0' || address === '::';
}

export function isAllowedRemoteIceCandidate(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || /^(?:a=)?end-of-candidates$/i.test(trimmed)) {
    return true;
  }
  const body = trimmed.startsWith('a=') ? trimmed.slice(2) : trimmed;
  if (!/^candidate:/i.test(body)) {
    return false;
  }
  const tokens = body.split(/\s+/);
  if (tokens.length < 8 || tokens[6]?.toLowerCase() !== 'typ') {
    return false;
  }
  const portText = tokens[5] ?? '';
  if (!/^\d+$/.test(portText)) return false;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return isPublicIceLiteral(tokens[4] ?? '');
}

export function sanitizeRemoteRtcSdp(sdp: string): string {
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  const filtered: string[] = [];

  for (const line of lines) {
    if (line.startsWith('c=')) {
      const match = /^c=IN\s+IP([46])\s+(\S+)$/i.exec(line);
      if (!match || match[2]!.includes('/')) {
        throw new BlockedAddressError(`Refusing WebRTC SDP connection line: ${line}`);
      }
      const address = match[2]!;
      const expectedFamily = match[1] === '4' ? 4 : 6;
      if (net.isIP(address) !== expectedFamily || (!isTricklePlaceholder(address) && !isPublicIceLiteral(address))) {
        throw new BlockedAddressError(`Refusing WebRTC SDP connection address: ${address}`);
      }
      filtered.push(line);
      continue;
    }

    if (/^a=rtcp:/i.test(line)) {
      if (/^a=rtcp:\d+\s+\S/i.test(line)) {
        const match = /^a=rtcp:\d+\s+IN\s+IP([46])\s+(\S+)$/i.exec(line);
        if (!match) {
          throw new BlockedAddressError(`Refusing WebRTC SDP rtcp line: ${line}`);
        }
        const address = match[2]!;
        const expectedFamily = match[1] === '4' ? 4 : 6;
        if (net.isIP(address) !== expectedFamily || (!isTricklePlaceholder(address) && !isPublicIceLiteral(address))) {
          throw new BlockedAddressError(`Refusing WebRTC SDP rtcp address: ${address}`);
        }
      }
      filtered.push(line);
      continue;
    }

    if (/^a=remote-candidates:/i.test(line)) {
      const tokens = line.slice('a=remote-candidates:'.length).trim().split(/\s+/);
      if (tokens.length < 3 || tokens.length % 3 !== 0) {
        throw new BlockedAddressError(`Refusing malformed WebRTC SDP remote-candidates line`);
      }
      for (let i = 1; i < tokens.length; i += 3) {
        if (!isPublicIceLiteral(tokens[i]!)) {
          throw new BlockedAddressError(`Refusing WebRTC SDP remote-candidate address: ${tokens[i]}`);
        }
      }
      filtered.push(line);
      continue;
    }

    if (/^a=candidate:/i.test(line)) {
      if (isAllowedRemoteIceCandidate(line)) {
        filtered.push(line);
      }
      continue;
    }

    filtered.push(line);
  }

  return filtered.join(eol);
}
