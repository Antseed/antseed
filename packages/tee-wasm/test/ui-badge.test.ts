/** SPEC section 9.6: the buyer-facing badge and routing policy, on synthetic verdicts and on real deliveries. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  BadgeDisclosure,
  EnclaveSession,
  PromptBindingV1,
  TeeBadgeVerdict,
  TeeExecutionReceiptV1,
  UpstreamCallProvenanceV1,
} from '../src/types.js';
import { CLOUD_IAM_UPSTREAM_ID, CONSUMER_OAUTH_UPSTREAM_ID } from '../src/tls/ca-fixtures.js';
import { MockUpstreamCluster } from '../src/tls/mock-upstreams.js';
import {
  evaluateRoutingPolicy,
  formatBadgeForUi,
  formatUiBadgeChip,
  type FormatBadgeForUiOptions,
  type UiBadgePresentation,
  type UiRoutingPolicy,
} from '../src/verifier/ui-badge.js';
import {
  BuyerClient,
  FRONTIER_FALLBACK_MODEL,
  FRONTIER_SERVICE,
  OPUS,
  createWorld,
  guestWasm,
  launchEnclave,
  type BuyerOutcome,
  type EnclaveSpec,
  type PocWorld,
} from '../src/harness.js';

// ---------------------------------------------------------------------------
// Synthetic verdicts, shaped like the output of `evaluateTeeBadge`
// ---------------------------------------------------------------------------

const ZDR = 'upstream_zdr_not_enforced_by_tee';
const HISTORY: BadgeDisclosure = 'oauth_account_history_not_prevented';
const PRIVATE_CODE: BadgeDisclosure[] = ['private_prompt_influence', 'residual_metadata_covert_channel'];
const MASQUERADE = 'custom_logic_not_allowed_for_plain_model';

function verdict(overrides: Partial<TeeBadgeVerdict> = {}): TeeBadgeVerdict {
  const deliveredBytesVerbatim = overrides.deliveredBytesVerbatim ?? true;
  return {
    tier: 'te_verified_reseller', fullTeVerified: true, upstreamSourceVerified: true, deliveredBytesVerbatim,
    hostTransformVerified: false, verbatimUpstreamVerified: deliveredBytesVerbatim, privacyScope: 'node_confidential',
    claimSummary: 'synthetic', disclosures: [ZDR], ...overrides,
  };
}
const transformed = { deliveredBytesVerbatim: false, hostTransformVerified: true };
const synthesized = { deliveredBytesVerbatim: false, upstreamSourceVerified: false };

const reseller = verdict();
const privateReseller = verdict({ privacyScope: 'e2e_tee_confidential', disclosures: [] });
const consumer = verdict({ privacyScope: 'integrity_only', disclosures: [ZDR, HISTORY] });
const plaintext = verdict({ privacyScope: 'integrity_only', disclosures: [ZDR, 'host_os_plaintext_transport'] });
const openLogic = verdict({ tier: 'te_verified_open_logic' });
const privateLogic = verdict({ tier: 'te_verified_private_logic', disclosures: [ZDR, ...PRIVATE_CODE] });
const privateLogicTransformed = verdict({
  tier: 'te_verified_private_logic', ...transformed, disclosures: [ZDR, ...PRIVATE_CODE, 'host_audited_transform'],
});
const agent = verdict({
  tier: 'te_private_agent_transformed', fullTeVerified: false, ...synthesized, disclosures: [ZDR, ...PRIVATE_CODE, 'post_processed_output'],
});
const agentWithTools = verdict({
  ...agent, privacyScope: 'integrity_only', disclosures: [ZDR, ...PRIVATE_CODE, 'external_tool_egress', 'post_processed_output'],
});
const unproven = { fullTeVerified: false, ...synthesized, privacyScope: 'integrity_only' } as const;
const hardwareOnly = verdict({ tier: 'tee_hw_only', ...unproven, disclosures: ['host_os_plaintext_transport'] });
const none = verdict({ tier: 'none', ...unproven, disclosures: [] });

const PASS_THROUGH: Partial<PromptBindingV1> = {
  envelopeMode: 'PASS_THROUGH_EXACT', exactPassthrough: true, buyerPayloadExactMatch: true, injectedBytesBucket: '0', paramsDowngraded: false,
};
const call = (binding: Partial<PromptBindingV1> = {}, extra: Partial<UpstreamCallProvenanceV1> = {}): UpstreamCallProvenanceV1 => ({
  upstreamId: 'anthropic', httpStatus: 200, streamCompletedCleanly: true, servedModel: OPUS,
  promptBinding: { ...PASS_THROUGH, ...binding }, ...extra,
}) as UpstreamCallProvenanceV1;
/** Only the fields that `ui-badge.ts` reads. */
const receipt = (extra: Partial<TeeExecutionReceiptV1> = {}): TeeExecutionReceiptV1 => ({
  executionMode: 'mode_a_open_logic', egressClass: 'canonical_llm_only', outputDisposition: 'verbatim_handle', verbatimCallIndex: 0,
  wasmModuleHash: 'aa'.repeat(32), workloadId: 'bb'.repeat(32), upstreamCalls: [call()], ...extra,
}) as TeeExecutionReceiptV1;
const privateReceipt = (extra: Partial<TeeExecutionReceiptV1> = {}) => receipt({
  executionMode: 'mode_b_private_verbatim', upstreamCalls: [call({ envelopeMode: 'PREFIX_AUGMENT' })], ...extra,
});

const labels = (ui: UiBadgePresentation): string[] => ui.bullets.map((b) => b.label);
const bullet = (ui: UiBadgePresentation, label: string) => ui.bullets.find((b) => b.label === label);
const service = (extra: FormatBadgeForUiOptions = {}): FormatBadgeForUiOptions => ({ offeringKind: 'service', ...extra });
const PRIVATE = { kind: 'private', label: 'Private', icon: 'lock' };
const SEALED = { kind: 'sealed', label: 'Sealed', icon: 'shield' };
const hidden = (reason: string) => ({ kind: 'none', label: null, icon: null, reason });

// ---------------------------------------------------------------------------

describe('plain model', () => {
  it('on a verified upstream TEE is Private', () => {
    const ui = formatBadgeForUi(privateReseller);
    expect(ui).toMatchObject(PRIVATE);
    expect(ui.reason).toBeUndefined();
    expect(labels(ui)).toEqual(['Genuine model', 'End-to-end private', 'Confidential hardware']);
    expect(ui.bullets.every((b) => b.tone === 'verified')).toBe(true);
  });

  // The verdict of a cloud IAM account is the same as that of an API key.
  it.each(['commercial API', 'cloud IAM'])('from a %s is Sealed under the lab\'s terms', () => {
    const ui = formatBadgeForUi(reseller, { upstreamLabel: 'Anthropic' });
    expect(ui).toMatchObject(SEALED);
    expect(labels(ui)).toEqual(['Genuine model', 'Provider isolated', 'Lab terms apply']);
    expect(bullet(ui, 'Lab terms apply')).toMatchObject({ tone: 'info', detail: expect.stringContaining('Anthropic') });
  });

  it('from a consumer account is Sealed but not private', () => {
    const ui = formatBadgeForUi(consumer);
    expect(ui).toMatchObject(SEALED);
    expect(labels(ui)).toEqual(['Genuine model', 'Tamper-proof delivery', 'Not private']);
    expect(bullet(ui, 'Not private')).toEqual({
      tone: 'info', label: 'Not private', detail: "Prompts may appear in the provider's account history.",
    });
    // The seller owns that account, so nothing here may say that the provider cannot read the prompt.
    expect(JSON.stringify([ui.headline, ui.subtitle, ui.bullets])).not.toMatch(/cannot read/);
  });

  it('is the default, and an unknown offering kind gets the same strict rule', () => {
    expect(formatBadgeForUi(privateLogic)).toMatchObject(hidden(MASQUERADE));
    expect(formatBadgeForUi(privateLogic, { offeringKind: 'other' as never })).toMatchObject(hidden(MASQUERADE));
  });

  describe('from open logic', () => {
    it.each<[string, FormatBadgeForUiOptions]>([
      ['the receipt proves an untouched prompt', { receipt: receipt() }],
      ['the delivered call is found without an index', {
        receipt: receipt({ verbatimCallIndex: undefined, upstreamCalls: [call({}, { httpStatus: 503, servedModel: '' }), call()] }),
      }],
      ['the caller states that nothing was added', { promptAugmented: false }],
    ])('is Sealed when %s', (_what, opts) => {
      expect(formatBadgeForUi(openLogic, opts)).toMatchObject(SEALED);
      expect(formatBadgeForUi({ ...openLogic, privacyScope: 'e2e_tee_confidential', disclosures: [] }, opts)).toMatchObject(PRIVATE);
    });

    it.each<[string, TeeBadgeVerdict, FormatBadgeForUiOptions]>([
      ['nothing proves an untouched prompt', openLogic, {}],
      ['the caller states that text was added', openLogic, { promptAugmented: true }],
      ['the caller contradicts a clean receipt', openLogic, { promptAugmented: true, receipt: receipt() }],
      ['the receipt contradicts the caller', openLogic, { promptAugmented: false, receipt: receipt({ upstreamCalls: [call({ envelopeMode: 'PREFIX_AUGMENT' })] }) }],
      ['the delivered call is missing', openLogic, { receipt: receipt({ verbatimCallIndex: 5 }) }],
      ['no call succeeded', openLogic, { receipt: receipt({ verbatimCallIndex: undefined, upstreamCalls: [call({}, { streamCompletedCleanly: false })] }) }],
      ['a host transform ran', { ...openLogic, ...transformed, disclosures: [ZDR, 'host_audited_transform'] }, { promptAugmented: false }],
      ['the module wrote the answer', { ...openLogic, ...synthesized, disclosures: [ZDR, 'post_processed_output'] }, { promptAugmented: false }],
      ['only the receipt shows that the module wrote the answer', openLogic, { receipt: receipt({ outputDisposition: 'wasm_synthesized' }) }],
      ['it may call external tools', { ...openLogic, privacyScope: 'integrity_only', disclosures: [ZDR, 'external_tool_egress'] }, { promptAugmented: false }],
    ])('has no badge when %s', (_what, badge, opts) => {
      expect(formatBadgeForUi(badge, opts)).toMatchObject(hidden(MASQUERADE));
    });

    it.each<Partial<PromptBindingV1>>([
      { envelopeMode: 'AGENT_TRANSFORMED' }, { exactPassthrough: false }, { buyerPayloadExactMatch: false },
      { injectedBytesBucket: '1-1kb' }, { paramsDowngraded: true },
    ])('has no badge when the prompt binding has %o', (binding) => {
      expect(formatBadgeForUi(openLogic, { receipt: receipt({ upstreamCalls: [call(binding)] }) })).toMatchObject(hidden(MASQUERADE));
    });
  });

  it.each<[string, TeeBadgeVerdict, FormatBadgeForUiOptions]>([
    ['verbatim', privateLogic, { receipt: privateReceipt() }],
    ['pii-redact-v1', privateLogicTransformed, { receipt: privateReceipt({ outputDisposition: 'host_audited_transform', hostTransformId: 'pii-redact-v1' }) }],
    ['envelope-wrap-v1', privateLogicTransformed, { receipt: privateReceipt({ outputDisposition: 'host_audited_transform', hostTransformId: 'envelope-wrap-v1' }) }],
    ['synthesized', agent, { receipt: receipt({ executionMode: 'mode_b_private_transformed', outputDisposition: 'wasm_synthesized' }) }],
  ])('has no badge when private logic poses as one: %s', (_what, badge, opts) => {
    for (const privacyScope of ['node_confidential', 'e2e_tee_confidential'] as const) {
      for (const options of [{}, { promptAugmented: false }, opts]) {
        expect(formatBadgeForUi({ ...badge, privacyScope }, options)).toMatchObject(hidden(MASQUERADE));
      }
    }
  });

  it('has no badge when a reseller verdict comes with the receipt of a private module', () => {
    expect(formatBadgeForUi(reseller, { receipt: privateReceipt({ upstreamCalls: [call()] }) })).toMatchObject(hidden(MASQUERADE));
  });
});

describe('named service', () => {
  it.each<[string, TeeBadgeVerdict, FormatBadgeForUiOptions, string, string, RegExp]>([
    ['audited reseller', reseller, {}, 'verified', 'Output untouched', /Audited open code/],
    ['audited open logic', openLogic, {}, 'verified', 'Output untouched', /Audited open code/],
    ['private logic', privateLogic, {}, 'info', 'Output untouched', /private code/],
    ['private logic, pii-redact-v1', privateLogicTransformed,
      { receipt: privateReceipt({ outputDisposition: 'host_audited_transform', hostTransformId: 'pii-redact-v1' }) }, 'info', 'PII-redacted', /private code/],
    ['private logic, envelope-wrap-v1', privateLogicTransformed,
      { receipt: privateReceipt({ outputDisposition: 'host_audited_transform', hostTransformId: 'envelope-wrap-v1' }) }, 'info', 'Envelope-wrapped', /private code/],
    ['private logic, unnamed transform', privateLogicTransformed, {}, 'info', 'PII-redacted / envelope-wrapped', /private code/],
    ['private agent', agent, {}, 'info', 'Custom-formatted output', /private code/],
  ])('%s: honest about logic and output, Sealed or Private', (_what, badge, opts, logicTone, output, logic) => {
    const sealed = formatBadgeForUi(badge, service(opts));
    expect(sealed).toMatchObject(SEALED);
    expect(labels(sealed)).toEqual(['Custom logic', output, 'Lab terms apply']);
    expect(sealed.bullets[0]).toMatchObject({ tone: logicTone, detail: expect.stringMatching(logic) });
    const tone = output === 'Output untouched' ? 'verified' : output === 'Custom-formatted output' ? 'warning' : 'info';
    expect(sealed.bullets[1]!.tone).toBe(tone);

    const confidential = formatBadgeForUi(
      { ...badge, privacyScope: 'e2e_tee_confidential', disclosures: badge.disclosures.filter((d) => d !== ZDR) }, service(opts),
    );
    expect(confidential).toMatchObject(PRIVATE);
    expect(labels(confidential)).toEqual(['Custom logic', output, 'End-to-end private']);
    expect(confidential.bullets.slice(0, 2)).toEqual(sealed.bullets.slice(0, 2));
  });

  it('warns about external tools', () => {
    const ui = formatBadgeForUi(agentWithTools, service());
    expect(ui).toMatchObject(SEALED);
    expect(labels(ui)).toEqual(['Custom logic', 'Custom-formatted output', 'External tools']);
    expect(bullet(ui, 'External tools')!.tone).toBe('warning');
  });

  it('on a consumer account is not private, and still mentions external tools', () => {
    const ui = formatBadgeForUi({ ...privateLogic, privacyScope: 'integrity_only', disclosures: [...privateLogic.disclosures, HISTORY] }, service());
    expect(ui).toMatchObject(SEALED);
    expect(bullet(ui, 'Not private')!.detail).toBe("Prompts may appear in the provider's account history.");
    const both = formatBadgeForUi({ ...agentWithTools, disclosures: [...agentWithTools.disclosures, HISTORY] }, service());
    expect(both.bullets).toHaveLength(3);
    expect(bullet(both, 'Not private')!.detail).toMatch(/account history.*external tools/);
  });
});

describe('no badge', () => {
  it.each<[string, TeeBadgeVerdict, FormatBadgeForUiOptions, string]>([
    ['tier none', none, {}, 'unverified'],
    ['tier none claiming everything else', { ...privateReseller, tier: 'none' }, {}, 'unverified'],
    ['a tier this file does not know', { ...privateReseller, tier: 'te_future' as never }, {}, 'unverified'],
    ['hardware only', hardwareOnly, {}, 'tee_hardware_only'],
    ['hardware only claiming everything else', { ...privateReseller, tier: 'tee_hw_only' }, {}, 'tee_hardware_only'],
    ['plaintext transport', plaintext, {}, 'host_os_plaintext_transport'],
    ['plaintext transport claiming confidentiality', { ...plaintext, privacyScope: 'e2e_tee_confidential' }, {}, 'host_os_plaintext_transport'],
    ['an error receipt', reseller, { receipt: receipt({ outputDisposition: 'error_sanitized' }) }, 'unverified'],
    ['a receipt without upstream calls', reseller, { receipt: receipt({ upstreamCalls: [] }) }, 'unverified'],
    ['the receipt of another execution mode', reseller, { receipt: receipt() }, 'unverified'],
    ['an unexplained lack of privacy', verdict({ privacyScope: 'integrity_only' }), {}, 'unverified'],
  ])('%s, sold as a model or as a service', (_what, badge, opts, reason) => {
    for (const offeringKind of ['model', 'service'] as const) {
      const ui = formatBadgeForUi(badge, { ...opts, offeringKind });
      expect(ui).toMatchObject(hidden(reason));
      expect(formatUiBadgeChip(ui)).toBeNull();
      expect(ui.bullets.length).toBeGreaterThan(0);
      expect([ui.headline, ui.subtitle, ...ui.bullets.flatMap((b) => [b.label, b.detail])].every((s) => s.length > 0)).toBe(true);
    }
  });

  it('for a service whose receipt shows another output than the verdict', () => {
    const swapped = privateReceipt({ outputDisposition: 'host_audited_transform', hostTransformId: 'pii-redact-v1' });
    expect(formatBadgeForUi(privateLogic, service({ receipt: swapped }))).toMatchObject(hidden('unverified'));
  });
});

describe('technicalProof', () => {
  it('from the verdict alone', () => {
    expect(formatBadgeForUi(reseller).technicalProof).toEqual({
      tier: 'te_verified_reseller', privacyScope: 'node_confidential', executionMode: 'mode_a_open_reseller',
      outputDisposition: 'verbatim_upstream_passthrough', declaredUpstreams: [], attestedModels: [], disclosures: [ZDR],
    });
    expect([openLogic, privateLogic, privateLogicTransformed, agent].map((v) => {
      const { executionMode, outputDisposition } = formatBadgeForUi(v).technicalProof;
      return [executionMode, outputDisposition];
    })).toEqual([
      ['mode_a_open_logic', 'verbatim_handle'],
      ['mode_b_private_verbatim', 'verbatim_handle'],
      ['mode_b_private_verbatim', 'host_audited_transform'],
      ['mode_b_private_transformed', 'wasm_synthesized'],
    ]);
    for (const v of [none, hardwareOnly]) {
      expect(formatBadgeForUi(v).technicalProof).toEqual({
        tier: v.tier, privacyScope: 'integrity_only', declaredUpstreams: [], attestedModels: [], disclosures: v.disclosures,
      });
    }
  });

  it('from receipt and session', () => {
    const withCalls = privateReceipt({
      outputDisposition: 'host_audited_transform', hostTransformId: 'pii-redact-v1',
      upstreamCalls: [
        call({}, { httpStatus: 503, servedModel: 'refused' }), call({}, { servedModel: '' }), call(), call({}, { upstreamId: 'openai' }),
      ],
    });
    const session = {
      executionMode: 'mode_a_open_reseller', wasmModuleHash: 'cc'.repeat(32), workloadId: 'dd'.repeat(32), allowedUpstreams: ['anthropic', 'vertex', 'vertex'],
    } as EnclaveSession;
    const proof = formatBadgeForUi(privateLogicTransformed, service({ receipt: withCalls })).technicalProof;
    expect(proof).toEqual({
      tier: 'te_verified_private_logic', privacyScope: 'node_confidential', executionMode: 'mode_b_private_verbatim',
      outputDisposition: 'host_audited_transform', hostTransformId: 'pii-redact-v1', wasmSha256: 'aa'.repeat(32), workloadId: 'bb'.repeat(32),
      declaredUpstreams: ['anthropic', 'openai'], attestedModels: [OPUS], disclosures: privateLogicTransformed.disclosures,
    });
    // The receipt describes the request, so it wins; only the session knows every allowed upstream.
    expect(formatBadgeForUi(privateLogicTransformed, service({ receipt: withCalls, session })).technicalProof)
      .toEqual({ ...proof, declaredUpstreams: ['anthropic', 'vertex'] });
    expect(formatBadgeForUi(reseller, { session }).technicalProof).toMatchObject({
      executionMode: 'mode_a_open_reseller', wasmSha256: 'cc'.repeat(32), workloadId: 'dd'.repeat(32), declaredUpstreams: ['anthropic', 'vertex'],
    });
  });

  it('shares no mutable state with the verdict or with other badges', () => {
    const before = structuredClone(none);
    const ui = formatBadgeForUi(none);
    ui.bullets[0]!.detail = 'changed';
    ui.technicalProof.disclosures.push(HISTORY);
    expect(none).toEqual(before);
    expect(formatBadgeForUi(none).bullets[0]!.detail).not.toBe('changed');
  });
});

const JARGON = /\b(TEE|TDX|MRTD|RTMR\d?|Wasm|SPKI|SCTs?|JCS|secp256k1|AEAD|hash(es)?|quotes?|cryptograph\w*|keccak\w*|SHA-?\d+|enclave|attest\w*)\b|mode_[ab]_|te_/i;
const LABELS = { modelLabel: 'Claude Opus 4.6', upstreamLabel: 'Anthropic', serviceName: 'Returns Desk' };

describe('plain English', () => {
  const verdicts = [
    reseller, privateReseller, consumer, plaintext, openLogic, privateLogic, privateLogicTransformed, agent, agentWithTools, hardwareOnly, none,
    { ...agent, privacyScope: 'e2e_tee_confidential' as const },
    { ...agentWithTools, disclosures: [...agentWithTools.disclosures, HISTORY] },
  ];
  const everyCase = verdicts.flatMap((v) => (['model', 'service'] as const).flatMap((offeringKind) =>
    [{}, LABELS].map((extra) => [v, { offeringKind, promptAugmented: false, ...extra }] as const)));

  it('a visible badge has exactly three lines; no text contains protocol terms', () => {
    const kinds = new Set<string>();
    for (const [v, opts] of everyCase) {
      const ui = formatBadgeForUi(v, opts);
      kinds.add(ui.kind);
      if (ui.kind !== 'none') expect(ui.bullets).toHaveLength(3);
      const states = (['sealed_only', 'private_only'] as const).map((policy) => evaluateRoutingPolicy(policy, v, opts).emptyState);
      expect(JSON.stringify([ui.headline, ui.subtitle, ui.bullets, states.map((s) => [s?.title, s?.body, s?.actions.map((a) => a.label)])]))
        .not.toMatch(JARGON);
    }
    expect([...kinds].sort()).toEqual(['none', 'private', 'sealed']);
  });

  it('the chip shows one of two badges or nothing', () => {
    expect([privateReseller, reseller, none].map((v) => formatUiBadgeChip(formatBadgeForUi(v)))).toEqual(['🔒 Private', '🛡️ Sealed', null]);
  });
});

describe('routing policy', () => {
  const actionIds = (policy: UiRoutingPolicy, v: TeeBadgeVerdict, opts?: FormatBadgeForUiOptions) =>
    evaluateRoutingPolicy(policy, v, opts).emptyState?.actions.map((a) => a.id);
  const NAMED: FormatBadgeForUiOptions = { modelLabel: 'Claude Opus 4.6', upstreamLabel: 'Anthropic' };

  it('auto allows everything and only reports the badge', () => {
    for (const v of [privateReseller, reseller, consumer, plaintext, hardwareOnly, none, privateLogic]) {
      expect(evaluateRoutingPolicy('auto', v)).toEqual({ allowed: true, badge: formatBadgeForUi(v) });
    }
  });

  it.each<[UiRoutingPolicy, string, TeeBadgeVerdict]>([
    ['sealed_only', 'Private', privateReseller], ['sealed_only', 'Sealed', reseller], ['sealed_only', 'Sealed consumer', consumer],
    ['private_only', 'Private', privateReseller],
  ])('%s allows a %s seller', (policy, _what, v) => {
    expect(evaluateRoutingPolicy(policy, v)).toEqual({ allowed: true, badge: formatBadgeForUi(v) });
  });

  it.each<[string, TeeBadgeVerdict]>([
    ['unverified', none], ['tee_hardware_only', hardwareOnly], ['host_os_plaintext_transport', plaintext], [MASQUERADE, privateLogic],
  ])('sealed_only and private_only block %s', (reason, v) => {
    expect(evaluateRoutingPolicy('sealed_only', v)).toMatchObject({ allowed: false, blockedReason: reason });
    expect(actionIds('sealed_only', v)).toEqual(['use_auto']);
    expect(evaluateRoutingPolicy('private_only', v)).toMatchObject({ allowed: false, blockedReason: reason });
    expect(actionIds('private_only', v)).toEqual(['browse_private_models', 'use_auto']);
  });

  it('sealed_only explains why custom logic cannot fill a plain model request', () => {
    const { emptyState } = evaluateRoutingPolicy('sealed_only', privateLogic, NAMED);
    expect(emptyState!.body).toContain('A seller with custom logic cannot stand in for a plain model in Sealed-only mode.');
    expect(evaluateRoutingPolicy('sealed_only', privateLogic, service()).allowed).toBe(true);
  });

  it('private_only offers Sealed when that is the most a model can have', () => {
    const decision = evaluateRoutingPolicy('private_only', reseller, NAMED);
    expect(decision).toMatchObject({
      allowed: false, blockedReason: 'private_hardware_required_sealed_available', badge: SEALED,
      emptyState: {
        title: "Claude Opus 4.6 isn't available in Private mode",
        actions: [
          { id: 'switch_to_sealed', label: 'Switch to Sealed for this model' },
          { id: 'browse_private_models', label: 'Browse Private models' },
        ],
      },
    });
    expect(decision.emptyState!.body).toMatch(/Anthropic's servers.*Sealed is the highest protection available/);
    expect(decision.emptyState!.body).not.toContain('history');
    expect(evaluateRoutingPolicy('private_only', consumer, NAMED).emptyState!.body).toContain('may keep a history');
    expect(evaluateRoutingPolicy('private_only', agentWithTools, service()).emptyState).toMatchObject({
      title: "This service isn't available in Private mode",
      body: expect.stringContaining('external tools'),
      actions: [{ id: 'switch_to_sealed', label: 'Switch to Sealed' }, { id: 'browse_private_models' }],
    });
  });

  it.each(['', 'private', 'AUTO', undefined])('blocks the unknown policy %o, even for a Private seller', (policy) => {
    expect(evaluateRoutingPolicy(policy as UiRoutingPolicy, privateReseller)).toEqual({
      allowed: false, badge: formatBadgeForUi(privateReseller), blockedReason: 'invalid_routing_policy',
    });
  });
});

// ---------------------------------------------------------------------------
// Real deliveries: compiled guests, TLS 1.3, receipts and Algorithm B
// ---------------------------------------------------------------------------

describe('on real buyer outcomes', () => {
  let cluster: MockUpstreamCluster;
  let world: PocWorld;
  beforeAll(async () => {
    cluster = await MockUpstreamCluster.start();
    world = createWorld(cluster.trustBundle, cluster.connectTargets(), cluster.oauthConnectTargets());
  }, 30_000);
  afterAll(() => cluster?.stop());
  beforeEach(() => {
    for (const server of [cluster.anthropic, cluster.openai, cluster.cloudIam, cluster.consumerOAuth, cluster.oauthTokenServer]) server.reset();
  });

  const ANSWER = 'Returns are accepted within 30 days of delivery, also for damaged goods. '.repeat(6);
  const messages = [{ role: 'user', content: 'Can I return it?' }];
  const connect = async (spec: EnclaveSpec) => BuyerClient.connect(world, (await launchEnclave(world, spec)).runtime);
  const resellerSpec = (extra: Partial<EnclaveSpec> = {}): EnclaveSpec =>
    ({ mode: 'mode_a_open_reseller', wasm: guestWasm('mode_a_reseller'), ...extra });
  const oauthSpec = (upstreamId: string): EnclaveSpec => resellerSpec({
    policy: { allowedUpstreams: [upstreamId] },
    upstreamCredentials: { [upstreamId]: { kind: 'oauth2_bearer', ...cluster.oauthTokenServer.issue() } },
  });
  async function deliver(spec: EnclaveSpec, request: Partial<Parameters<BuyerClient['send']>[0]> = {}) {
    const buyer = await connect(spec);
    const out = await buyer.send({ body: { model: OPUS, max_tokens: 500, messages }, ...request });
    expect(out.verification.failureReason).toBeUndefined();
    const evidence = { receipt: out.verification.verifiedReceipt!, session: buyer.session };
    return { out, evidence };
  }
  const policies = ({ badge }: BuyerOutcome, opts: FormatBadgeForUiOptions) =>
    (['auto', 'sealed_only', 'private_only'] as const).map((policy) => evaluateRoutingPolicy(policy, badge, opts).allowed);

  it('reseller: Sealed as a plain model', async () => {
    const { out, evidence } = await deliver(resellerSpec());
    const ui = formatBadgeForUi(out.badge, evidence);
    expect(ui).toMatchObject(SEALED);
    expect(labels(ui)).toEqual(['Genuine model', 'Provider isolated', 'Lab terms apply']);
    expect(ui.technicalProof).toEqual({
      tier: 'te_verified_reseller', privacyScope: 'node_confidential', executionMode: 'mode_a_open_reseller',
      outputDisposition: 'verbatim_upstream_passthrough', wasmSha256: evidence.session.wasmModuleHash, workloadId: evidence.session.workloadId,
      declaredUpstreams: ['anthropic'], attestedModels: [OPUS], disclosures: [ZDR],
    });
    expect(policies(out, evidence)).toEqual([true, true, false]);
    expect(evaluateRoutingPolicy('private_only', out.badge, evidence).blockedReason).toBe('private_hardware_required_sealed_available');
  });

  it('reseller without E2E: no badge', async () => {
    const { out, evidence } = await deliver(resellerSpec(), { e2e: false });
    expect(formatBadgeForUi(out.badge, evidence)).toMatchObject(hidden('host_os_plaintext_transport'));
    expect(policies(out, evidence)).toEqual([true, false, false]);
  });

  it('reseller whose upstream swapped the model: no badge', async () => {
    cluster.anthropic.enqueue({ model: 'claude-haiku-4-5' });
    const buyer = await connect(resellerSpec());
    const out = await buyer.send({ body: { model: OPUS, max_tokens: 500, messages } });
    expect(out.verification.ok).toBe(false);
    expect(formatBadgeForUi(out.badge)).toMatchObject(hidden('unverified'));
    expect(policies(out, {})).toEqual([true, false, false]);
  });

  const routerSpec: EnclaveSpec = {
    mode: 'mode_a_open_logic', wasm: guestWasm('mode_a_router'), policy: { allowedUpstreams: ['anthropic', 'openai'] },
  };
  it('failover router: Sealed as a plain model, but only with the receipt', async () => {
    cluster.anthropic.enqueue({ errorStatus: 503 });
    const { out, evidence } = await deliver(routerSpec, {
      path: '/v1/chat/completions', body: { model: FRONTIER_SERVICE, max_tokens: 300, messages },
    });
    const ui = formatBadgeForUi(out.badge, evidence);
    expect(ui).toMatchObject(SEALED);
    expect(ui.technicalProof).toMatchObject({ declaredUpstreams: ['anthropic', 'openai'], attestedModels: [FRONTIER_FALLBACK_MODEL] });
    expect(formatBadgeForUi(out.badge)).toMatchObject(hidden(MASQUERADE));
    expect(policies(out, evidence)).toEqual([true, true, false]);
  });

  it('failover router that had to translate the request to another API: a service, not a plain model', async () => {
    cluster.anthropic.enqueue({ errorStatus: 503 });
    const { out, evidence } = await deliver(routerSpec, { body: { model: FRONTIER_SERVICE, max_tokens: 300, messages } });
    expect(evidence.receipt.upstreamCalls[1]!.promptBinding).toMatchObject({ envelopeMode: 'PASS_THROUGH_EXACT', exactPassthrough: false });
    expect(formatBadgeForUi(out.badge, evidence)).toMatchObject(hidden(MASQUERADE));
    expect(formatBadgeForUi(out.badge, service(evidence))).toMatchObject(SEALED);
  });

  it.each<[string, EnclaveSpec, string]>([
    ['verbatim', { mode: 'mode_b_private_verbatim', wasm: guestWasm('mode_b_private_agent'), sealedAssets: { 0: 'private kb' } }, 'Output untouched'],
    ['pii-redact-v1', { mode: 'mode_b_private_verbatim', wasm: guestWasm('mode_b_host_transform'), sealedAssets: { 0: 'private kb', 1: '2' } }, 'PII-redacted'],
    ['wasm_synthesized', { mode: 'mode_b_private_transformed', wasm: guestWasm('mode_b_private_synth') }, 'Custom-formatted output'],
  ])('private logic, %s: Sealed as a service, nothing as a plain model', async (_what, spec, output) => {
    cluster.anthropic.enqueue({ textChunks: [`${ANSWER}Mail jane.doe@example.com.`], usage: { outputTokens: 110 } });
    const { out, evidence } = await deliver(spec);
    const ui = formatBadgeForUi(out.badge, service(evidence));
    expect(ui).toMatchObject(SEALED);
    expect(labels(ui)).toEqual(['Custom logic', output, 'Lab terms apply']);
    expect(policies(out, service(evidence))).toEqual([true, true, false]);

    expect(formatBadgeForUi(out.badge, evidence)).toMatchObject(hidden(MASQUERADE));
    expect(policies(out, evidence)).toEqual([true, false, false]);
  });

  it('cloud IAM: the same badge as an API key', async () => {
    const { out, evidence } = await deliver(oauthSpec(CLOUD_IAM_UPSTREAM_ID));
    const ui = formatBadgeForUi(out.badge, evidence);
    expect(ui).toMatchObject(SEALED);
    expect(labels(ui)).toEqual(['Genuine model', 'Provider isolated', 'Lab terms apply']);
  });

  it('consumer OAuth: Sealed, not private', async () => {
    const { out, evidence } = await deliver(oauthSpec(CONSUMER_OAUTH_UPSTREAM_ID));
    const ui = formatBadgeForUi(out.badge, evidence);
    expect(ui).toMatchObject(SEALED);
    expect(bullet(ui, 'Not private')!.detail).toContain("Prompts may appear in the provider's account history");
    expect(policies(out, evidence)).toEqual([true, true, false]);
  });
});
