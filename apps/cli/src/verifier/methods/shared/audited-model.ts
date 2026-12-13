import { auditedServiceNames } from '../../audited-models.js'
import { matchesEnrolledService } from '../../response-auth-reader.js'
import { sameModelService } from '../../service-discovery.js'

/** The model a check's stored votes must be about: the reference's model, the audited service, and their aliases. */
export interface AuditedModel {
  model?: string
  service?: string
  serviceAliases?: readonly string[]
}

/**
 * The audited model identity available at evidence replay (submit and confirmation): the reference's model and the
 * audited seller's service, with built-in model aliases only — never operator-configured aliases or aliases declared
 * by the evidence.
 */
export interface ReplayAuditedModel {
  model?: string
  service?: string
}

/**
 * Whether a service a crowd seller was asked as, or signed for, is the audited model: one of its names
 * (`matchesEnrolledService`), a built-in name of the model (`auditedServiceNames`), or any spelling of one of them by
 * the rule sellers are admitted with (`sameModelService`). A genuine answer for another model is no vote about this one,
 * whatever service is stored beside it.
 */
export function isAuditedModelService(service: unknown, audited: AuditedModel): boolean {
  if (typeof service !== 'string' || service.length === 0) return false
  const aliases = [...(audited.serviceAliases ?? []), ...(audited.model ? auditedServiceNames(audited.model) : [])]
  const names = [audited.model, audited.service].filter((name): name is string => typeof name === 'string' && name.length > 0)
  return names.some((name) => matchesEnrolledService(name, service, aliases))
    || [...names, ...aliases].some((name) => sameModelService(service, name))
}

/**
 * The single witness-admission predicate shared by live witness selection and evidence replay (submit and confirmation)
 * for `input-overhead` and `billing`: admits only services matching the audited service, reference model, or built-in
 * model aliases under the discovery comparison rule. Never includes operator-configured aliases or evidence-declared aliases.
 */
export function isReplayWitnessService(service: unknown, audited: ReplayAuditedModel): boolean {
  return isAuditedModelService(service, {
    ...(audited.model !== undefined ? { model: audited.model } : {}),
    ...(audited.service !== undefined ? { service: audited.service } : {}),
  })
}

/**
 * Whether a cached witness reply's requested service and signed advertised service both pass
 * replay admission for `audited` (`isReplayWitnessService`).
 */
export function isReplayWitnessReply(
  requestedService: unknown,
  signedService: unknown,
  audited: ReplayAuditedModel,
): boolean {
  return isReplayWitnessService(requestedService, audited) && isReplayWitnessService(signedService, audited)
}
