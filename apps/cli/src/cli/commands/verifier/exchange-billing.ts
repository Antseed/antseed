import { AUDITOR_ROLE, hashBillingAudit, signBillingAudit } from '@antseed/node/payments'
import { serviceExchange } from './exchange-service.js'

/** The billing audits' part of `verifier exchange`: those with a FAULT, or with an answer to another auditor's. */
export const billingExchange = serviceExchange({
  kind: 'billing',
  role: AUDITOR_ROLE.BILLING,
  client: ({ billing }) => billing!,
  sign: signBillingAudit,
  hash: hashBillingAudit,
  submit: ({ billing }, signer, audits) => billing!.submitBillingAudits(signer, audits),
})
