import { describe, expect, it } from 'vitest';
import {
  KBF_CALIBRATION_METHOD,
  KBF_DEFAULT_PROMPT_VARIANT_ID,
  KBF_PARSER_VERSION,
  KBF_REFERENCE_REASONING_STRATEGIES,
  aggregateKbfSelfTestOutcomes,
  assertMatchingQueryProfile,
  clopperPearsonUpper,
  computeBinomialPower,
  computeContrastDetection,
  computeReferenceId,
  createReferenceQueryProfile,
  kbfAuditBaseline,
  kbfCalibrationPower,
  kbfPromptVariantsHash,
  kbfTargetThinkingSuppression,
  queryProfileHash,
  referenceCompatibilityProfileHash,
  referenceEndpointRequest,
  rescoreKbfReference,
  subsetReferenceSelfTest,
  validateKbfReferenceV1,
  verifyKbf,
  type KbfReferenceCalibrationV1,
  type KbfReferenceV1,
  type ReferenceReasoningStrategy,
} from '../src/index.js';

const RUNS = 3;

function reference(source: KbfReferenceV1['source'] = 'generated'): KbfReferenceV1 {
  const probes = Array.from({ length: 100 }, (_unused, index) => ({
    id: `p-${index}`,
    name: `probe-${index}`,
    domain: 'test',
    template: `Probe ${index} is ___.`,
    consensus: index,
    range: [0, 1_000] as [number, number],
    tolerance: { mode: 'absolute' as const, value: 0.1 },
    advisoryConsensus: false,
  }));
  const outcomes = probes.map((probe) => ({
    probeId: probe.id,
    answers: Array.from({ length: RUNS }, () => probe.consensus),
    matches: Array.from({ length: RUNS }, () => 1 as const),
  }));
  const powerEvidence = computeBinomialPower({
    selfHamming: 0,
    selfTotal: probes.length * RUNS,
    probeCount: probes.length,
    minimumMismatchDelta: 0.1,
  });
  const value: KbfReferenceV1 = {
    version: 2,
    kind: 'kbf',
    referenceId: '',
    referenceModel: 'gpt-5.6-sol',
    serviceAliases: ['gpt-5.6-sol'],
    createdAt: '2026-07-31T12:00:00.000Z',
    source,
    generator: {
      name: 'test',
      version: '1',
      verifierKind: 'kbf',
      params: {},
    },
    queryProfile: createReferenceQueryProfile({ upstreamModel: 'gpt-5.6-sol-upstream' }),
    selfTest: {
      hamming: 0,
      total: probes.length * RUNS,
      coverage: 1,
      errorRate: 0,
      outcomes,
    },
    probes,
    selectedProbeCount: 100,
    minimumMismatchDelta: 0.1,
    statisticalPower: powerEvidence.power,
    statisticalPowerEvidence: {
      test: 'one-sided-binomial',
      alpha: 0.05,
      clopperPearsonConfidence: 0.99,
      selfHamming: 0,
      selfTotal: probes.length * RUNS,
      probeCount: probes.length,
      p0UpperBound: powerEvidence.p0,
      alternativeMismatchRate: powerEvidence.p1,
      criticalMismatchCount: powerEvidence.criticalMismatchCount,
      power: powerEvidence.power,
    },
    contrasts: [{
      model: 'contrast-model',
      distinguishingProbeIds: probes.slice(0, 40).map((probe) => probe.id),
    }],
  };
  value.referenceId = computeReferenceId(value);
  return value;
}

/** A calibration of `reference()`'s probes, one pass in batches of ten, with the first `misses` answers wrong. */
function calibrated(misses = 0, change: (calibration: KbfReferenceCalibrationV1) => void = () => {}): KbfReferenceV1 {
  const value = reference();
  const outcomes = value.probes.map((probe, index) => {
    const miss = index < misses;
    return { probeId: probe.id, answers: [miss ? probe.consensus + 5 : probe.consensus], matches: [miss ? 0 as const : 1 as const] };
  });
  const calibration: KbfReferenceCalibrationV1 = {
    version: 1,
    method: KBF_CALIBRATION_METHOD,
    passes: 1,
    ...aggregateKbfSelfTestOutcomes(outcomes),
    batches: Array.from({ length: 10 }, (_unused, batchIndex) => ({
      pass: 0,
      batchIndex,
      probeIds: value.probes.slice(batchIndex * 10, (batchIndex + 1) * 10).map((probe) => probe.id),
      promptVariantId: KBF_DEFAULT_PROMPT_VARIANT_ID,
      attempts: 1,
    })),
    calibratedAt: '2026-11-05T00:00:00.000Z',
  };
  change(calibration);
  value.calibration = calibration;
  value.referenceId = computeReferenceId(value);
  return value;
}

describe('ReferenceQueryProfileV1', () => {
  it('binds every frozen execution setting into the profile hash', () => {
    const profile = createReferenceQueryProfile({
      upstreamModel: 'gpt-5.6-sol-upstream',
      maxTokensPerRequest: 200,
      requestTimeoutMs: 45_000,
    });
    expect(profile).toMatchObject({
      apiProtocol: 'openai-chat-completions',
      enrollmentTemperatures: [0, 0.7, 0.7],
      selfTestTemperature: 0,
      contrastTemperature: 0,
      auditTemperature: 0,
      probesPerRequest: 10,
      maxTokensPerRequest: 200,
      requestTimeoutMs: 45_000,
      generationSettings: { topP: 1, seed: null, responseFormat: 'text' },
    });
    const changed = { ...profile, requestTimeoutMs: 45_001 };
    expect(queryProfileHash(changed)).not.toBe(queryProfileHash(profile));
    expect(() => assertMatchingQueryProfile(profile, changed)).toThrow(/profile mismatch/);
    expect(() => assertMatchingQueryProfile(profile, structuredClone(profile))).not.toThrow();

    const omitted = { ...profile, requestOmissions: ['temperature'] as const };
    expect(queryProfileHash(omitted)).not.toBe(queryProfileHash(profile));
    expect(() => assertMatchingQueryProfile(profile, omitted)).toThrow(/profile mismatch/);
  });
});

describe('subsetReferenceSelfTest', () => {
  it('pools every run of the exact selected subset', () => {
    const value = reference();
    value.selfTest.outcomes[2] = { probeId: 'p-2', answers: [999, 2, 2], matches: [0, 1, 1] };
    value.selfTest.outcomes[3] = { probeId: 'p-3', answers: [null, 3, 999], matches: [0, 1, 0] };
    const subset = subsetReferenceSelfTest(value, ['p-0', 'p-2', 'p-3']);
    expect(subset).toMatchObject({ hamming: 3, total: 9, coverage: 8 / 9, errorRate: 3 / 9 });
    expect(subset.outcomes.map((outcome) => outcome.probeId)).toEqual(['p-0', 'p-2', 'p-3']);
  });

  it('excludes unattempted trials from both hamming and total, like target scoring', () => {
    const value = reference();
    value.selfTest.outcomes[1] = { probeId: 'p-1', answers: [null, null, 1], matches: [null, 0, 1] };
    const subset = subsetReferenceSelfTest(value, ['p-0', 'p-1']);
    expect(subset).toMatchObject({ hamming: 1, total: 5, coverage: 4 / 6, errorRate: 1 / 5 });
  });
});

describe('validateKbfReferenceV1', () => {
  it('accepts a complete, internally consistent generated reference', () => {
    const value = reference();
    expect(validateKbfReferenceV1(value)).toEqual(value);
  });

  it('validates standard request omissions', () => {
    const valid = reference();
    valid.queryProfile.requestOmissions = ['temperature', 'top_p'];
    valid.referenceId = computeReferenceId(valid);
    expect(() => validateKbfReferenceV1(valid)).not.toThrow();

    const unsupported = reference();
    unsupported.queryProfile.requestOmissions = ['frequency_penalty' as 'temperature'];
    unsupported.referenceId = computeReferenceId(unsupported);
    expect(() => validateKbfReferenceV1(unsupported)).toThrow(/unsupported request omissions/);

    const duplicate = reference();
    duplicate.queryProfile.requestOmissions = ['temperature', 'temperature'];
    duplicate.referenceId = computeReferenceId(duplicate);
    expect(() => validateKbfReferenceV1(duplicate)).toThrow(/unsupported request omissions/);
  });

  it('pins the prompt variant set and rejects version 1 references', () => {
    const value = reference();
    expect(value.queryProfile.promptVariantsHash).toBe(kbfPromptVariantsHash());

    const tampered = reference();
    tampered.queryProfile.promptVariantsHash = 'sha256:' + '00'.repeat(32);
    tampered.referenceId = computeReferenceId(tampered);
    expect(() => validateKbfReferenceV1(tampered)).toThrow(/prompt variants hash mismatch/);

    const legacy = reference() as unknown as Record<string, unknown>;
    legacy.version = 1;
    legacy.referenceId = computeReferenceId(legacy);
    expect(() => validateKbfReferenceV1(legacy)).toThrow(/schema version 2/);
  });

  it('validates reference-endpoint settings recorded outside the query profile', () => {
    const settings = {
      reasoningStrategy: 'bare' as const,
      requestOverrides: {},
      requestOmissions: ['temperature' as const, 'top_p' as const],
    };
    const recorded = reference();
    recorded.generator.params.referenceEndpointRequest = settings;
    recorded.referenceId = computeReferenceId(recorded);
    expect(() => validateKbfReferenceV1(recorded)).not.toThrow();
    expect(referenceEndpointRequest(recorded)).toEqual(settings);

    const legacy = reference();
    Object.assign(legacy.queryProfile, settings);
    legacy.referenceId = computeReferenceId(legacy);
    expect(referenceEndpointRequest(legacy)).toEqual(settings);
    // Splitting the settings out of the profile keeps enrollment compatibility.
    expect(referenceCompatibilityProfileHash(recorded)).toBe(queryProfileHash(legacy.queryProfile));
    expect(referenceCompatibilityProfileHash(recorded)).not.toBe(queryProfileHash(recorded.queryProfile));
    expect(referenceEndpointRequest(reference())).toBeNull();

    const both = reference();
    both.generator.params.referenceEndpointRequest = settings;
    both.queryProfile.requestOmissions = ['temperature'];
    both.referenceId = computeReferenceId(both);
    expect(() => validateKbfReferenceV1(both)).toThrow(/must not also appear in the query profile/);

    const incomplete = reference();
    incomplete.generator.params.referenceEndpointRequest = { reasoningStrategy: 'bare' };
    incomplete.referenceId = computeReferenceId(incomplete);
    expect(() => validateKbfReferenceV1(incomplete)).toThrow(/requires reasoningStrategy/);

    const unsupported = reference();
    unsupported.generator.params.referenceEndpointRequest = { ...settings, reasoningStrategy: 'loud' };
    unsupported.referenceId = computeReferenceId(unsupported);
    expect(() => validateKbfReferenceV1(unsupported)).toThrow(/unsupported reasoning strategy/);
  });

  it('accepts chat-reasoning-effort strategies in referenceEndpointRequest and legacy queryProfile while rejecting unknown ones', () => {
    const chatStrategies: Array<{ strategy: ReferenceReasoningStrategy; effort: string }> = [
      { strategy: 'chat-reasoning-effort-none', effort: 'none' },
      { strategy: 'chat-reasoning-effort-minimal', effort: 'minimal' },
      { strategy: 'chat-reasoning-effort-low', effort: 'low' },
    ];

    for (const { strategy, effort } of chatStrategies) {
      expect(KBF_REFERENCE_REASONING_STRATEGIES).toContain(strategy);

      const recorded = reference();
      recorded.generator.params.referenceEndpointRequest = {
        reasoningStrategy: strategy,
        requestOverrides: { reasoning_effort: effort },
        requestOmissions: [],
      };
      recorded.referenceId = computeReferenceId(recorded);
      expect(() => validateKbfReferenceV1(recorded)).not.toThrow();
      expect(kbfTargetThinkingSuppression(recorded)).toEqual({
        strategy,
        overrides: { reasoning_effort: effort },
      });

      const legacy = reference();
      legacy.queryProfile.reasoningStrategy = strategy;
      legacy.queryProfile.requestOverrides = { reasoning_effort: effort };
      legacy.queryProfile.requestOmissions = [];
      legacy.referenceId = computeReferenceId(legacy);
      expect(() => validateKbfReferenceV1(legacy)).not.toThrow();
    }

    for (const invalid of ['chat-reasoning-effort-high', 'reasoning-effort-high', 'loud', '']) {
      const recorded = reference();
      recorded.generator.params.referenceEndpointRequest = {
        reasoningStrategy: invalid,
        requestOverrides: {},
        requestOmissions: [],
      };
      recorded.referenceId = computeReferenceId(recorded);
      expect(() => validateKbfReferenceV1(recorded)).toThrow(/unsupported reasoning strategy/);

      const legacy = reference();
      legacy.queryProfile.reasoningStrategy = invalid as ReferenceReasoningStrategy;
      legacy.referenceId = computeReferenceId(legacy);
      expect(() => validateKbfReferenceV1(legacy)).toThrow(/unsupported reasoning strategy/);
    }
  });

  it('validates recorded contrast detection against the binomial audit test', () => {
    const value = reference();
    value.contrasts = [
      { model: 'far', distinguishingProbeIds: value.probes.slice(0, 40).map((probe) => probe.id) },
      { model: 'close', distinguishingProbeIds: ['p-0', 'p-1'] },
    ];
    const detection = computeContrastDetection({
      probeIds: value.probes.map((probe) => probe.id),
      contrasts: value.contrasts,
      selfHamming: value.selfTest.hamming,
      selfTotal: value.selfTest.total,
      alpha: 0.05,
      cpConfidence: 0.99,
    });
    expect(detection.map((entry) => [entry.model, entry.mismatches, entry.total, entry.detected]))
      .toEqual([['far', 40, 100, true], ['close', 2, 100, false]]);
    value.contrastDetection = detection;
    value.referenceId = computeReferenceId(value);
    expect(() => validateKbfReferenceV1(value)).not.toThrow();

    const answered = computeContrastDetection({
      probeIds: value.probes.map((probe) => probe.id),
      contrasts: value.contrasts,
      answeredProbeIds: new Map([['close', new Set(['p-0', 'p-1', 'p-2'])]]),
      selfHamming: value.selfTest.hamming,
      selfTotal: value.selfTest.total,
      alpha: 0.05,
      cpConfidence: 0.99,
    });
    expect(answered[1]).toMatchObject({ mismatches: 2, total: 3 });
    const narrowed = structuredClone(value);
    narrowed.contrastDetection = answered;
    narrowed.referenceId = computeReferenceId(narrowed);
    expect(() => validateKbfReferenceV1(narrowed)).not.toThrow();

    const flipped = structuredClone(value);
    flipped.contrastDetection![1]!.detected = true;
    flipped.referenceId = computeReferenceId(flipped);
    expect(() => validateKbfReferenceV1(flipped)).toThrow(/contrastDetection is inconsistent/);

    const inflated = structuredClone(value);
    inflated.contrastDetection![0]!.mismatches = 41;
    inflated.referenceId = computeReferenceId(inflated);
    expect(() => validateKbfReferenceV1(inflated)).toThrow(/contrastDetection is inconsistent/);
  });

  it('requires explicit operator trust for imported references', () => {
    const value = reference('imported');
    expect(() => validateKbfReferenceV1(value)).toThrow(/explicit operator trust/);
    expect(validateKbfReferenceV1(value, { trustImported: true })).toEqual(value);
  });

  it('rejects aggregate self-test drift, tampered power evidence, and reference id drift', () => {
    const aggregateDrift = reference();
    aggregateDrift.selfTest.hamming = 1;
    aggregateDrift.referenceId = computeReferenceId(aggregateDrift);
    expect(() => validateKbfReferenceV1(aggregateDrift)).toThrow(/aggregate selfTest/);

    const informationalContrast = reference();
    informationalContrast.contrasts[0]!.distinguishingProbeIds = [];
    informationalContrast.referenceId = computeReferenceId(informationalContrast);
    expect(() => validateKbfReferenceV1(informationalContrast)).not.toThrow();

    const tamperedPower = reference();
    tamperedPower.statisticalPowerEvidence.power -= 0.01;
    tamperedPower.referenceId = computeReferenceId(tamperedPower);
    expect(() => validateKbfReferenceV1(tamperedPower)).toThrow(/statisticalPowerEvidence/);

    const wrongId = reference();
    wrongId.referenceId = '0x' + 'ff'.repeat(32);
    expect(() => validateKbfReferenceV1(wrongId)).toThrow(/referenceId mismatch/);
  });

  it('accepts every ten-probe multiple through 750 and rejects invalid counts', () => {
    for (let count = 10; count <= 750; count += 10) {
      const value = reference();
      value.probes = value.probes.slice(0, count);
      if (count > 100) {
        const template = value.probes[0]!;
        for (let index = 100; index < count; index += 1) {
          value.probes.push({ ...template, id: `extra-${index}`, name: `extra-${index}`, consensus: index });
        }
      }
      value.selfTest.outcomes = value.probes.map((probe) => ({
        probeId: probe.id, answers: [probe.consensus], matches: [1 as const],
      }));
      value.selfTest = { ...value.selfTest, hamming: 0, total: count, coverage: 1, errorRate: 0 };
      value.selectedProbeCount = count;
      const power = computeBinomialPower({
        selfHamming: 0, selfTotal: count, probeCount: count, minimumMismatchDelta: value.minimumMismatchDelta,
      });
      value.statisticalPower = power.power;
      value.statisticalPowerEvidence = {
        test: 'one-sided-binomial', alpha: 0.05, clopperPearsonConfidence: 0.99,
        selfHamming: 0, selfTotal: count, probeCount: count, p0UpperBound: power.p0,
        alternativeMismatchRate: power.p1, criticalMismatchCount: power.criticalMismatchCount, power: power.power,
      };
      value.contrasts = [];
      value.referenceId = computeReferenceId(value);
      if (power.power >= 0.9) expect(() => validateKbfReferenceV1(value)).not.toThrow();
    }
    for (const count of [0, 15, 760]) {
      const value = reference();
      value.selectedProbeCount = count;
      value.referenceId = computeReferenceId(value);
      expect(() => validateKbfReferenceV1(value)).toThrow(/multiple of 10 from 10 through 750/);
    }
  });

  it('validates power using the alpha and confidence persisted in the reference', () => {
    const value = reference();
    const alpha = 0.02;
    const cpConfidence = 0.985;
    const power = computeBinomialPower({
      selfHamming: value.selfTest.hamming,
      selfTotal: value.selfTest.total,
      probeCount: value.probes.length,
      minimumMismatchDelta: value.minimumMismatchDelta,
      alpha,
      cpConfidence,
    });
    value.statisticalPower = power.power;
    value.statisticalPowerEvidence = {
      test: 'one-sided-binomial',
      alpha,
      clopperPearsonConfidence: cpConfidence,
      selfHamming: value.selfTest.hamming,
      selfTotal: value.selfTest.total,
      probeCount: value.probes.length,
      p0UpperBound: power.p0,
      alternativeMismatchRate: power.p1,
      criticalMismatchCount: power.criticalMismatchCount,
      power: power.power,
    };
    value.referenceId = computeReferenceId(value);
    expect(() => validateKbfReferenceV1(value)).not.toThrow();
  });

  it('supports an explicit lower analytics-only power threshold', () => {
    const value = reference();
    const alpha = 0.005;
    const cpConfidence = 0.99;
    value.probes = Array.from({ length: 150 }, (_unused, index) => ({
      ...value.probes[index % value.probes.length]!,
      id: `analytics-${index}`,
      name: `analytics-${index}`,
      consensus: index,
    }));
    value.selectedProbeCount = value.probes.length;
    value.selfTest.outcomes = value.probes.map((probe, index) => ({
      probeId: probe.id,
      answers: [index < 5 ? probe.consensus + 1 : probe.consensus],
      matches: [index < 5 ? 0 as const : 1 as const],
    }));
    value.selfTest = {
      ...value.selfTest,
      hamming: 5,
      total: 150,
      coverage: 1,
      errorRate: 5 / 150,
    };
    const power = computeBinomialPower({
      selfHamming: 5,
      selfTotal: 150,
      probeCount: 150,
      minimumMismatchDelta: value.minimumMismatchDelta,
      alpha,
      cpConfidence,
    });
    value.statisticalPower = power.power;
    value.statisticalPowerEvidence = {
      test: 'one-sided-binomial',
      alpha,
      clopperPearsonConfidence: cpConfidence,
      selfHamming: 5,
      selfTotal: 150,
      probeCount: 150,
      p0UpperBound: power.p0,
      alternativeMismatchRate: power.p1,
      criticalMismatchCount: power.criticalMismatchCount,
      power: power.power,
    };
    value.contrasts = [];
    value.referenceId = computeReferenceId(value);

    expect(power.power).toBeGreaterThanOrEqual(0.85);
    expect(power.power).toBeLessThan(0.9);
    expect(() => validateKbfReferenceV1(value)).toThrow(/statisticalPower/);
    expect(() => validateKbfReferenceV1(value, { minimumStatisticalPower: 0.85 })).not.toThrow();
  });

  it('rejects self-test runs whose match disagrees with the recorded answer', () => {
    const forged = reference();
    forged.selfTest.outcomes[0] = { probeId: 'p-0', answers: [999, 0, 0], matches: [1, 1, 1] };
    forged.referenceId = computeReferenceId(forged);
    expect(() => validateKbfReferenceV1(forged)).toThrow(/inconsistent with its answer/);

    const ragged = reference();
    ragged.selfTest.outcomes[0] = { probeId: 'p-0', answers: [0, 0], matches: [1, 1, 1] };
    ragged.referenceId = computeReferenceId(ragged);
    expect(() => validateKbfReferenceV1(ragged)).toThrow(/one answer and match per run/);
  });

  it('computes power for the audit probe count from pooled self-test trials', () => {
    const pooled = computeBinomialPower({
      selfHamming: 6, selfTotal: 300, probeCount: 100, minimumMismatchDelta: 0.1,
    });
    const single = computeBinomialPower({
      selfHamming: 2, selfTotal: 100, probeCount: 100, minimumMismatchDelta: 0.1,
    });
    expect(pooled.probeCount).toBe(100);
    expect(pooled.p0).toBeLessThan(single.p0);
    expect(pooled.criticalMismatchCount).not.toBeNull();
    expect(pooled.criticalMismatchCount!).toBeLessThanOrEqual(100);

    const value = reference();
    value.statisticalPowerEvidence.probeCount = value.probes.length * RUNS;
    value.referenceId = computeReferenceId(value);
    expect(() => validateKbfReferenceV1(value)).toThrow(/statisticalPowerEvidence/);
  });

  it('rejects missing or duplicate per-probe self-test outcomes', () => {
    const missing = reference();
    missing.selfTest.outcomes.pop();
    missing.referenceId = computeReferenceId(missing);
    expect(() => validateKbfReferenceV1(missing)).toThrow(/one entry per probe/);

    const duplicate = reference();
    duplicate.selfTest.outcomes[1] = { ...duplicate.selfTest.outcomes[0]! };
    duplicate.referenceId = computeReferenceId(duplicate);
    expect(() => validateKbfReferenceV1(duplicate)).toThrow(/duplicate self-test outcome/);
  });

  it('accepts a missing self-test answer scored either as unscored (null) or, in older references, as 0', () => {
    const current = withOutcome(reference(), { probeId: 'p-0', answers: [null, 0, 0], matches: [null, 1, 1] });
    expect(() => validateKbfReferenceV1(current)).not.toThrow();
    const legacy = withOutcome(reference(), { probeId: 'p-0', answers: [null, 0, 0], matches: [0, 1, 1] });
    expect(() => validateKbfReferenceV1(legacy)).not.toThrow();
    const outOfRange = withOutcome(reference(), { probeId: 'p-0', answers: [5_000, 0, 0], matches: [null, 1, 1] });
    expect(() => validateKbfReferenceV1(outOfRange)).not.toThrow();
  });
});

describe('parser versions a reference may name', () => {
  const named = (parserVersion: string): KbfReferenceV1 => {
    const value = reference();
    value.queryProfile.parserVersion = parserVersion as KbfReferenceV1['queryProfile']['parserVersion'];
    value.referenceId = computeReferenceId(value);
    return value;
  };

  it('writes new references with the current parser', () => {
    expect(reference().queryProfile.parserVersion).toBe(KBF_PARSER_VERSION);
  });

  it('still loads a reference enrolled under v2', () => {
    const stored = named('kbf-numeric-lines-v2');
    expect(validateKbfReferenceV1(stored).queryProfile.parserVersion).toBe('kbf-numeric-lines-v2');
    const answers = stored.probes.map((probe) => probe.consensus);
    expect(verifyKbf(stored, { answers }).verdict).toBe('SAME');
  });

  it('rejects a parser version it does not know', () => {
    expect(() => validateKbfReferenceV1(named('kbf-numeric-lines-v1'))).toThrow(/parser version mismatch/);
    expect(() => validateKbfReferenceV1(named('kbf-numeric-lines-v4'))).toThrow(/parser version mismatch/);
  });
});

describe('calibration', () => {
  it('accepts a consistent record', () => {
    expect(() => validateKbfReferenceV1(calibrated(1))).not.toThrow();
  });

  it('binds the calibration into the reference id', () => {
    expect(calibrated(4).referenceId).not.toBe(calibrated(5).referenceId);
    const tampered = calibrated(1);
    tampered.calibration!.calibratedAt = '2026-11-06T00:00:00.000Z';
    expect(() => validateKbfReferenceV1(tampered)).toThrow(/referenceId mismatch/);
  });

  it.each<[string, (calibration: KbfReferenceCalibrationV1) => void, RegExp]>([
    ['an unknown version', (c) => { (c as { version: number }).version = 2; }, /unsupported calibration record/],
    ['an unknown method', (c) => { (c as { method: string }).method = 'other'; }, /unsupported calibration record/],
    ['no passes', (c) => { c.passes = 0; }, /calibration passes/],
    ['a bad timestamp', (c) => { c.calibratedAt = 'yesterday'; }, /calibratedAt/],
    ['a missing outcome', (c) => { c.outcomes.pop(); }, /exactly one entry per probe/],
    ['a repeated outcome', (c) => { c.outcomes[1] = c.outcomes[0]!; }, /duplicate calibration outcome/],
    ['an unknown probe', (c) => { c.outcomes[0] = { ...c.outcomes[0]!, probeId: 'other' }; }, /invalid or duplicate calibration outcome/],
    ['too few answers for its passes', (c) => { c.outcomes[0] = { ...c.outcomes[0]!, answers: [], matches: [] }; }, /one answer and match per pass/],
    ['an answer that is not a number', (c) => { c.outcomes[0]!.answers = ['12' as unknown as number]; }, /invalid calibration answer/],
    ['a match that disagrees with its answer', (c) => { c.outcomes[0]!.matches = [1]; }, /inconsistent with its answer/],
    ['an aggregate that disagrees with its outcomes', (c) => { c.hamming += 1; }, /aggregate calibration/],
    ['a probe asked twice', (c) => { c.batches[1]!.probeIds[0] = c.batches[0]!.probeIds[0]!; }, /must ask every probe exactly once/],
    ['a probe never asked', (c) => { c.batches.pop(); }, /must ask every probe exactly once/],
    ['a batch of more than ten', (c) => {
      c.batches[0]!.probeIds.push(c.batches[1]!.probeIds.shift()!);
    }, /at most 10 probes/],
    ['an unknown prompt variant', (c) => { c.batches[0]!.promptVariantId = 'v99'; }, /variant/i],
  ])('rejects %s', (_name, change, message) => {
    expect(() => validateKbfReferenceV1(calibrated(1, change))).toThrow(message);
  });

  it('rejects a reference whose enrollment self-test is powered but whose calibration misses every question', () => {
    const value = calibrated(100);
    expect(value.statisticalPower).toBeGreaterThanOrEqual(0.9);
    expect(() => validateKbfReferenceV1(value)).toThrow(/power on the calibration is 0\.000, under the 0\.9 required/);
    // Not even the tiny minimum extension sets are validated with lets it through: no audit on it could be DIFF.
    expect(() => validateKbfReferenceV1(value, { minimumStatisticalPower: Number.EPSILON })).toThrow(/power on the calibration/);
    expect(kbfCalibrationPower(value)).toBe(0);
  });

  it('enforces the minimum power on the calibration, which misses more than enrollment did', () => {
    // 4 misses of 100 calibration answers: power 0.814 against 0.963 on the clean enrollment.
    const value = calibrated(4);
    expect(() => validateKbfReferenceV1(value)).toThrow(/power on the calibration is 0\.814, under the 0\.9 required/);
    expect(kbfCalibrationPower(value)).toBeCloseTo(0.8144, 4);
    expect(() => validateKbfReferenceV1(value, { minimumStatisticalPower: 0.8 })).not.toThrow();
    expect(() => validateKbfReferenceV1(value, { minimumCalibrationPower: 0.8 })).not.toThrow();
    expect(() => validateKbfReferenceV1(value, { minimumCalibrationPower: 0 })).toThrow(/minimumCalibrationPower/);
  });

  it('passes a calibration as good as its enrollment, as before', () => {
    const value = calibrated(0);
    expect(kbfCalibrationPower(value)).toBeCloseTo(0.9631, 4);
    expect(kbfCalibrationPower(reference())).toBeNull();
    expect(validateKbfReferenceV1(value)).toBe(value);
  });

  it('still passes an extension reference validated with the tiny minimum', () => {
    // Extra sets of a close call are judged pooled with the first set, so callers validate them with Number.EPSILON.
    expect(() => validateKbfReferenceV1(calibrated(12), { minimumStatisticalPower: Number.EPSILON })).not.toThrow();
  });

  it('rejects a batch that mixes domains', () => {
    const value = calibrated(1);
    value.probes[0] = { ...value.probes[0]!, domain: 'other' };
    value.referenceId = computeReferenceId(value);
    expect(() => validateKbfReferenceV1(value)).toThrow(/must hold one domain/);
  });

  it('is the baseline of an audit when a reference has one, and the self-test is otherwise', () => {
    const ids = reference().probes.map((probe) => probe.id);
    expect(kbfAuditBaseline(reference(), ids)).toMatchObject({ hamming: 0, total: 300 });
    expect(kbfAuditBaseline(calibrated(4), ids)).toMatchObject({ hamming: 4, total: 100 });
    expect(kbfAuditBaseline(calibrated(4), ids.slice(0, 2))).toMatchObject({ hamming: 2, total: 2 });
    expect(() => kbfAuditBaseline(calibrated(4), ['other'])).toThrow(/missing selected probe/);
    // The enrollment self-test stays as it was.
    expect(subsetReferenceSelfTest(calibrated(4), ids)).toMatchObject({ hamming: 0, total: 300 });
  });

  it('sets the limit verifyKbf judges by', () => {
    const value = calibrated(4);
    const answers = value.probes.map((probe) => probe.consensus);
    const judged = verifyKbf(value, { answers });
    expect(judged.stats).toMatchObject({ selfHamming: 4, selfTotal: 100, p0Cp99: clopperPearsonUpper(4, 100, 0.99) });
    expect(verifyKbf(reference(), { answers }).stats).toMatchObject({ selfHamming: 0, selfTotal: 300 });
  });

  it('gives the verdict a target only the calibrated limit lets through', () => {
    // 9 misses of 100 is a DIFF against a clean self-test, and within what the reference itself missed on these batches.
    const value = calibrated(12);
    const answers = value.probes.map((probe, index) => (index < 9 ? probe.consensus + 5 : probe.consensus));
    expect(verifyKbf(reference(), { answers }).verdict).toBe('DIFF');
    expect(verifyKbf(value, { answers }).verdict).toBe('SAME');
  });

  it('reports the calibration when the audit has nothing to score', () => {
    const value = calibrated(4);
    const { stats, verdict } = verifyKbf(value, { answers: value.probes.map(() => null) });
    expect(verdict).toBe('UNDETERMINED');
    expect(stats).toMatchObject({ selfHamming: 4, selfTotal: 100 });
  });
});

describe('rescoreKbfReference', () => {
  it('re-scores missing self-test answers as unscored and recomputes the derived fields', () => {
    const legacy = withOutcome(reference(), { probeId: 'p-0', answers: [null, 0, null], matches: [0, 1, 0] });
    expect(legacy.selfTest).toMatchObject({ hamming: 2, total: 300 });

    const rescored = rescoreKbfReference(legacy);

    expect(rescored.selfTest.outcomes[0]).toEqual({ probeId: 'p-0', answers: [null, 0, null], matches: [null, 1, null] });
    expect(rescored.selfTest).toMatchObject({ hamming: 0, total: 298, coverage: 298 / 300 });
    expect(rescored.statisticalPowerEvidence).toMatchObject({ selfHamming: 0, selfTotal: 298 });
    expect(rescored.statisticalPower).toBeGreaterThanOrEqual(legacy.statisticalPower);
    expect(rescored.referenceId).not.toBe(legacy.referenceId);
    expect(rescored.referenceId).toBe(computeReferenceId(rescored));
    expect(() => validateKbfReferenceV1(rescored)).not.toThrow();
    expect(legacy.selfTest.outcomes[0]!.matches).toEqual([0, 1, 0]);
  });

  it('returns a current reference unchanged', () => {
    const value = reference();
    expect(rescoreKbfReference(value)).toBe(value);
  });

  it('keeps wrong answers as discrepancies', () => {
    const legacy = withOutcome(reference(), { probeId: 'p-0', answers: [7, 0, 0], matches: [0, 1, 1] });
    expect(rescoreKbfReference(legacy)).toBe(legacy);
  });
});

function withOutcome(
  value: KbfReferenceV1,
  outcome: KbfReferenceV1['selfTest']['outcomes'][number],
): KbfReferenceV1 {
  const index = value.selfTest.outcomes.findIndex((entry) => entry.probeId === outcome.probeId);
  value.selfTest.outcomes[index] = outcome;
  const aggregate = subsetReferenceSelfTest(value, value.probes.map((probe) => probe.id));
  value.selfTest = aggregate;
  const power = computeBinomialPower({
    selfHamming: aggregate.hamming,
    selfTotal: aggregate.total,
    probeCount: value.probes.length,
    minimumMismatchDelta: value.minimumMismatchDelta,
  });
  value.statisticalPower = power.power;
  value.statisticalPowerEvidence = {
    ...value.statisticalPowerEvidence,
    selfHamming: aggregate.hamming,
    selfTotal: aggregate.total,
    p0UpperBound: power.p0,
    alternativeMismatchRate: power.p1,
    criticalMismatchCount: power.criticalMismatchCount,
    power: power.power,
  };
  value.referenceId = computeReferenceId(value);
  return value;
}
