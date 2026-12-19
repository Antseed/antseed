import { afterEach, describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import { speechVoiceProblem, validateServiceCapabilityFields, type PeerMetadata } from './peer-metadata.js';
import { AUDIO_SPEECH_PROTOCOLS, isAudioSpeechProtocol, isKnownServiceApiProtocol } from './service-api.js';
import { base64Bytes } from './base64.js';
import { toPeerId } from './peer-id.js';
import { bytesToHex, signData } from './signing.js';
import {
  appendMetadataSignature,
  encodeMetadataForSigning,
  findVerifiedMetadataBody,
  hasFaithfulBinaryRepresentation,
  verifyAndDecodeMetadata,
  verifyAndDecodeMetadataBytes,
} from './metadata/index.js';

afterEach(() => vi.restoreAllMocks());

describe('speech capabilities', () => {
  it('accepts listed voices, formats and the custom voice flag', () => {
    expect(validateServiceCapabilityFields({
      inputs: ['text'],
      outputs: ['audio'],
      speech: { voices: ['af_sky', 'Uncle_Fu', 'Charlotte'], formats: ['mp3', 'wav'], customVoices: true },
    })).toEqual([]);
  });

  it('rejects empty, duplicate, malformed and unknown speech options', () => {
    expect(validateServiceCapabilityFields({ speech: {} })).toContain('speech must announce at least one option');
    expect(validateServiceCapabilityFields({ speech: { voices: [] } })).toContain('speech.voices must contain 1-128 values');
    expect(validateServiceCapabilityFields({ speech: { voices: ['a', 'a'] } })).toContain('Duplicate speech.voices value "a"');
    expect(validateServiceCapabilityFields({ speech: { voices: ['<script>'] } })).toContain('Invalid speech.voices value "<script>"');
    expect(validateServiceCapabilityFields({ speech: { formats: ['MP3'] } })).toContain('Invalid speech.formats value "MP3"');
    expect(validateServiceCapabilityFields({ speech: { voices: ['a'], pitch: 1 } as never })).toContain('Unsupported speech option pitch');
  });

  it('refuses a voice the service does not list instead of substituting one', () => {
    const speech = { voices: ['af_sky', 'am_adam'] };
    expect(speechVoiceProblem(speech, 'af_sky')).toBeNull();
    expect(speechVoiceProblem(speech, undefined)).toBeNull();
    expect(speechVoiceProblem(speech, 'alloy')).toBe('Voice "alloy" is not offered by this service. Available voices: af_sky, am_adam');
    expect(speechVoiceProblem(speech, '')).toBe('voice must be a non-empty string');
    // Unknown lists and custom voice IDs are left to the upstream.
    expect(speechVoiceProblem(undefined, 'alloy')).toBeNull();
    expect(speechVoiceProblem({ ...speech, customVoices: true }, 'my-cloned-voice')).toBeNull();
  });

  it('knows the speech protocol', () => {
    expect(AUDIO_SPEECH_PROTOCOLS).toEqual(['openai-audio-speech']);
    expect(isAudioSpeechProtocol('openai-audio-speech')).toBe(true);
    expect(isAudioSpeechProtocol('openai-images')).toBe(false);
    expect(isKnownServiceApiProtocol('openai-audio-speech')).toBe(true);
  });
});

describe('metadata verification bounds and cross-locale defaults', () => {
  it('verifies cross-locale shuffled legacy JSON automatically without caller-configured legacyLocales', () => {
    const wallet = new Wallet('0x' + '11'.repeat(32));
    const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
    const svCollator = new Intl.Collator('sv-SE');
    const enCollator = new Intl.Collator('en-US');

    const base: PeerMetadata = {
      peerId,
      version: 12,
      region: 'eu-north-1',
      timestamp: Date.now(),
      providers: [{
        provider: 'openai',
        services: ['a', 'Z', 'ä'],
        defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        // Shuffled insertion order (ä, a, Z) matching neither sv-SE (a, Z, ä), en-US (a, ä, Z), nor code-unit (Z, a, ä).
        servicePricing: {
          ä: { inputUsdPerMillion: 5, outputUsdPerMillion: 6 },
          a: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          Z: { inputUsdPerMillion: 3, outputUsdPerMillion: 4 },
        },
        maxConcurrency: 4,
        currentLoad: 0,
      }],
      signature: '',
    };

    const localeSpy = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, other: string) {
      return svCollator.compare(this, other);
    });
    const signedBody = encodeMetadataForSigning(base);
    const signedDoc: PeerMetadata = { ...base, signature: bytesToHex(signData(wallet, signedBody)) };

    localeSpy.mockImplementation(function (this: string, other: string) {
      return enCollator.compare(this, other);
    });

    // Verifies automatically via built-in common ICU locales without passing legacyLocales.
    const decoded = verifyAndDecodeMetadata(signedDoc);
    expect(decoded?.peerId).toBe(peerId);
    expect(decoded?.providers[0]?.servicePricing?.['ä']?.inputUsdPerMillion).toBe(5);
  });

  it('verifies previously unlisted CLDR locales (e.g. Estonian et-EE) automatically without caller config', () => {
    const wallet = new Wallet('0x' + '33'.repeat(32));
    const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
    const etCollator = new Intl.Collator('et-EE');
    const enCollator = new Intl.Collator('en-US');

    // In Estonian (et-EE), 'z' sorts right after 's' and BEFORE 't' -> ['s', 'z', 't'].
    // In en-US, sv-SE, de-DE, and code-unit, 't' sorts before 'z' -> ['s', 't', 'z'].
    expect(['t', 's', 'z'].sort((a, b) => etCollator.compare(a, b))).toEqual(['s', 'z', 't']);
    expect(['t', 's', 'z'].sort((a, b) => enCollator.compare(a, b))).toEqual(['s', 't', 'z']);

    const base: PeerMetadata = {
      peerId,
      version: 12,
      region: 'eu-north-1',
      timestamp: Date.now(),
      providers: [{
        provider: 'openai',
        services: ['t', 's', 'z'],
        defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        // Shuffled insertion order matching neither et-EE nor en-US nor code-unit.
        servicePricing: {
          t: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          s: { inputUsdPerMillion: 3, outputUsdPerMillion: 4 },
          z: { inputUsdPerMillion: 5, outputUsdPerMillion: 6 },
        },
        maxConcurrency: 4,
        currentLoad: 0,
      }],
      signature: '',
    };

    const localeSpy = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, other: string) {
      return etCollator.compare(this, other);
    });
    const signedBody = encodeMetadataForSigning(base);
    const signedDoc: PeerMetadata = { ...base, signature: bytesToHex(signData(wallet, signedBody)) };

    localeSpy.mockImplementation(function (this: string, other: string) {
      return enCollator.compare(this, other);
    });

    const decoded = verifyAndDecodeMetadata(signedDoc);
    expect(decoded?.peerId).toBe(peerId);
    expect(decoded?.providers[0]?.servicePricing?.['z']?.inputUsdPerMillion).toBe(5);
  });

  it('uses a true lower bound in JSON preflight so normalized fields pass at exact wire maxBytes', () => {
    const wallet = new Wallet('0x' + '44'.repeat(32));
    const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
    const paddedDoc: PeerMetadata = {
      peerId,
      version: 12,
      displayName: `${' '.repeat(80)}short${' '.repeat(80)}`,
      publicAddress: `${' '.repeat(40)}203.0.113.10:6882${' '.repeat(40)}`,
      region: 'us-east-1',
      timestamp: Date.now(),
      providers: [{
        provider: 'openai',
        services: ['gpt-4o'],
        defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        serviceCategories: {
          'gpt-4o': ['  Chat  ', 'chat', '   ', 'CHAT'],
        },
        serviceApiProtocols: {
          'gpt-4o': ['openai-chat-completions', 'openai-chat-completions', 'unknown-proto' as never],
        },
        maxConcurrency: 4,
        currentLoad: 0,
      }],
      signature: '',
    };
    const body = encodeMetadataForSigning(paddedDoc);
    const sig = signData(wallet, body);
    const rawWire = appendMetadataSignature(body, sig);
    const signedJson: PeerMetadata = { ...paddedDoc, signature: bytesToHex(sig) };

    // Both binary and JSON verification accept at the exact signed wire length and reject at length - 1.
    expect(verifyAndDecodeMetadataBytes(rawWire, { maxBytes: rawWire.byteLength })?.displayName).toBe('short');
    expect(verifyAndDecodeMetadata(signedJson, { maxBytes: rawWire.byteLength })?.displayName).toBe('short');
    expect(verifyAndDecodeMetadataBytes(rawWire, { maxBytes: rawWire.byteLength - 1 })).toBeNull();
    expect(verifyAndDecodeMetadata(signedJson, { maxBytes: rawWire.byteLength - 1 })).toBeNull();
  });

  it('rejects the exact same oversized (>256 KiB) metadata document through both binary and JSON entry points', () => {
    const wallet = new Wallet('0x' + '22'.repeat(32));
    const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
    // Construct a genuinely signed document whose wire bytes exceed the 256 KiB cap (~266 KiB).
    const servicePricing: Record<string, { inputUsdPerMillion: number; outputUsdPerMillion: number }> = {};
    const services: string[] = [];
    for (let i = 0; i < 2400; i += 1) {
      const name = `oversized-service-name-${String(i).padStart(4, '0')}-${'x'.repeat(70)}`;
      services.push(name);
      servicePricing[name] = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
    }
    const oversized: PeerMetadata = {
      peerId,
      version: 20,
      region: 'us-east-1',
      timestamp: Date.now(),
      providers: [{
        provider: 'openai',
        services,
        defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        servicePricing,
        maxConcurrency: 4,
        currentLoad: 0,
      }],
      signature: '',
    };
    const body = encodeMetadataForSigning(oversized);
    const sig = signData(wallet, body);
    const rawWire = appendMetadataSignature(body, sig);
    expect(rawWire.byteLength).toBeGreaterThan(256 * 1024);

    const signedJson: PeerMetadata = { ...oversized, signature: bytesToHex(sig) };
    expect(verifyAndDecodeMetadataBytes(rawWire)).toBeNull();
    expect(verifyAndDecodeMetadata(signedJson)).toBeNull();
    expect(findVerifiedMetadataBody(signedJson, sig)).toBeNull();

    // Respects explicit caller override when raised above document size.
    expect(verifyAndDecodeMetadataBytes(rawWire, { maxBytes: rawWire.byteLength })?.peerId).toBe(peerId);
  });

  it('verifies Traditional Chinese (zh-TW) stroke collation shuffled JSON under English verifier with no legacyLocales', () => {
    const wallet = new Wallet('0x' + '55'.repeat(32));
    const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
    const zhTwCollator = new Intl.Collator('zh-TW');
    const zhCnCollator = new Intl.Collator('zh-CN');
    const enCollator = new Intl.Collator('en-US');

    const labels = ['不', '中', '人', '大', '天', '好', '學', '體'];
    const zhTwOrder = [...labels].sort((a, b) => zhTwCollator.compare(a, b));
    const zhCnOrder = [...labels].sort((a, b) => zhCnCollator.compare(a, b));
    const enOrder = [...labels].sort((a, b) => enCollator.compare(a, b));
    expect(zhTwOrder).not.toEqual(enOrder);
    expect(zhTwOrder).not.toEqual(zhCnOrder);

    // Shuffle keys in JSON so insertion order matches none of zh-TW, zh-CN, en-US, or code-unit.
    const shuffled = ['體', '不', '好', '人', '學', '天', '中', '大'];
    expect(shuffled).not.toEqual(zhTwOrder);
    expect(shuffled).not.toEqual(enOrder);

    const servicePricing: Record<string, { inputUsdPerMillion: number; outputUsdPerMillion: number }> = {};
    shuffled.forEach((label, idx) => {
      servicePricing[label] = { inputUsdPerMillion: idx + 1, outputUsdPerMillion: (idx + 1) * 2 };
    });

    const base: PeerMetadata = {
      peerId,
      version: 12,
      region: 'ap-east-1',
      timestamp: Date.now(),
      providers: [{
        provider: 'openai',
        services: shuffled,
        defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        servicePricing,
        maxConcurrency: 4,
        currentLoad: 0,
      }],
      signature: '',
    };

    const localeSpy = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, other: string) {
      return zhTwCollator.compare(this, other);
    });
    const signedBody = encodeMetadataForSigning(base);
    const signedDoc: PeerMetadata = { ...base, signature: bytesToHex(signData(wallet, signedBody)) };

    localeSpy.mockImplementation(function (this: string, other: string) {
      return enCollator.compare(this, other);
    });

    const decoded = verifyAndDecodeMetadata(signedDoc);
    expect(decoded?.peerId).toBe(peerId);
    expect(decoded?.providers[0]?.servicePricing?.['體']?.inputUsdPerMillion).toBe(1);
    expect(decoded?.providers[0]?.servicePricing?.['大']?.inputUsdPerMillion).toBe(8);
  });

  it('rejects lossy token pricing rates and v<20 free cached input in hasFaithfulBinaryRepresentation', () => {
    const base: PeerMetadata = {
      peerId: toPeerId('aa'.repeat(20)),
      version: 20,
      region: 'us-east-1',
      timestamp: Date.now(),
      providers: [{
        provider: 'openai',
        services: ['gpt-4o'],
        defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0 },
        servicePricing: {
          'gpt-4o': { inputUsdPerMillion: 1.5, outputUsdPerMillion: 3, cachedInputUsdPerMillion: 0 },
        },
        maxConcurrency: 4,
        currentLoad: 0,
      }],
      signature: '',
    };

    expect(hasFaithfulBinaryRepresentation(base)).toBe(true);

    // Non-float32-faithful default input rate (49.999999 rounds to 50 in float32).
    const lossyDefault = structuredClone(base);
    lossyDefault.providers[0]!.defaultPricing.inputUsdPerMillion = 49.999999;
    expect(hasFaithfulBinaryRepresentation(lossyDefault)).toBe(false);

    // Non-float32-faithful per-service cached rate.
    const lossyService = structuredClone(base);
    lossyService.providers[0]!.servicePricing!['gpt-4o']!.cachedInputUsdPerMillion = 49.999999;
    expect(hasFaithfulBinaryRepresentation(lossyService)).toBe(false);

    // v19 cannot distinguish cachedInputUsdPerMillion=0 from unset when inputUsdPerMillion !== 0.
    const v19FreeCache = structuredClone(base);
    v19FreeCache.version = 19;
    expect(hasFaithfulBinaryRepresentation(v19FreeCache)).toBe(false);

    // v19 with cachedInputUsdPerMillion=0 AND inputUsdPerMillion=0 decodes identically to 0.
    const v19AllFree = structuredClone(base);
    v19AllFree.version = 19;
    v19AllFree.providers[0]!.defaultPricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0 };
    v19AllFree.providers[0]!.servicePricing = {
      'gpt-4o': { inputUsdPerMillion: 0, outputUsdPerMillion: 3, cachedInputUsdPerMillion: 0 },
    };
    expect(hasFaithfulBinaryRepresentation(v19AllFree)).toBe(true);

    // Non-float32 offering pricePerUnit and oversized offering services fail binary fidelity.
    const lossyOffering = structuredClone(base);
    lossyOffering.offerings = [{
      capability: 'inference',
      name: 'batch',
      description: 'batch',
      pricing: { unit: 'request', pricePerUnit: 49.999999, currency: 'USD' },
    }];
    expect(hasFaithfulBinaryRepresentation(lossyOffering)).toBe(false);

    const exactOffering = structuredClone(base);
    exactOffering.offerings = [{
      capability: 'inference',
      name: 'batch',
      description: 'batch',
      pricing: { unit: 'request', pricePerUnit: 50, currency: 'USD' },
      services: Array.from({ length: 256 }, (_, i) => `svc-${i}`),
    }];
    expect(hasFaithfulBinaryRepresentation(exactOffering)).toBe(false);
    exactOffering.offerings[0]!.services = ['gpt-4o'];
    expect(hasFaithfulBinaryRepresentation(exactOffering)).toBe(true);
  });

  it('decodes base64 strings via shared base64Bytes and rejects malformed input', () => {
    expect(base64Bytes('aGVsbG8=')).toEqual(new TextEncoder().encode('hello'));
    expect(base64Bytes('!!!not-base64!!!')).toBeNull();
  });
});
