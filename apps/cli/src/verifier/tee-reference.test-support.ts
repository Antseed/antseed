import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { VerifyResult } from '@antseed/node'
import { TEE_REQUIRED_CLAIMS } from '@antseed/node/tee-status'
import { runVerifier } from '../plugins/verifier.js'
import { TeeControl } from '../proxy/tee-control.js'
import { TEE_ATTESTATION_HEADER, TeeVerification } from '../proxy/tee-verification.js'

export const TEE_PEER = 'ab'.repeat(20)
export const TEE_SERVICE = 'reference-service'

/** The verdict of an attested seller that serves `TEE_SERVICE` as `model` from Venice; `change` edits it. */
export function attestedVerdict(model: string, nonce: string, change: {
  provider?: Record<string, unknown>
  service?: Record<string, unknown>
  bodyInject?: string | null
  result?: Partial<VerifyResult>
  localOverrides?: string[]
} = {}): VerifyResult {
  const bodyInject = change.bodyInject === undefined ? '{"venice_parameters":{"include_venice_system_prompt":false}}' : change.bodyInject
  return {
    ok: true,
    claims: TEE_REQUIRED_CLAIMS.map((claim) => ({ claim, ok: true })),
    metadata: {
      sellerConfig: {
        platform: 'dstack',
        configJson: JSON.stringify({ seller: { providers: { main: {
          plugin: 'openai', baseUrl: 'https://api.venice.ai', services: { [TEE_SERVICE]: { upstreamModel: model, ...change.service } }, ...change.provider,
        } } } }),
        ...(bodyInject === null ? {} : { bodyInject }),
      },
    },
    attestation: {
      nonce,
      channelBinding: 'c'.repeat(64),
      evidence: { 'seller-node-tee-genuine': Buffer.from('{"quote":"cXVvdGU=","appCompose":"{}"}').toString('base64'), 'seller-bound': 'c2lnbmF0dXJl' },
      localOverrides: change.localOverrides ?? [],
    },
    ...change.result,
  }
}

export interface TeeBuyer {
  port: number
  dataDir: string
  /** Chat requests that reached the seller. */
  asked: Array<{ headers: Record<string, unknown>; body: { model: string; max_tokens?: number; messages: Array<{ content: string }> } }>
  /** Attests the seller again, with this verdict from now on. */
  reattest(verdict: VerifyResult): Promise<void>
  /** The verdict from the next attestation on. */
  next(verdict: VerifyResult): void
}

/**
 * A buyer proxy's API over the real verifier runner, verdict cache and control route: only the seller
 * and its verifier plugin are stand-ins. `answer` is the seller's reply to a chat request.
 */
export async function startTeeBuyer(context: TestContext, verdict: VerifyResult, answer: (prompt: string, maxTokens: number) => string | { content: string; prompt_tokens: number; completion_tokens: number }, options: { namesAttestation?: boolean } = {}): Promise<TeeBuyer> {
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-tee-reference-'))
  const policy = { require: true, prefer: ['antseed-verifier'] }
  const peer = { peerId: TEE_PEER, capabilities: ['verifier.antseed-verifier'] }
  const verification = new TeeVerification(policy)
  const control = new TeeControl(verification.sessionId)
  const asked: TeeBuyer['asked'] = []
  let current = verdict
  const run = () => runVerifier(policy, peer.peerId, peer.capabilities,
    () => async () => ({ statusCode: 200, headers: {}, body: new Uint8Array() }), undefined,
    async () => ({ name: 'antseed-verifier', type: 'verifier', version: '0.0.0', displayName: 'Test', description: 'Test', verify: () => current }))
  const server = createServer((req, res) => {
    void (async () => {
      if (req.url!.startsWith('/_antseed/verification')) {
        await control.handle(req, res, req.method!, req.url!, (wanted) => verification.snapshot([peer], wanted),
          async () => { await verification.verifyForDisplay(peer, run) })
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as TeeBuyer['asked'][number]['body']
      const outcome = await verification.verify(peer, policy, run)
      if (!outcome.sellerNodeVerified) {
        res.writeHead(502).end('attestation did not pass')
        return
      }
      asked.push({ headers: req.headers, body })
      const reply = answer(body.messages.at(-1)!.content, body.max_tokens ?? 0)
      const { content, ...usage } = typeof reply === 'string' ? { content: reply, prompt_tokens: 7, completion_tokens: 2 } : reply
      res.writeHead(200, {
        'content-type': 'application/json',
        ...(options.namesAttestation !== false && outcome.attestation ? { [TEE_ATTESTATION_HEADER]: outcome.attestation.nonce } : {}),
      }).end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage }))
    })().catch((error: unknown) => { res.writeHead(500).end(String(error)) })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  await control.publish(dataDir, port)
  context.after(async () => {
    verification.close()
    await control.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(dataDir, { recursive: true, force: true })
  })
  return {
    port, dataDir, asked,
    next: (verdict) => { current = verdict },
    reattest: async (next) => {
      current = next
      await verification.verify(peer, policy, run, true)
    },
  }
}
