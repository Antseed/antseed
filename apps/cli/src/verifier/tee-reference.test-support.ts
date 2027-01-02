import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { ANTSEED_TEE_ATTESTATION_HEADER, type PeerInfo, type SerializedHttpRequest, type VerifyResult } from '@antseed/node'
import { TEE_REQUIRED_CLAIMS, teeControlFileName } from '@antseed/node/tee-status'
import { runVerifier, type VerifierPolicy } from '../plugins/verifier.js'
import { BuyerProxy } from '../proxy/buyer-proxy.js'
import type { TeeControl } from '../proxy/tee-control.js'
import type { TeeVerification } from '../proxy/tee-verification.js'

export const TEE_PEER = 'ab'.repeat(20)
export const TEE_SERVICE = 'reference-service'
/** The session hash of the buyer's first connection to the seller. */
const CONNECTION = 'c'.repeat(64)

/** The endpoint a chat question to `baseUrl` reaches, as a verdict reports it. */
export const chatEndpoint = (baseUrl: string) => ({ protocol: 'openai-chat-completions', url: `${baseUrl}/v1/chat/completions` })

/** The verdict of an attested seller that serves `TEE_SERVICE` as `model` from Venice; `change` edits it. */
export function attestedVerdict(model: string, nonce: string, change: {
  provider?: Record<string, unknown>
  service?: Record<string, unknown>
  bodyInject?: string | null
  result?: Partial<VerifyResult>
  localOverrides?: string[]
  boundUpstream?: string
} = {}): VerifyResult {
  const baseUrl = String(change.provider?.['baseUrl'] ?? 'https://api.venice.ai')
  const bodyInject = change.bodyInject === undefined ? '{"venice_parameters":{"include_venice_system_prompt":false}}' : change.bodyInject
  return {
    ok: true,
    claims: TEE_REQUIRED_CLAIMS.map((claim) => ({ claim, ok: true })),
    metadata: {
      sellerConfig: {
        platform: 'dstack',
        configJson: JSON.stringify({ seller: { providers: { main: {
          plugin: 'openai', baseUrl, endpoint: chatEndpoint(baseUrl), services: { [TEE_SERVICE]: { upstreamModel: model, ...change.service } }, ...change.provider,
        } } } }),
        ...(bodyInject === null ? {} : { bodyInject }),
      },
    },
    attestation: {
      nonce,
      channelBinding: CONNECTION,
      ...(change.boundUpstream ? { boundUpstream: change.boundUpstream } : {}),
      localOverrides: change.localOverrides ?? [],
    },
    ...change.result,
  }
}

/** One more TEE seller of `TEE_SERVICE` on the buyer's network. */
export interface OtherSeller {
  peerId: string
  verdict: VerifyResult
  pricing: { inputUsdPerMillion: number; outputUsdPerMillion: number }
  /** Its answer to every chat request, instead of `answer`'s. */
  statusCode?: number
  /** Of 100; the other sellers of a buyer have 80. */
  reputation?: number
}

export interface TeeBuyer {
  port: number
  dataDir: string
  /** Chat requests that reached the seller. */
  asked: Array<{ peerId: string; headers: Record<string, string>; body: { model: string; max_tokens?: number; temperature?: number; messages: Array<{ content: string }> } }>
  /** Attests the seller again, with this verdict from now on. */
  reattest(verdict: VerifyResult): Promise<void>
  /** The verdict from the next attestation on. */
  next(verdict: VerifyResult): void
  /** The seller charges this from now on. */
  reprice(defaults: OtherSeller['pricing'] & { cachedInputUsdPerMillion?: number }, service?: OtherSeller['pricing']): void
  /** The seller announces this API for its services from now on, so the buyer asks it in that one. */
  reroute(protocol: 'openai-chat-completions' | 'anthropic-messages'): void
  /** The seller restarts with this verdict: the buyer has a new connection to it, not attested yet. */
  restart(verdict: VerifyResult): void
}

/** The messages of a chat request's body, to tell its question. */
export const questionOf = (body: string): string => JSON.stringify((JSON.parse(body) as { messages: unknown }).messages)

/** `fetch`, except that the first paid answer `picks` accepts names an attestation the buyer does not have: it cannot be proven. */
export function losingAnswer(picks: (body: string) => boolean): { fetchFn: typeof fetch; lost: () => string | undefined } {
  let lost: string | undefined
  const fetchFn: typeof fetch = async (url, init) => {
    const reply = await fetch(url, init)
    if (lost !== undefined || !reply.ok || !String(url).endsWith('/chat/completions') || !picks(String(init?.body))) return reply
    lost = questionOf(String(init?.body))
    const headers = new Headers(reply.headers)
    headers.set(ANTSEED_TEE_ATTESTATION_HEADER, 'e'.repeat(64))
    return new Response(await reply.arrayBuffer(), { status: reply.status, headers })
  }
  return { fetchFn, lost: () => lost }
}

/** `fetch` to a buyer from before `x-antseed-expected-tee-attestation`: it sends a question on whichever round covers the connection. */
export const toOlderBuyer: typeof fetch = (url, init) => {
  const headers = new Headers(init?.headers)
  headers.delete('x-antseed-expected-tee-attestation')
  return fetch(url, { ...init, headers })
}

/** `fetch`, and what the buyer proxy says each reply cost, in USD micros. */
export function countingCharges(): { fetchFn: typeof fetch; charges: number[] } {
  const charges: number[] = []
  const fetchFn: typeof fetch = async (url, init) => {
    const reply = await fetch(url, init)
    if (String(url).endsWith('/chat/completions')) charges.push(Math.round(Number(reply.headers.get('x-antseed-estimated-cost-usd')) * 1_000_000))
    return reply
  }
  return { fetchFn, charges }
}

/** The same buyer on another port, as after a restart. */
export async function onOtherPort(buyer: TeeBuyer): Promise<{ port: number; fetchFn: typeof fetch }> {
  const port = buyer.port === 65_535 ? 65_534 : buyer.port + 1
  await copyFile(join(buyer.dataDir, teeControlFileName(buyer.port)), join(buyer.dataDir, teeControlFileName(port)))
  return { port, fetchFn: (url, init) => fetch(String(url).replace(`127.0.0.1:${port}/`, `127.0.0.1:${buyer.port}/`), init) }
}

export type SellerReply = string | { content: string; prompt_tokens: number; completion_tokens: number; provider?: string } | { content: string; omitsUsage: true } | { statusCode: number } | { raw: string }

/** The buyer proxy itself: only its peer list, the seller and the seller's verifier plugin are stand-ins. `answer` is the seller's reply to a chat request. */
export async function startTeeBuyer(context: TestContext, verdict: VerifyResult, answer: (prompt: string, maxTokens: number, model: string, body: Record<string, unknown>) => SellerReply | Promise<SellerReply>, options: { others?: OtherSeller[]; namesAttestation?: boolean; services?: string[]; protocol?: 'anthropic-messages'; minPeerReputation?: number; /** The seller that the buyer's router refuses, as for its price. */ routerRefuses?: string } = {}): Promise<TeeBuyer> {
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-tee-reference-'))
  const peer: PeerInfo = {
    peerId: TEE_PEER as PeerInfo['peerId'], lastSeen: Date.now(), reputationScore: 80, providers: ['openai'], capabilities: ['verifier.antseed-verifier'],
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
    providerServiceApiProtocols: { openai: { services: Object.fromEntries([TEE_SERVICE, ...options.services ?? []].map((service) => [service, [options.protocol ?? 'openai-chat-completions']])) } },
  }
  const others = options.others ?? []
  const peers = [peer, ...others.map(({ peerId, pricing, reputation }) => ({ ...peer, peerId: peerId as PeerInfo['peerId'], reputationScore: reputation ?? 80, providerPricing: { openai: { defaults: pricing } } }))]
  const asked: TeeBuyer['asked'] = []
  let current = verdict
  let connection = CONNECTION
  let restarts = 0
  const node = {
    getChannelBinding: () => connection,
    router: { allowsPeerForPolicy: (_request: unknown, { peerId }: PeerInfo) => peerId !== options.routerRefuses, onResult: () => {} },
    buyerIdentities: () => [],
    sendRequest: async ({ peerId }: PeerInfo, request: SerializedHttpRequest) => {
      const body = JSON.parse(Buffer.from(request.body).toString('utf8')) as TeeBuyer['asked'][number]['body']
      asked.push({ peerId, headers: request.headers, body })
      const statusCode = others.find((other) => other.peerId === peerId)?.statusCode
      if (statusCode) return { requestId: request.requestId, statusCode, headers: { 'content-type': 'application/json' }, body: Buffer.from(statusCode === 400 ? `{"error":{"message":"${'unknown model '.repeat(12)}","code":"model_not_found"}}` : '{"error":{"message":"overloaded"}}') }
      const reply = await answer(body.messages.at(-1)!.content, body.max_tokens ?? 0, body.model, body)
      if (typeof reply === 'object' && 'statusCode' in reply) return { requestId: request.requestId, statusCode: reply.statusCode, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":{"message":"overloaded"}}') }
      if (typeof reply === 'object' && 'raw' in reply) return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(reply.raw) }
      const { content, provider, ...usage } = typeof reply === 'string' ? { content: reply, prompt_tokens: 7, completion_tokens: 2, provider: undefined }
        : 'omitsUsage' in reply ? { ...reply, provider: undefined } : reply
      return {
        requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ provider, choices: [{ message: { content }, finish_reason: 'stop' }], ...('omitsUsage' in usage ? {} : { usage }) })),
      }
    },
  }
  const run = ({ peerId }: PeerInfo, policy: VerifierPolicy) => runVerifier(policy, peerId, peer.capabilities,
    () => async () => ({ statusCode: 200, headers: {}, body: new Uint8Array(), channelBinding: connection }), undefined,
    async () => ({
      name: 'antseed-verifier', type: 'verifier', version: '0.0.0', displayName: 'Test', description: 'Test',
      verify: async ({ fetchFromSeller, attestPath }) => {
        await fetchFromSeller({ method: 'GET', path: attestPath })
        const verdict = others.find((other) => other.peerId === peerId)?.verdict ?? current
        return verdict.attestation ? { ...verdict, attestation: { ...verdict.attestation, channelBinding: connection } } : verdict
      },
    }))
  const proxy = new BuyerProxy({
    adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 }, port: 0, dataDir, node: node as never,
    verifier: { require: false, prefer: ['antseed-verifier'] },
    ...(options.minPeerReputation === undefined ? {} : { minPeerReputation: options.minPeerReputation }),
  })
  const inside = proxy as unknown as { _cachedPeers: PeerInfo[]; _server: Server; _teeVerification: TeeVerification; _teeControl: TeeControl }
  Object.assign(proxy, { _getPeers: async () => inside._cachedPeers, _cachedPeers: peers, _cacheLastUpdatedAtMs: Date.now(), _mergeStateFile: async () => {}, _runVerifier: run })
  const { _server: server, _teeVerification: verification, _teeControl: control } = inside
  if (options.namesAttestation === false) {
    server.prependListener('request', (_req, res) => {
      const set = res.setHeader.bind(res)
      res.setHeader = (name, value) => name === ANTSEED_TEE_ATTESTATION_HEADER ? res : set(name, value)
    })
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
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
    reprice: (defaults, service) => { peer.providerPricing = { openai: { defaults, ...(service ? { services: { [TEE_SERVICE]: service } } : {}) } } },
    reroute: (protocol) => {
      const { services } = peer.providerServiceApiProtocols!['openai']!
      for (const service of Object.keys(services)) services[service] = [protocol]
    },
    restart: (verdict) => {
      current = verdict
      connection = String(restarts += 1).padStart(64, 'd')
    },
    reattest: async (next) => {
      current = next
      const policy = { require: true, prefer: ['antseed-verifier'] }
      await verification.verify(peer, policy, () => run(peer, policy), true)
    },
  }
}
