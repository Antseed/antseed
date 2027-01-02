/**
 * Buyer-facing badge and routing policy (SPEC section 7.5).
 *
 * The one place where a `TeeBadgeVerdict` becomes words and an icon. Nothing
 * here verifies anything: it can only show less than the verdict proves, never
 * more. All visible text is plain English; protocol fields go to `technicalProof`.
 */
import {
  MODE_CAPABILITIES,
  type BadgeDisclosure,
  type EnclaveSession,
  type ExecutionMode,
  type Hex32,
  type HostTransformId,
  type OutputDisposition,
  type PrivacyScope,
  type TeeBadgeTier,
  type TeeBadgeVerdict,
  type TeeExecutionReceiptV1,
} from '../types.js';

export type UiBadgeKind = 'private' | 'sealed' | 'none';
/** `model`: sold under a model's name, so it must be that model, untouched. `service`: sold under its own name. */
export type OfferingKind = 'model' | 'service';
export type UiBadgeBulletTone = 'verified' | 'info' | 'warning';
export type UiBadgeBullet = { tone: UiBadgeBulletTone; label: string; detail: string };

export type UiBadgeSuppressionReason =
  | 'unverified'
  | 'tee_hardware_only'
  | 'host_os_plaintext_transport'
  | 'custom_logic_not_allowed_for_plain_model';

export interface UiTechnicalProof {
  tier: TeeBadgeTier;
  privacyScope: PrivacyScope;
  executionMode?: ExecutionMode;
  outputDisposition?: OutputDisposition;
  hostTransformId?: HostTransformId;
  wasmSha256?: Hex32;
  workloadId?: Hex32;
  declaredUpstreams: string[];
  attestedModels: string[];
  disclosures: BadgeDisclosure[];
}

export interface FormatBadgeForUiOptions {
  /** Default: `model`, the stricter rule. */
  offeringKind?: OfferingKind;
  modelLabel?: string;
  upstreamLabel?: string;
  serviceName?: string;
  /**
   * The receipt this verdict was made from, after Algorithm B accepted it
   * (`ReceiptVerificationResult.verifiedReceipt`). It is not verified again here.
   */
  receipt?: TeeExecutionReceiptV1;
  /** The verified session, for `technicalProof`. */
  session?: EnclaveSession;
  /** Whether anything was added to the prompt, for `te_verified_open_logic` without a receipt. Unknown counts as yes. */
  promptAugmented?: boolean;
}

export interface UiBadgePresentation {
  kind: UiBadgeKind;
  label: 'Private' | 'Sealed' | null;
  icon: 'lock' | 'shield' | null;
  headline: string;
  subtitle: string;
  /** Exactly 3 for a visible badge. */
  bullets: UiBadgeBullet[];
  /** Why no badge is shown; only set when `kind` is `none`. */
  reason?: UiBadgeSuppressionReason;
  technicalProof: UiTechnicalProof;
}

export type UiRoutingPolicy = 'auto' | 'sealed_only' | 'private_only';
export type UiEmptyStateActionId = 'switch_to_sealed' | 'browse_private_models' | 'use_auto';
export type UiEmptyStateAction = { id: UiEmptyStateActionId; label: string };
export type UiRoutingEmptyState = { title: string; body: string; actions: UiEmptyStateAction[] };

export interface UiRoutingDecision {
  allowed: boolean;
  badge: UiBadgePresentation;
  /** Machine-readable; set whenever `allowed` is false. */
  blockedReason?: string;
  emptyState?: UiRoutingEmptyState;
}

// ---------------------------------------------------------------------------
// Which badge
// ---------------------------------------------------------------------------

const VERIFIED_TIERS: readonly TeeBadgeTier[] = [
  'te_verified_reseller', 'te_verified_open_logic', 'te_verified_private_logic', 'te_private_agent_transformed',
];
const VERBATIM: readonly OutputDisposition[] = ['verbatim_upstream_passthrough', 'verbatim_handle'];
/** Any of these means that somebody other than the buyer and the model had a say in the prompt or the answer. */
const CUSTOM_LOGIC_DISCLOSURES: readonly BadgeDisclosure[] = [
  'private_prompt_influence', 'host_audited_transform', 'post_processed_output', 'external_tool_egress',
];

const isOpenTier = (tier: TeeBadgeTier): boolean => tier === 'te_verified_reseller' || tier === 'te_verified_open_logic';

function suppressionReason(verdict: TeeBadgeVerdict, opts: FormatBadgeForUiOptions): UiBadgeSuppressionReason | undefined {
  const { tier, disclosures } = verdict;
  const { receipt } = opts;
  if (tier === 'tee_hw_only') return 'tee_hardware_only';
  // An allowlist, so that a tier added later shows nothing until it is handled here.
  if (!VERIFIED_TIERS.includes(tier)) return 'unverified';
  if (disclosures.includes('host_os_plaintext_transport')) return 'host_os_plaintext_transport';
  if (receipt && (receipt.outputDisposition === 'error_sanitized' || receipt.upstreamCalls.length === 0)) return 'unverified';
  if (opts.offeringKind !== 'service' && !isUntouchedModel(verdict, opts)) return 'custom_logic_not_allowed_for_plain_model';
  if (receipt && !describesSameDelivery(verdict, receipt)) return 'unverified';
  // Every cause of `integrity_only` is disclosed. Without one the verdict contradicts itself.
  if (
    verdict.privacyScope === 'integrity_only' && !disclosures.includes('oauth_account_history_not_prevented')
    && !disclosures.includes('external_tool_egress')
  ) return 'unverified';
  return undefined;
}

/** A caller could pair a verdict with the receipt of another request. */
function describesSameDelivery(verdict: TeeBadgeVerdict, receipt: TeeExecutionReceiptV1): boolean {
  const expectedTier = receipt.executionMode === 'mode_b_private_verbatim' && receipt.egressClass === 'external_tools'
    ? 'te_private_agent_transformed'
    : MODE_CAPABILITIES[receipt.executionMode].badgeTier;
  return expectedTier === verdict.tier
    && VERBATIM.includes(receipt.outputDisposition) === verdict.deliveredBytesVerbatim
    && (receipt.outputDisposition === 'host_audited_transform') === verdict.hostTransformVerified;
}

/** Whether the model got exactly the buyer's prompt and the buyer got exactly the model's answer. */
function isUntouchedModel(verdict: TeeBadgeVerdict, { receipt, promptAugmented }: FormatBadgeForUiOptions): boolean {
  if (
    !isOpenTier(verdict.tier) || !verdict.deliveredBytesVerbatim || verdict.hostTransformVerified || promptAugmented === true
    || verdict.disclosures.some((d) => CUSTOM_LOGIC_DISCLOSURES.includes(d))
  ) return false;
  // Open logic may add to the prompt, and the verdict alone does not say whether it did.
  if (!receipt) return verdict.tier === 'te_verified_reseller' || promptAugmented === false;
  if (receipt.executionMode.startsWith('mode_b_') || !VERBATIM.includes(receipt.outputDisposition)) return false;
  const delivered = receipt.verbatimCallIndex !== undefined
    ? receipt.upstreamCalls[receipt.verbatimCallIndex]
    : receipt.upstreamCalls.find((c) => c.httpStatus === 200 && c.streamCompletedCleanly);
  if (!delivered) return false;
  const { envelopeMode, exactPassthrough, buyerPayloadExactMatch, injectedBytesBucket, paramsDowngraded } = delivered.promptBinding;
  return envelopeMode === 'PASS_THROUGH_EXACT' && exactPassthrough && buyerPayloadExactMatch
    && injectedBytesBucket === '0' && !paramsDowngraded;
}

// ---------------------------------------------------------------------------
// What it says
// ---------------------------------------------------------------------------

type Copy = Pick<UiBadgePresentation, 'headline' | 'subtitle' | 'bullets'>;

const SUPPRESSED_COPY: Readonly<Record<UiBadgeSuppressionReason, Copy>> = {
  unverified: {
    headline: 'Not verified',
    subtitle: 'We could not confirm how this seller handles your request.',
    bullets: [
      { tone: 'warning', label: 'No proof', detail: 'The seller sent no valid proof for this request, or a check failed.' },
      { tone: 'info', label: 'What this means', detail: 'Assume that the seller can read and change your messages.' },
    ],
  },
  tee_hardware_only: {
    headline: 'Secure hardware only',
    subtitle: 'The seller uses genuine secure hardware, but the software running on it is not confirmed.',
    bullets: [
      { tone: 'info', label: 'Hardware found', detail: 'The seller runs on genuine secure hardware.' },
      { tone: 'warning', label: 'Request not proven', detail: 'That alone does not show who can read your messages or which model answers.' },
    ],
  },
  host_os_plaintext_transport: {
    headline: 'Connection not private',
    subtitle: 'Your messages were not encrypted all the way into the sealed environment.',
    bullets: [
      { tone: 'warning', label: 'Readable on the way', detail: "The seller's server could read this request and its reply." },
      { tone: 'info', label: 'How to fix it', detail: 'Use an encrypted connection to this seller to get a badge.' },
    ],
  },
  custom_logic_not_allowed_for_plain_model: {
    headline: 'Not the plain model',
    subtitle: 'This seller is listed as a plain model, but we could not confirm that your prompt and the reply stay untouched.',
    bullets: [
      { tone: 'warning', label: 'Custom logic', detail: 'The seller may add to your prompt, use other tools or change the reply.' },
      { tone: 'info', label: 'Why no badge', detail: 'A plain model must be delivered untouched. Custom logic has to be offered as a named service.' },
    ],
  },
};

const HISTORY_DETAIL = "Prompts may appear in the provider's account history.";
const TOOLS_DETAIL = 'This service may send data to declared external tools outside the model provider.';

const keepsHistory = (verdict: TeeBadgeVerdict): boolean => verdict.disclosures.includes('oauth_account_history_not_prevented');
const usesTools = (verdict: TeeBadgeVerdict): boolean => verdict.disclosures.includes('external_tool_egress');

function modelCopy(verdict: TeeBadgeVerdict, kind: 'private' | 'sealed', opts: FormatBadgeForUiOptions): Copy {
  const model = opts.modelLabel ?? 'this model';
  if (kind === 'private') {
    return {
      headline: 'Only you and the model can read your messages',
      subtitle: `Your messages to ${model} stay encrypted until they reach the protected hardware that runs it.`,
      bullets: [
        { tone: 'verified', label: 'Genuine model', detail: `Your prompt reaches ${model} untouched, and you get its reply untouched.` },
        {
          tone: 'verified', label: 'End-to-end private',
          detail: 'Encrypted directly into verified confidential hardware. Neither the provider nor the host can read your prompts.',
        },
        { tone: 'verified', label: 'Confidential hardware', detail: 'The model itself runs inside verified confidential hardware.' },
      ],
    };
  }
  const genuine: UiBadgeBullet = {
    tone: 'verified', label: 'Genuine model',
    detail: `Served directly from ${opts.upstreamLabel ?? 'the model lab'}, with your prompt and the reply untouched.`,
  };
  if (keepsHistory(verdict)) {
    return {
      headline: 'Genuine model, protected from tampering',
      subtitle: `You get the real reply from ${model}, but your prompts are not private.`,
      bullets: [
        genuine,
        {
          tone: 'verified', label: 'Tamper-proof delivery',
          detail: 'Runs in a sealed environment that prevents silent model swaps and altered replies.',
        },
        { tone: 'info', label: 'Not private', detail: HISTORY_DETAIL },
      ],
    };
  }
  return {
    headline: 'The provider cannot read or change your messages',
    subtitle: `Your messages go through a sealed environment straight to ${opts.upstreamLabel ?? 'the model lab'}.`,
    bullets: [
      genuine,
      {
        tone: 'verified', label: 'Provider isolated',
        detail: 'Encrypted into a sealed environment, so the provider cannot read or alter your prompt or the reply.',
      },
      {
        tone: 'info', label: 'Lab terms apply',
        detail: `Your prompt goes directly to ${opts.upstreamLabel ?? 'the model lab'} under their API terms.`,
      },
    ],
  };
}

/** Only for the verified tiers, so `none` and `tee_hw_only` never get here. */
function customLogicBullet(tier: TeeBadgeTier): UiBadgeBullet {
  const label = 'Custom logic';
  switch (tier) {
    case 'te_verified_reseller':
      return { tone: 'verified', label, detail: 'Audited open code passes your request to the model without changing it.' };
    case 'te_verified_open_logic':
      return { tone: 'verified', label, detail: 'Audited open code prepares your request before it calls the model.' };
    case 'te_verified_private_logic':
      return {
        tone: 'info', label,
        detail: "The provider's private code may add instructions or context before it calls the model. Your own words stay as you wrote them.",
      };
    default:
      return { tone: 'info', label, detail: "The provider's private code prepares your request and decides what the model sees." };
  }
}

const TRANSFORM_COPY: Readonly<Record<HostTransformId, Omit<UiBadgeBullet, 'tone'>>> = {
  'pii-redact-v1': {
    label: 'PII-redacted', detail: "An audited built-in step redacts personal data it finds in the model's answer. The rest is unchanged.",
  },
  'envelope-wrap-v1': {
    label: 'Envelope-wrapped', detail: "An audited built-in step wrapped the model's answer with extra details. The answer itself is unchanged.",
  },
};

function outputBullet(verdict: TeeBadgeVerdict, transformId: HostTransformId | undefined): UiBadgeBullet {
  if (verdict.deliveredBytesVerbatim) {
    return { tone: 'verified', label: 'Output untouched', detail: "The model's response is delivered to you untouched." };
  }
  if (verdict.hostTransformVerified) {
    return {
      tone: 'info',
      ...(transformId ? TRANSFORM_COPY[transformId] : {
        label: 'PII-redacted / envelope-wrapped',
        detail: "An audited built-in step processed the model's answer, by redacting personal data or adding extra details.",
      }),
    };
  }
  return {
    tone: 'warning', label: 'Custom-formatted output', detail: "The service formats or rewrites the model's answer before returning it.",
  };
}

function serviceBoundaryBullet(verdict: TeeBadgeVerdict, upstream: string): UiBadgeBullet {
  if (verdict.privacyScope === 'e2e_tee_confidential') {
    return {
      tone: 'verified', label: 'End-to-end private',
      detail: 'Encrypted directly into verified confidential hardware, where the model runs too. Neither the provider nor the host can read your prompts.',
    };
  }
  if (keepsHistory(verdict)) {
    // Only one bullet is left for the boundary, and hiding the tools would overclaim.
    return { tone: 'info', label: 'Not private', detail: usesTools(verdict) ? `${HISTORY_DETAIL} ${TOOLS_DETAIL}` : HISTORY_DETAIL };
  }
  if (usesTools(verdict)) return { tone: 'warning', label: 'External tools', detail: TOOLS_DETAIL };
  return {
    tone: 'info', label: 'Lab terms apply',
    detail: `The provider's server cannot inspect your traffic. ${upperFirst(upstream)} receives the call under their API terms.`,
  };
}

function serviceCopy(verdict: TeeBadgeVerdict, kind: 'private' | 'sealed', opts: FormatBadgeForUiOptions): Copy {
  const service = upperFirst(opts.serviceName ?? 'this service');
  const headline = kind === 'private'
    ? 'A custom service that keeps your messages private'
    : 'A custom service in a sealed environment';
  const subtitle = kind === 'private'
    ? `${service} and the model behind it both run inside verified confidential hardware.`
    : `${service} adds its own logic around the model.`;
  return {
    headline,
    subtitle,
    bullets: [
      customLogicBullet(verdict.tier),
      outputBullet(verdict, opts.receipt?.hostTransformId),
      serviceBoundaryBullet(verdict, opts.upstreamLabel ?? 'the model lab'),
    ],
  };
}

const upperFirst = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

// ---------------------------------------------------------------------------
// Technical proof
// ---------------------------------------------------------------------------

const EXECUTION_MODES = Object.keys(MODE_CAPABILITIES) as ExecutionMode[];

function inferExecutionModeFromTier(tier: TeeBadgeTier): ExecutionMode | undefined {
  return EXECUTION_MODES.find((mode) => MODE_CAPABILITIES[mode].badgeTier === tier);
}

function inferDispositionFromVerdict(verdict: TeeBadgeVerdict): OutputDisposition | undefined {
  if (!VERIFIED_TIERS.includes(verdict.tier)) return undefined;
  if (verdict.deliveredBytesVerbatim) {
    return verdict.tier === 'te_verified_reseller' ? 'verbatim_upstream_passthrough' : 'verbatim_handle';
  }
  return verdict.hostTransformVerified ? 'host_audited_transform' : 'wasm_synthesized';
}

function technicalProof(verdict: TeeBadgeVerdict, { receipt, session }: FormatBadgeForUiOptions): UiTechnicalProof {
  const calls = receipt?.upstreamCalls ?? [];
  const executionMode = receipt?.executionMode ?? session?.executionMode ?? inferExecutionModeFromTier(verdict.tier);
  const outputDisposition = receipt?.outputDisposition ?? inferDispositionFromVerdict(verdict);
  const hostTransformId = receipt?.hostTransformId;
  const wasmSha256 = receipt?.wasmModuleHash ?? session?.wasmModuleHash;
  const workloadId = receipt?.workloadId ?? session?.workloadId;
  return {
    tier: verdict.tier,
    privacyScope: verdict.privacyScope,
    ...(executionMode ? { executionMode } : {}),
    ...(outputDisposition ? { outputDisposition } : {}),
    ...(hostTransformId ? { hostTransformId } : {}),
    ...(wasmSha256 ? { wasmSha256 } : {}),
    ...(workloadId ? { workloadId } : {}),
    declaredUpstreams: [...new Set(session?.allowedUpstreams ?? calls.map((c) => c.upstreamId))],
    attestedModels: [...new Set(calls.filter((c) => c.httpStatus === 200 && c.servedModel).map((c) => c.servedModel))],
    disclosures: [...verdict.disclosures],
  };
}

// ---------------------------------------------------------------------------
// Public functions
// ---------------------------------------------------------------------------

export function formatBadgeForUi(verdict: TeeBadgeVerdict, opts: FormatBadgeForUiOptions = {}): UiBadgePresentation {
  const proof = technicalProof(verdict, opts);
  const reason = suppressionReason(verdict, opts);
  if (reason) {
    return { kind: 'none', label: null, icon: null, ...structuredClone(SUPPRESSED_COPY[reason]), reason, technicalProof: proof };
  }
  const kind = verdict.privacyScope === 'e2e_tee_confidential' ? 'private' : 'sealed';
  const copy = opts.offeringKind === 'service' ? serviceCopy(verdict, kind, opts) : modelCopy(verdict, kind, opts);
  return kind === 'private'
    ? { kind, label: 'Private', icon: 'lock', ...copy, technicalProof: proof }
    : { kind, label: 'Sealed', icon: 'shield', ...copy, technicalProof: proof };
}

export type UiBadgeChip = '🔒 Private' | '🛡️ Sealed';

/** The badge as text, or null where no badge may be shown. */
export function formatUiBadgeChip(badge: Pick<UiBadgePresentation, 'kind' | 'label' | 'icon'>): UiBadgeChip | null {
  if (badge.kind === 'private') return '🔒 Private';
  return badge.kind === 'sealed' ? '🛡️ Sealed' : null;
}

const USE_AUTO: UiEmptyStateAction = { id: 'use_auto', label: 'Use Auto routing' };
const BROWSE_PRIVATE: UiEmptyStateAction = { id: 'browse_private_models', label: 'Browse Private models' };

/**
 * Whether the buyer's policy accepts this seller. `auto` accepts every seller,
 * also one without a badge; it does not replace the pre-send gate.
 */
export function evaluateRoutingPolicy(
  policy: UiRoutingPolicy, verdict: TeeBadgeVerdict, opts: FormatBadgeForUiOptions = {},
): UiRoutingDecision {
  const badge = formatBadgeForUi(verdict, opts);
  switch (policy) {
    case 'auto':
      return { allowed: true, badge };
    case 'sealed_only':
      if (badge.kind !== 'none') return { allowed: true, badge };
      return {
        allowed: false, badge, blockedReason: badge.reason ?? 'sealed_badge_required',
        emptyState: noBadgeEmptyState(badge, opts, 'Sealed', [{ ...USE_AUTO }]),
      };
    case 'private_only':
      if (badge.kind === 'private') return { allowed: true, badge };
      if (badge.kind === 'sealed') {
        return {
          allowed: false, badge, blockedReason: 'private_hardware_required_sealed_available',
          emptyState: sealedAvailableEmptyState(verdict, opts),
        };
      }
      return {
        allowed: false, badge, blockedReason: badge.reason ?? 'private_badge_required',
        emptyState: noBadgeEmptyState(badge, opts, 'Private', [{ ...BROWSE_PRIVATE }, { ...USE_AUTO }]),
      };
    default:
      // A stored setting may hold anything.
      return { allowed: false, badge, blockedReason: 'invalid_routing_policy' };
  }
}

function subjectOf(opts: FormatBadgeForUiOptions): string {
  return opts.offeringKind === 'service'
    ? opts.serviceName ?? opts.modelLabel ?? 'This service'
    : opts.modelLabel ?? 'This model';
}

function noBadgeEmptyState(
  badge: UiBadgePresentation, opts: FormatBadgeForUiOptions, mode: 'Sealed' | 'Private', actions: UiEmptyStateAction[],
): UiRoutingEmptyState {
  const subject = subjectOf(opts);
  const body = badge.reason === 'custom_logic_not_allowed_for_plain_model'
    ? `You asked for ${opts.modelLabel ?? 'a plain model'}, but we could not confirm that this seller leaves your prompt and the reply untouched. `
      + `A seller with custom logic cannot stand in for a plain model in ${mode}-only mode.`
    : `${badge.subtitle} ${mode}-only mode skips sellers without this protection.`;
  return { title: `${subject} isn't available from this seller in ${mode} mode`, body, actions };
}

function sealedAvailableEmptyState(verdict: TeeBadgeVerdict, opts: FormatBadgeForUiOptions): UiRoutingEmptyState {
  const subject = subjectOf(opts);
  const isService = opts.offeringKind === 'service';
  const servers = opts.upstreamLabel ? `${opts.upstreamLabel}'s servers` : "the model lab's servers";
  const sentences = [
    `${subject} ${isService ? 'uses a model that runs' : 'runs'} on ${servers}, not on end-to-end private hardware, `
      + 'so 🛡️ Sealed is the highest protection available for it.',
    ...(keepsHistory(verdict) ? ['This seller also uses an account that may keep a history of your prompts.'] : []),
    ...(usesTools(verdict) ? ['It may also send data to external tools.'] : []),
  ];
  return {
    title: `${subject} isn't available in Private mode`,
    body: sentences.join(' '),
    actions: [
      { id: 'switch_to_sealed', label: isService ? 'Switch to Sealed' : 'Switch to Sealed for this model' },
      { ...BROWSE_PRIVATE },
    ],
  };
}
