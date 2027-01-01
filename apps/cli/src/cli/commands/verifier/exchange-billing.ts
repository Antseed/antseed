import { AUDITOR_ROLE, hashIntegrityAudit, signIntegrityAudit } from '@antseed/node/payments'
import { serviceExchange } from './exchange-service.js'

/** The billing audits' part of `verifier exchange`: those with a FAULT, or with an answer to another auditor's. */
export const billingExchange = serviceExchange({
  kind: 'billing',
  role: AUDITOR_ROLE.INTEGRITY,
  client: ({ integrity }) => integrity!,
  sign: signIntegrityAudit,
  hash: hashIntegrityAudit,
  submit: ({ integrity }, signer, audits) => integrity!.submitIntegrityAudits(signer, audits),
})
