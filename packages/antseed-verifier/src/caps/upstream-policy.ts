import type { ClaimResult } from '../antseed-node-types.js'
import type { Capability, CapabilityVerifyInput } from '../capability.js'
import { claimId } from '../shared.js'
import { serviceKey } from '../seller-routes.js'
import { asciiText, evaluateService, readUpstreamPolicyRequest, type ServiceVerdict, type UpstreamPolicyRead } from '../upstream-policy.js'

/**
 * The buyer's upstream policy, judged against the seller node verified in the same round: one
 * summary claim and one sub-claim per requested service, saying whether the service's every
 * route, fallbacks included, is one the policy lists. It has no evidence of its own and runs
 * only when the caller passes a policy (the verify input's `upstreamPolicyRead`, or a raw `policy`). It is not a required
 * capability by default, so the caller reads its claims rather than the verdict's `ok`; a buyer that
 * requires it and passes no policy gets one failed `no-policy` summary claim (upstreamPolicyMissing).
 */
export const UPSTREAM_POLICY_CAP_ID = 'seller-node-upstream-policy'

/**
 * The first seller image build the route derivation is checked against: an image counts for the
 * policy only when a build record verified in the round dates it at or after this time. `null`
 * means no image counts yet, so every requested service fails `unsupported-image`. Only a
 * release changes it; no setting widens it.
 */
export const UPSTREAM_POLICY_IMAGES_BUILT_AFTER: string | null = null

/** A detail is cut to this many characters. */
export const UPSTREAM_POLICY_MAX_DETAIL = 900

function cut(detail: string): string {
  return detail.length > UPSTREAM_POLICY_MAX_DETAIL ? `${detail.slice(0, UPSTREAM_POLICY_MAX_DETAIL - 3)}...` : detail
}

/** Why the seller image does not count for the policy, or undefined when it does. */
function imageNotCovered(floor: string | null, builtAt: number | undefined): string | undefined {
  const from = floor === null ? NaN : Date.parse(floor)
  if (Number.isNaN(from)) return 'no seller image is covered by the upstream policy in this verifier version'
  if (builtAt === undefined) return 'the seller image is approved by a listed digest, not by a build record the upstream policy covers'
  // Written so that a build time that is not a number is not covered either.
  if (!(builtAt >= from)) return `the seller image was built before the upstream policy's first covered build (${floor})`
  return undefined
}

/**
 * The one summary claim of a round that judges no service: why the policy was refused, or, for a
 * valid policy, that no seller node passed. runVerify answers with it too when the round ends
 * before any capability is verified.
 */
export function upstreamPolicyNotJudged(read: UpstreamPolicyRead): ClaimResult {
  const claim = claimId(UPSTREAM_POLICY_CAP_ID)
  if ('error' in read) {
    const { code, text, id } = read.error
    return { claim, ok: false, detail: cut(`v1 policy=${id ?? 'invalid'} error=${code}: ${asciiText(text, UPSTREAM_POLICY_MAX_DETAIL)}`) }
  }
  return { claim, ok: false, detail: `v1 policy=${read.request.id} error=node-not-verified: the seller node claim did not pass in this round` }
}

/**
 * The one summary claim of a round whose buyer requires the capability but passed no policy, so
 * the verdict's `ok` fails with a reason. runVerify answers with it; the capability is not called.
 */
export function upstreamPolicyMissing(): ClaimResult {
  return { claim: claimId(UPSTREAM_POLICY_CAP_ID), ok: false, detail: 'v1 policy=none error=no-policy: the upstream policy capability is required but no policy was passed' }
}

/** Mint the capability with its image floor; tests pass their own, the registered one uses the constant. */
export function makeUpstreamPolicyCapability(opts: { imagesBuiltAfter: string | null }): Capability {
  return {
    id: UPSTREAM_POLICY_CAP_ID,

    verify(input: CapabilityVerifyInput): ClaimResult[] {
      // runVerify hands over the copy it read and checked; a direct caller may pass the raw policy.
      const read = input.upstreamPolicyRead ?? (input.policy === undefined ? undefined : readUpstreamPolicyRequest(input.policy))
      // No policy from the caller: no claim at all, whatever the seller sent under this id.
      if (read === undefined) return []
      const summary = claimId(UPSTREAM_POLICY_CAP_ID)
      const node = input.round?.sellerNode
      if ('error' in read || !node?.routes) return [upstreamPolicyNotJudged(read)]
      const { request } = read
      // Derived only now, for a valid policy and a verified seller node.
      const routes = node.routes()
      const notCovered = imageNotCovered(opts.imagesBuiltAfter, node.imageBuiltAt)

      const subClaims: ClaimResult[] = []
      for (const [id, allowed] of Object.entries(request.services)) {
        const key = serviceKey(id)
        const verdict: ServiceVerdict = notCovered
          ? { ok: false, code: 'unsupported-image', text: notCovered }
          : evaluateService(routes, key, allowed)
        subClaims.push({
          claim: `${summary}/${key}`,
          ok: verdict.ok,
          detail: cut(verdict.ok ? `pass routes=${verdict.routes}` : `fail ${verdict.code}: ${verdict.text}`),
        })
      }
      const failed = subClaims.filter((c) => !c.ok).length
      return [
        {
          claim: summary,
          ok: failed === 0,
          detail: `v1 policy=${request.id} config=${routes.configDigest} inject=${routes.injectDigest ?? 'none'} pass=${subClaims.length - failed} fail=${failed}`,
        },
        ...subClaims,
      ]
    },
  }
}

/** The registered capability: no seller image counts until a release sets the floor. */
export const upstreamPolicyCapability = makeUpstreamPolicyCapability({ imagesBuiltAfter: UPSTREAM_POLICY_IMAGES_BUILT_AFTER })
