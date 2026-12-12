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
