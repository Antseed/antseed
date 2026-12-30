/** Deterministic, fail-closed badge rules (SPEC section 7.4). */
import {
  MODE_CAPABILITIES,
  claimPassed,
  resolveUpstreamAuthPolicy,
  type BadgeDisclosure,
  type OutputDisposition,
  type PrivacyScope,
  type SessionClaimId,
  type TeeBadgeTier,
  type TeeBadgeVerdict,
  type TeeExecutionReceiptV1,
  type UpstreamCallProvenanceV1,
} from '../types.js';
import type { ReceiptVerificationResult } from './receipt-verifier.js';
import type { SessionVerificationResult } from './session-verifier.js';

export interface EvaluateTeeBadgeOptions {
  /** Algorithm A's result. */
  session: SessionVerificationResult;
  /** Algorithm B's result for the request being judged. */
  receipt?: ReceiptVerificationResult;
  /** False only for sellers that never offered receipts, or before the first request. */
  receiptExpected: boolean;
  /** Why the session may no longer be used (`sessionTrustViolation`), if so. */
  sessionViolation?: string | undefined;
  /** The upstream provider's own TEE evidence passed as well. */
  downstreamE2ePassed?: boolean;
}

const CLAIM_SUMMARIES: Readonly<Record<TeeBadgeTier, string>> = {
  none: 'Not verified. Nothing about this seller\'s execution, upstream or privacy is proven.',
  tee_hw_only:
    'Hardware only: a genuine TEE quote is bound to this seller. The software in it, the upstream and the model are not verified.',
  te_verified_reseller:
    'TE · Verified Reseller: an audited open module sent your prompt and parameters unchanged to the pinned upstream and returned its response byte for byte.',
  te_verified_open_logic:
    'TE · Verified Open Logic: an audited open module produced this response, and every upstream call it made is attested.',
  te_verified_private_logic:
    'TE · Verified Private Logic: private code chose what to add before your prompt, but could not read or write the response, which comes from the attested upstream.',
  te_private_agent_transformed:
    'TE · Private Agent: private code decided what the model saw and what you received. The upstream calls are attested; this is not a full verification.',
};

const REVOKED: TeeBadgeVerdict = {
  tier: 'none',
  fullTeVerified: false,
  upstreamSourceVerified: false,
  deliveredBytesVerbatim: false,
  hostTransformVerified: false,
  verbatimUpstreamVerified: false,
  privacyScope: 'integrity_only',
  claimSummary: CLAIM_SUMMARIES.none,
  disclosures: [],
};

export function evaluateTeeBadge(opts: EvaluateTeeBadgeOptions): TeeBadgeVerdict {
  const { session, receipt: verification } = opts;
  if (opts.sessionViolation !== undefined) return structuredClone(REVOKED);
  const receipt = verification?.ok && claimPassed(verification.claims, 'seller-upstream-provenance')
    && isDelivery(verification.verifiedReceipt)
    ? verification.verifiedReceipt
    : undefined;

  // A failed receipt revokes even when none was expected.
  if ((opts.receiptExpected || verification) && !receipt) return structuredClone(REVOKED);

  if (receipt && session.ok && session.session) {
    return verifiedVerdict(receipt, claimPassed(verification!.claims, 'seller-e2e-transport'), opts);
  }
  if (receipt || !isHardwareOnly(session)) return structuredClone(REVOKED);
  return {
    ...structuredClone(REVOKED),
    tier: 'tee_hw_only',
    claimSummary: CLAIM_SUMMARIES.tee_hw_only,
    disclosures: ['host_os_plaintext_transport'],
  };
}

/** Independent of Algorithm B's claims: without an upstream response there is nothing to give a badge for. */
function isDelivery(receipt: TeeExecutionReceiptV1 | undefined): boolean {
  return receipt !== undefined && receipt.outputDisposition !== 'error_sanitized' && receipt.upstreamCalls.length > 0;
}

/**
 * A session that verified but has no receipt yet, or a legacy TDX host: genuine,
 * bound to this seller, and wrong only in that nobody measured its image. Any
 * other failure is evidence against the seller, not missing evidence.
 */
function isHardwareOnly(session: SessionVerificationResult): boolean {
  const passed = (id: SessionClaimId): boolean => claimPassed(session.claims, id);
  const onlyUnmeasured = (id: SessionClaimId): boolean => session.claims.some(
    (c) => c.claim === `antseed-verifier:${id}` && !c.ok && c.detail === 'runtime_image_not_approved',
  );
  return session.quoteBoundToChallenge && passed('seller-node-tee-genuine') && passed('seller-bound')
    && passed('seller-wasm-policy')
    && (session.ok || (onlyUnmeasured('seller-node-measured-runtime') && onlyUnmeasured('seller-enclave-key-bound')));
}

/** Both the receipt and the manifest entry pinned in the session must say so; either one alone can only lower the claim. */
function isStatelessCall(call: UpstreamCallProvenanceV1, session: SessionVerificationResult): boolean {
  const pinned = session.session?.approvedUpstreams.find((u) => u.upstreamId === call.upstreamId);
  const { credentialClass, enforcesStateless } = resolveUpstreamAuthPolicy(pinned ?? { credentialClass: call.credentialClass });
  return enforcesStateless && credentialClass !== 'consumer_oauth' && call.credentialClass !== 'consumer_oauth'
    && call.promptBinding.effectiveParams.storeDisabled === true;
}

const VERBATIM: readonly OutputDisposition[] = ['verbatim_upstream_passthrough', 'verbatim_handle'];

function verifiedVerdict(receipt: TeeExecutionReceiptV1, e2eActive: boolean, opts: EvaluateTeeBadgeOptions): TeeBadgeVerdict {
  const { executionMode, egressClass, outputDisposition: disposition, upstreamCalls } = receipt;
  const externalTools = egressClass === 'external_tools';
  const effectiveMode = executionMode === 'mode_b_private_verbatim' && externalTools
    ? 'mode_b_private_transformed'
    : executionMode;
  const { badgeTier: tier, fullTeVerified } = MODE_CAPABILITIES[effectiveMode];

  // Independent of who ran the code: an account with a history caps the privacy claim, not the tier.
  const mayKeepHistory = !upstreamCalls.every((c) => isStatelessCall(c, opts.session));
  let privacyScope: PrivacyScope = 'integrity_only';
  if (e2eActive && !externalTools && !mayKeepHistory) {
    privacyScope = opts.downstreamE2ePassed ? 'e2e_tee_confidential' : 'node_confidential';
  }

  const deliveredBytesVerbatim = VERBATIM.includes(disposition);
  const hostTransformVerified = disposition === 'host_audited_transform';
  const isModeB = executionMode.startsWith('mode_b_');
  const conditions: ReadonlyArray<readonly [BadgeDisclosure, boolean]> = [
    ['upstream_zdr_not_enforced_by_tee', privacyScope !== 'e2e_tee_confidential'],
    ['host_os_plaintext_transport', !e2eActive],
    ['private_prompt_influence', isModeB],
    ['residual_metadata_covert_channel', isModeB],
    ['external_tool_egress', externalTools],
    ['post_processed_output', disposition === 'wasm_synthesized'
      || (tier === 'te_private_agent_transformed' && !deliveredBytesVerbatim)],
    ['host_audited_transform', hostTransformVerified],
    ['oauth_account_history_not_prevented', mayKeepHistory],
  ];

  let claimSummary = CLAIM_SUMMARIES[tier];
  if (hostTransformVerified) {
    claimSummary += ` The audited host transform ${receipt.hostTransformId} was applied, so the bytes are not the upstream's own.`;
  }
  if (mayKeepHistory) claimSummary += ' The upstream account may keep your prompt in its history.';
  return {
    tier,
    fullTeVerified,
    upstreamSourceVerified: deliveredBytesVerbatim || hostTransformVerified,
    deliveredBytesVerbatim,
    hostTransformVerified,
    verbatimUpstreamVerified: deliveredBytesVerbatim,
    privacyScope,
    claimSummary,
    disclosures: conditions.filter(([, applies]) => applies).map(([disclosure]) => disclosure),
  };
}
