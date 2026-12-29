import { AUDITOR_ROLE, hashModelAudit, signModelAudit } from '@antseed/node/payments'
import { serviceExchange } from './exchange-service.js'

/** KBF's part of `verifier exchange`: model audits with a DIFF, or with an answer to another auditor's. */
export const kbfExchange = serviceExchange({
  kind: 'kbf',
  role: AUDITOR_ROLE.KBF,
  client: ({ kbf }) => kbf,
  sign: signModelAudit,
  hash: hashModelAudit,
  submit: ({ kbf }, signer, audits) => kbf.submitModelAudits(signer, audits),
})
