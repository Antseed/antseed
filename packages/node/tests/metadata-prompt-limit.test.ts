import { describe, expect, it } from 'vitest';
import { Wallet } from 'ethers';
import { signData, verifySignature } from '@antseed/protocol';
import * as node from '../src/index.js';
import { decodeMetadata, encodeMetadata, encodeMetadataForSigning, getMetadataCodec, negotiateMetadataVersion, SERVED_METADATA_VERSIONS } from '../src/discovery/metadata-codec.js';
import { validateMetadata } from '../src/discovery/metadata-validator.js';
import {
  MAX_CAPABILITY_QUANTIZATION_LENGTH,
  MAX_CAPABILITY_TOKEN_COUNT,
  METADATA_VERSION,
  PROMPT_LIMIT_METADATA_VERSION,
  QUANTIZATION_METADATA_VERSION,
  type PeerMetadata,
  type ServiceCapabilities,
} from '../src/discovery/peer-metadata.js';

/** A seller advertising prompt-size caps and model quantization alongside standard capabilities. */
function v20CapabilitiesMetadata(overrides?: Record<string, ServiceCapabilities>): PeerMetadata {
  return {
    peerId: 'a'.repeat(40) as PeerMetadata['peerId'],
    version: METADATA_VERSION,
    region: 'us-east-1',
    timestamp: 1_700_000_000_000,
    signature: 'b'.repeat(130),
    providers: [{
      provider: 'openai',
      services: ['free-chat', 'paid-chat'],
      defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      serviceApiProtocols: { 'free-chat': ['openai-chat-completions'], 'paid-chat': ['openai-chat-completions'] },
      serviceCapabilities: overrides ?? {
        'free-chat': { contextWindow: 131_072, maxPromptTokens: 4_000, maxOutputTokens: 1_024, quantization: 'int4' },
        'paid-chat': { contextWindow: 131_072, maxOutputTokens: 8_192, quantization: 'bf16', reasoning: true, reasoningEfforts: ['high', 'low'] },
      },
      maxConcurrency: 10,
      currentLoad: 0,
    }],
  };
}

describe('per-service prompt limit and quantization in peer metadata (v20)', () => {
  it('is v20, served to buyers that ask for it', () => {
    expect(PROMPT_LIMIT_METADATA_VERSION).toBe(20);
    expect(QUANTIZATION_METADATA_VERSION).toBe(20);
    expect(METADATA_VERSION).toBeGreaterThanOrEqual(20);
    expect(SERVED_METADATA_VERSIONS).toContain(20);
    expect(negotiateMetadataVersion(20)).toBe(20);
    expect(negotiateMetadataVersion(19)).toBe(19);
  });

  it('exports the version constants and quantization validator from the package root', () => {
    expect(node.PROMPT_LIMIT_METADATA_VERSION).toBe(PROMPT_LIMIT_METADATA_VERSION);
    expect(node.QUANTIZATION_METADATA_VERSION).toBe(QUANTIZATION_METADATA_VERSION);
    expect(node.MAX_CAPABILITY_QUANTIZATION_LENGTH).toBe(MAX_CAPABILITY_QUANTIZATION_LENGTH);
    expect(node.isServiceQuantization('fp8')).toBe(true);
    expect(node.isServiceQuantization('FP8')).toBe(false);
  });

  it('round-trips maxPromptTokens, quantization, and both together with byte-identical signed bytes', () => {
    for (const caps of [
      { 'free-chat': { maxPromptTokens: 4_000 } },
      { 'free-chat': { quantization: 'q4_k_m' } },
      { 'free-chat': { contextWindow: 131_072, maxPromptTokens: 4_000, maxOutputTokens: 1_024, quantization: 'fp8', reasoning: true, reasoningEfforts: ['high', 'low'] } },
    ]) {
      const original = v20CapabilitiesMetadata(caps);
      expect(validateMetadata(original)).toEqual([]);
      const decoded = decodeMetadata(encodeMetadata(original));
      expect(decoded.version).toBe(METADATA_VERSION);
      expect(decoded.providers[0]!.serviceCapabilities).toEqual({
        ...caps,
        ...(caps['free-chat'].reasoningEfforts
          ? { 'free-chat': { ...caps['free-chat'], reasoningEfforts: [...caps['free-chat'].reasoningEfforts].sort() } }
          : {}),
      });
      expect(encodeMetadataForSigning(decoded)).toEqual(encodeMetadataForSigning(original));
    }
  });

  it('signs both maxPromptTokens and quantization', () => {
    const original = v20CapabilitiesMetadata();
    const wallet = new Wallet(Wallet.createRandom().privateKey);
    const signature = signData(wallet, encodeMetadataForSigning(original));
    const decoded = decodeMetadata(encodeMetadata(original));
    expect(verifySignature(wallet.address.slice(2), signature, encodeMetadataForSigning(decoded))).toBe(true);

    const tamperedPrompt = structuredClone(decoded);
    tamperedPrompt.providers[0]!.serviceCapabilities!['free-chat']!.maxPromptTokens = 8_000;
    expect(verifySignature(wallet.address.slice(2), signature, encodeMetadataForSigning(tamperedPrompt))).toBe(false);

    const tamperedQuant = structuredClone(decoded);
    tamperedQuant.providers[0]!.serviceCapabilities!['free-chat']!.quantization = 'bf16';
    expect(verifySignature(wallet.address.slice(2), signature, encodeMetadataForSigning(tamperedQuant))).toBe(false);
  });

  for (const version of [12, 15, 19]) {
    it(`drops maxPromptTokens and quantization from the v${version} document and keeps the service`, () => {
      const older = getMetadataCodec(version).fromLatest(v20CapabilitiesMetadata());
      expect(older.providers[0]!.services).toEqual(['free-chat', 'paid-chat']);
      expect(older.providers[0]!.serviceCapabilities!['free-chat']).toEqual({ contextWindow: 131_072, maxOutputTokens: 1_024 });
      expect(older.providers[0]!.serviceCapabilities!['paid-chat']).toEqual(
        version >= 19
          ? { contextWindow: 131_072, maxOutputTokens: 8_192, reasoning: true, reasoningEfforts: ['high', 'low'] }
          : { contextWindow: 131_072, maxOutputTokens: 8_192, reasoning: true },
      );
      expect(validateMetadata({ ...older, signature: 'b'.repeat(130) })).toEqual([]);
      expect(decodeMetadata(encodeMetadata(older)).providers[0]!.serviceCapabilities).toEqual(older.providers[0]!.serviceCapabilities);
    });
  }

  it('keeps a service whose only capabilities are v20 fields in older documents', () => {
    const latest = v20CapabilitiesMetadata({
      'free-chat': { maxPromptTokens: 4_000 },
      'paid-chat': { quantization: 'fp8' },
    });
    const older = getMetadataCodec(19).fromLatest(latest);
    expect(older.providers[0]!.services).toEqual(['free-chat', 'paid-chat']);
    expect(older.providers[0]!.serviceCapabilities).toBeUndefined();
    expect(() => encodeMetadataForSigning(older)).not.toThrow();
  });

  it('refuses maxPromptTokens and quantization in a v19 document', () => {
    const promptOnly = { ...v20CapabilitiesMetadata({ 'free-chat': { maxPromptTokens: 4_000 } }), version: 19 };
    expect(validateMetadata(promptOnly).map((e) => e.message))
      .toContain('Service capability "maxPromptTokens" requires metadata version 20');
    expect(() => encodeMetadata(promptOnly)).toThrow('maxPromptTokens requires metadata version 20');

    const quantOnly = { ...v20CapabilitiesMetadata({ 'free-chat': { quantization: 'fp8' } }), version: 19 };
    expect(validateMetadata(quantOnly).map((e) => e.message))
      .toContain('Service capability "quantization" requires metadata version 20');
    expect(() => encodeMetadata(quantOnly)).toThrow('quantization requires metadata version 20');
  });

  it('rejects v20 capability value bits (6 and 7) when decoding a v19 document', () => {
    const promptBytes = encodeMetadata(v20CapabilitiesMetadata({ 'free-chat': { maxPromptTokens: 4_000 } }));
    promptBytes[0] = 19;
    expect(() => decodeMetadata(promptBytes)).toThrow('Unknown service capability value bits 0x40');

    const quantBytes = encodeMetadata(v20CapabilitiesMetadata({ 'free-chat': { quantization: 'fp8' } }));
    quantBytes[0] = 19;
    expect(() => decodeMetadata(quantBytes)).toThrow('Unknown service capability value bits 0x80');
  });

  it('rejects empty or unknown capability extension flag bits on decode', () => {
    const encoded = encodeMetadata(v20CapabilitiesMetadata({ 'free-chat': { quantization: 'fp8' } }));
    // Locate the `extBits` byte immediately before `[len=3]["fp8"]`: 0x01, 0x03, 'f', 'p', '8'.
    const marker = [0x01, 0x03, 0x66, 0x70, 0x38];
    const extOffset = encoded.findIndex((_, i) => marker.every((byte, j) => encoded[i + j] === byte));
    expect(extOffset).toBeGreaterThan(0);

    // Unknown extension bit (0x02) must be rejected.
    const unknownBit = new Uint8Array(encoded);
    unknownBit[extOffset] = 0x03;
    expect(() => decodeMetadata(unknownBit)).toThrow('Unknown service capability extension bits 0x3');

    // Canonical wire form: CAP_VAL_EXT_FLAGS set with extBits=0 must be rejected.
    const zeroExt = new Uint8Array(encoded);
    zeroExt[extOffset] = 0x00;
    expect(() => decodeMetadata(zeroExt)).toThrow('Unknown service capability extension bits 0x0');
  });

  it('accepts only positive integers up to the token-count ceiling for maxPromptTokens', () => {
    for (const bad of [0, -1, 1.5, MAX_CAPABILITY_TOKEN_COUNT + 1]) {
      const metadata = v20CapabilitiesMetadata({ 'free-chat': { maxPromptTokens: bad } });
      expect(validateMetadata(metadata).length).toBeGreaterThan(0);
    }
    const max = v20CapabilitiesMetadata({ 'free-chat': { maxPromptTokens: MAX_CAPABILITY_TOKEN_COUNT } });
    expect(validateMetadata(max)).toEqual([]);
  });

  it('validates quantization labels', () => {
    for (const good of ['bf16', 'fp16', 'fp8', 'fp4', 'int8', 'int4', 'mxfp4', 'nvfp4', 'q4_k_m', 'q8_0', 'iq4_xs', 'a'.repeat(MAX_CAPABILITY_QUANTIZATION_LENGTH)]) {
      expect(validateMetadata(v20CapabilitiesMetadata({ 'free-chat': { quantization: good } }))).toEqual([]);
    }
    for (const bad of ['', 'FP8', 'fp 8', '-fp8', '_q4', 'fp8/int4', 'a'.repeat(MAX_CAPABILITY_QUANTIZATION_LENGTH + 1)]) {
      expect(validateMetadata(v20CapabilitiesMetadata({ 'free-chat': { quantization: bad } })).length).toBeGreaterThan(0);
    }
  });
});
