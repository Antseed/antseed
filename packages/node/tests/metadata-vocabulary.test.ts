import { describe, expect, it } from 'vitest';
import { BASE_METADATA_VOCABULARY, withinVocabulary } from '../src/discovery/metadata/vocabulary.js';
import { METADATA_VERSION, type PeerMetadata } from '../src/discovery/peer-metadata.js';

describe('withinVocabulary', () => {
  it('reads only own entries of plain-object service maps, so a service named after an Object.prototype key is safe', () => {
    const metadata: PeerMetadata = {
      peerId: 'a'.repeat(40) as PeerMetadata['peerId'],
      version: METADATA_VERSION,
      region: 'us-east-1',
      timestamp: 1_700_000_000_000,
      signature: 'b'.repeat(130),
      providers: [{
        provider: 'openai',
        services: ['constructor', 'toString', 'example-model'],
        defaultPricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.45 },
        // Plain objects, as a direct caller builds them: `constructor` and `toString` are inherited, not own.
        serviceApiProtocols: { 'example-model': ['openai-chat-completions'] },
        serviceUnitBillingModels: {},
        maxConcurrency: 1,
        currentLoad: 0,
      }],
    };
    const result = withinVocabulary(metadata, BASE_METADATA_VOCABULARY);
    expect(result.providers).toHaveLength(1);
    expect(result.providers[0]!.services).toEqual(['constructor', 'toString', 'example-model']);
  });
});
