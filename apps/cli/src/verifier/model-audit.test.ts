import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { Wallet } from 'ethers'
import { KBF_AUDIT_VERIFY_OPTIONS, KBF_EXTENSION_RULE_V1, KBF_EXTENSION_RULE_V2, canonicalHashBytes32, canonicalJsonStringify, computeKbfVerdict, type FingerprintStats } from '@antseed/fingerprints'
import { VERIFIER_VERDICT, modelHash, serviceHash, sortServiceResults } from '@antseed/node/payments'
import { DIFF_HOLD_EPOCHS, diffHolds } from './diff-hold.js'
import {
  modelAuditLedgerPath,
  modelAuditUpstreams,
  adjudicateQuestions,
  prepareModelAudits,
  sentAuditTimes,
  auditFinishedAt,
  preparedFromEvidence,
  readModelAuditEvidence,
  readModelAuditLedger,
  resultTimeKey,
  validateAuditMatchesSummary,
  writeModelAuditEvidence,
  writeModelAuditLedger,
  type ModelAuditSellerResultV1,
  type PreparedModelAudit,
} from './model-audit.js'
import {
  FIXTURE_CONFIG,
  peerIdOf,
  freshReferenceFixture,
  referenceFixture,
  signedBilling,
  writeCalibratedEpochSet,
  writeSignedAuditRun,
  type FixtureAudit,
} from './model-audit-fixtures.test-support.js'
import { readVerifierRunManifest } from './audit-artifacts.js'
import type { ProxyAuditEvidenceV1 } from './proxy-evidence.js'
import { pooledCloseCallVerdict } from './close-call.js'
import { EPOCH_QUESTION_SET_METHOD, retireEpochQuestionSet } from './probe-bank.js'
import { EXTRA_QUESTIONS_PUBLISHED } from './outcome-reason.js'
import { projectModel } from './publish/projection.js'
import { ownReportFinishedAt, type AlreadyOnChain, type SubmissionCandidate } from './submission-delta.js'

const randomWallet = (): Wallet => new Wallet(Wallet.createRandom().privateKey)
const auditor = randomWallet()
const sellers = [randomWallet(), randomWallet(), randomWallet()]

interface Fixture {
  evidenceDir: string
  prepared: Awaited<ReturnType<typeof prepareModelAudits>>
}

async function withRun(
  audits: FixtureAudit[],
  body: (fixture: Fixture) => Promise<void>,
  options: {
    owners?: Record<string, string>
    tamper?: (evidenceDir: string) => Promise<void>
    beforePrepare?: (banksDir: string) => Promise<void>
    maxResultsPerSubmission?: number
    alreadyOnChain?: Parameters<typeof prepareModelAudits>[0]['alreadyOnChain']
    diffHold?: Parameters<typeof prepareModelAudits>[0]['diffHold']
    auditWindow?: Parameters<typeof prepareModelAudits>[0]['auditWindow']
    sameCheck?: Parameters<typeof prepareModelAudits>[0]['sameCheck']
    projectCandidate?: Parameters<typeof prepareModelAudits>[0]['projectCandidate']
    evidenceSuffix?: string
    failures?: Parameters<typeof writeSignedAuditRun>[0]['failures']
  } = {},
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-model-audit-'))
  try {
    const evidenceDir = join(directory, 'evidence')
    const banksDir = join(directory, 'banks')
    const manifest = await writeSignedAuditRun({ evidenceDir, banksDir, runId: 'run-1', epoch: '7', auditor, audits, failures: options.failures })
    await options.tamper?.(evidenceDir)
    await options.beforePrepare?.(banksDir)
    const prepared = await prepareModelAudits({
      evidenceDir,
      banksDir,
      manifest,
      auditor: auditor.address,
      resolveAgentOwner: async (agentId) => options.owners?.[agentId.toString()] ?? randomWallet().address,
      config: FIXTURE_CONFIG,
      ...(options.maxResultsPerSubmission ? { maxResultsPerSubmission: options.maxResultsPerSubmission } : {}),
      ...(options.alreadyOnChain ? { alreadyOnChain: options.alreadyOnChain } : {}),
      ...(options.diffHold ? { diffHold: options.diffHold } : {}),
      ...(options.auditWindow ? { auditWindow: options.auditWindow } : {}),
      ...(options.sameCheck ? { sameCheck: options.sameCheck } : {}),
      ...(options.projectCandidate ? { projectCandidate: options.projectCandidate } : {}),
      ...(options.evidenceSuffix ? { evidenceSuffix: options.evidenceSuffix } : {}),
    })
    await body({ evidenceDir, prepared })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const audit = (
  agentId: string,
  seller: Wallet,
  model: string,
  verdict: FixtureAudit['verdict'] = 'SAME',
): FixtureAudit => ({ agentId, seller, model, service: model, verdict })

test('builds one audit per model with every seller, including UNDETERMINED', async () => {
  await withRun([
    audit('2', sellers[1]!, 'model-a', 'DIFF'),
    audit('1', sellers[0]!, 'model-a'),
    audit('3', sellers[2]!, 'model-a', 'UNDETERMINED'),
    audit('1', sellers[0]!, 'model-b'),
  ], async ({ prepared }) => {
    assert.deepEqual(prepared.excluded, [])
    assert.deepEqual(prepared.audits.map((entry) => entry.key), ['model-a', 'model-b'])
    const [first] = prepared.audits as [PreparedModelAudit, PreparedModelAudit]
    assert.equal(first.modelHash, modelHash('model-a'))
    assert.equal(first.expectedEpoch, 7n)
    assert.deepEqual(first.results, sortServiceResults(first.results))
    assert.deepEqual(first.results.map((result) => [result.agentId, result.serviceHash, result.verdict]), [
      [1n, serviceHash('model-a'), VERIFIER_VERDICT.SAME],
      [2n, serviceHash('model-a'), VERIFIER_VERDICT.DIFF],
      [3n, serviceHash('model-a'), VERIFIER_VERDICT.UNDETERMINED],
    ])
    assert.equal(first.evidence.results[2]!.verdict, 'UNDETERMINED')
    assert.match(first.evidence.results[2]!.verdictReason ?? '', /ResponseAuth/)
    assert.equal(first.evidence.references.length, 1, 'every seller here was audited against the same reference')
    const firstCheck = first.evidence.references.find((reference) => reference.referenceId === first.evidence.results[0]!.referenceId)
    assert.ok(firstCheck?.path?.startsWith('references/'))
    assert.equal(first.evidenceHash, canonicalHashBytes32(first.evidence))
  })
})

test('an UNDETERMINED the auditor caused is never submitted, also from a run submitted directly', async () => {
  await withRun([
    audit('1', sellers[0]!, 'model-a'),
    audit('3', sellers[2]!, 'model-a', 'UNDETERMINED'),
  ], async ({ prepared }) => {
    const [entry] = prepared.audits as [PreparedModelAudit]
    assert.deepEqual(entry.results.map((result) => result.agentId), [1n])
    assert.equal(prepared.excluded.length, 1)
    assert.equal(prepared.excluded[0]!.agentId, '3')
    assert.match(prepared.excluded[0]!.reason, /UNDETERMINED caused by this auditor \(no probe bank exists/)
  }, {
    tamper: async (evidenceDir) => {
      // Run manifests are read as written, as `verifier submit --run-id` does.
      const manifest = await readVerifierRunManifest(evidenceDir, 'run-1')
      const path = manifest.models[0]!.summaryPath
      const summary = JSON.parse(await readFile(path, 'utf8')) as {
        results: Array<{ agentId: string; outcomeReason?: unknown }>
      }
      summary.results.find((result) => result.agentId === '3')!.outcomeReason = {
        version: 1, code: 'audit_failed', source: 'verifier', summary: 'no probe bank exists for model-a',
      }
      await writeFile(path, JSON.stringify(summary))
    },
  })
})

test('excludes the auditor\'s own agent and tampered evidence without dropping the model', async () => {
  await withRun([
    audit('1', sellers[0]!, 'model-a'),
    audit('2', sellers[1]!, 'model-a'),
    audit('3', sellers[2]!, 'model-a'),
  ], async ({ prepared }) => {
    const [entry] = prepared.audits as [PreparedModelAudit]
    assert.deepEqual(entry.results.map((result) => result.agentId), [2n])
    const reasons = prepared.excluded.map((exclusion) => exclusion.reason).sort()
    assert.equal(reasons.length, 2)
    assert.match(reasons[0]!, /invalid audit evidence/)
    assert.match(reasons[1]!, /self-audit/)
    assert.equal(entry.evidence.excluded.length, 2)
  }, {
    owners: { '1': auditor.address },
    tamper: async (evidenceDir) => {
      const manifest = await readVerifierRunManifest(evidenceDir, 'run-1')
      const summary = JSON.parse(await readFile(manifest.models[0]!.summaryPath, 'utf8')) as {
        results: Array<{ agentId: string; evidencePath: string }>
      }
      const target = summary.results.find((result) => result.agentId === '3')!
      const evidence = JSON.parse(await readFile(target.evidencePath, 'utf8')) as { createdAt: string }
      evidence.createdAt = '2000-01-01T00:00:00.000Z'
      await writeFile(target.evidencePath, JSON.stringify(evidence))
    },
  })
})

test('a run of the retired DIFF self-recheck submits its confirmed DIFF and leaves its UNDETERMINED for a new audit', async () => {
  await withRun([
    audit('1', sellers[0]!, 'model-a', 'DIFF'),
    audit('2', sellers[1]!, 'model-a', 'DIFF'),
    audit('3', sellers[2]!, 'model-a', 'DIFF'),
  ], async ({ prepared }) => {
    const [entry] = prepared.audits as [PreparedModelAudit]
    assert.deepEqual(entry.results.map((result) => [result.agentId, result.verdict]), [[1n, VERIFIER_VERDICT.DIFF]])
    assert.deepEqual(prepared.excluded.map((exclusion) => exclusion.agentId).sort(), ['2', '3'])
    for (const exclusion of prepared.excluded) {
      assert.match(exclusion.reason, /retired DIFF self-recheck/)
      assert.doesNotMatch(exclusion.reason, /verdict mismatch/)
    }
  }, {
    // CLI 0.2.70 wrote a first DIFF rechecked on fresh probes as one result: both DIFF stays DIFF,
    // a recheck SAME or UNDETERMINED makes it UNDETERMINED. Its evidencePath is the first check.
    tamper: async (evidenceDir) => {
      const manifest = await readVerifierRunManifest(evidenceDir, 'run-1')
      const path = manifest.models[0]!.summaryPath
      const summary = JSON.parse(await readFile(path, 'utf8')) as { results: Array<Record<string, unknown>> }
      const recheck = (status: string) => ({ status, auditId: 'recheck', evidencePath: '/recheck.json', evidenceHash: `0x${'11'.repeat(32)}` })
      for (const result of summary.results) {
        if (result.agentId === '1') result.recheck = recheck('DIFF')
        if (result.agentId === '2') Object.assign(result, { status: 'UNDETERMINED', recheck: recheck('SAME') })
        if (result.agentId === '3') Object.assign(result, { status: 'UNDETERMINED', recheck: recheck('UNDETERMINED') })
      }
      await writeFile(path, JSON.stringify(summary))
    },
  })
})

test('splits a model into ordered parts when it exceeds the per-call result limit', async () => {
  await withRun([
    audit('1', sellers[0]!, 'model-a'),
    audit('2', sellers[1]!, 'model-a'),
    audit('3', sellers[2]!, 'model-a'),
  ], async ({ prepared }) => {
    assert.deepEqual(prepared.audits.map((entry) => entry.key), ['model-a#1', 'model-a#2'])
    assert.deepEqual(prepared.audits.map((entry) => entry.results.map((result) => result.agentId)), [[1n, 2n], [3n]])
    assert.notEqual(prepared.audits[0]!.evidenceHash, prepared.audits[1]!.evidenceHash)
  }, { maxResultsPerSubmission: 2 })
})

test('splits a model before a part can reach the gas cap of one Base transaction', async () => {
  const aliases = Array.from({ length: 41 }, (_, index) => ({ ...audit('1', sellers[0]!, 'model-a'), service: `model-a-${index}`, auditSalt: String(index) }))
  await withRun(aliases, async ({ prepared }) => {
    assert.deepEqual(prepared.audits.map((entry) => entry.results.length), [40, 1])
  })
})

test('DIFFs get parts of their own that leave room for their confirmations in one transaction', async () => {
  const seller = (index: number, verdict: FixtureAudit['verdict'] = 'SAME') => ({ ...audit('1', sellers[0]!, 'model-a', verdict), service: `model-a-${index}`, auditSalt: String(index) })
  const rows = (count: number, diffs: number) => Array.from({ length: count }, (_, index) => seller(index, index < diffs ? 'DIFF' : 'SAME'))
  const parts = async (audits: FixtureAudit[]) => {
    let found: Array<[number, number]> = []
    await withRun(audits, async ({ prepared }) => {
      found = prepared.audits.map(({ results }) => [results.filter(({ verdict }) => verdict === VERIFIER_VERDICT.DIFF).length, results.length])
      assert.ok(prepared.audits.every(({ evidence }, index) => evidence.part === index + 1 && evidence.partCount === prepared.audits.length))
    })
    return found
  }
  assert.deepEqual(await parts(rows(20, 2)), [[2, 20]], 'the confirmation fits next to all of it')
  assert.deepEqual(await parts(rows(40, 2)), [[2, 2], [0, 38]])
  assert.deepEqual(await parts(rows(24, 21)), [[20, 20], [1, 1], [0, 3]])
})

test('results already on-chain are left out before the evidence is built', async () => {
  const asked: Array<{ model: string; agents: bigint[] }> = []
  await withRun([
    audit('1', sellers[0]!, 'model-a'),
    audit('2', sellers[1]!, 'model-a', 'DIFF'),
    audit('3', sellers[2]!, 'model-a', 'UNDETERMINED'),
    audit('1', sellers[0]!, 'model-b'),
    audit('2', sellers[1]!, 'model-b'),
  ], async ({ prepared }) => {
    assert.deepEqual(asked.map((entry) => entry.model), [modelHash('model-a'), modelHash('model-b')])
    assert.deepEqual(asked[0]!.agents, [1n, 2n, 3n])
    assert.deepEqual(prepared.audits.map((entry) => entry.key), ['model-a'], 'a model with nothing new is not prepared')
    assert.deepEqual(prepared.alreadyOnChain, [{ model: 'model-a', count: 2 }, { model: 'model-b', count: 2 }])
    const [entry] = prepared.audits as [PreparedModelAudit]
    assert.deepEqual(entry.results.map((result) => [result.agentId, result.verdict]), [[2n, VERIFIER_VERDICT.DIFF]])
    // Antscan compares the evidence's results with the on-chain resultCount.
    assert.equal(entry.evidence.results.length, entry.results.length)
    assert.deepEqual(entry.evidence.results.map((result) => result.agentId), ['2'])
    assert.equal(entry.auditEvidencePaths.length, 1)
    assert.equal(entry.evidenceHash, canonicalHashBytes32(entry.evidence))
  }, {
    alreadyOnChain: async (model, candidates) => {
      asked.push({ model, agents: candidates.map((candidate) => candidate.agentId) })
      assert.ok(candidates.every((candidate) => candidate.auditedAt > 0), 'each candidate carries its audit time')
      return candidates.map((candidate) => model === modelHash('model-b') || candidate.verdict !== VERIFIER_VERDICT.DIFF)
    },
  })
})

test('a seller held after a recent DIFF is left out with its reason, and a model with only held sellers is not prepared', async () => {
  // Agent 2's service had a DIFF last epoch: its SAME and UNDETERMINED would clear it, so neither is
  // sent. Its repeat DIFF on model-c clears nothing, so it is sent.
  const holds = diffHolds({
    epoch: 7n,
    holdEpochs: DIFF_HOLD_EPOCHS,
    reader: {
      serviceStatusByHash: async (agentId) => (agentId === 2n
        ? { verdict: VERIFIER_VERDICT.DIFF, epoch: 6n }
        : { verdict: VERIFIER_VERDICT.SAME, epoch: 6n }),
    },
  })
  await withRun([
    audit('1', sellers[0]!, 'model-a'),
    audit('2', sellers[1]!, 'model-a'),
    audit('2', sellers[1]!, 'model-b', 'UNDETERMINED'),
    audit('2', sellers[1]!, 'model-c', 'DIFF'),
  ], async ({ prepared }) => {
    assert.deepEqual(prepared.audits.map((entry) => entry.key), ['model-a', 'model-c'], 'model-b had only the held seller')
    const [entry, repeat] = prepared.audits as [PreparedModelAudit, PreparedModelAudit]
    assert.deepEqual(entry.results.map((result) => result.agentId), [1n])
    assert.deepEqual(repeat.results.map((result) => [result.agentId, result.verdict]), [[2n, VERIFIER_VERDICT.DIFF]], 'a repeat DIFF is sent')
    assert.deepEqual(entry.evidence.results.map((result) => result.agentId), ['1'], 'the evidence lists exactly the results sent')
    const held = prepared.excluded.filter((excluded) => excluded.agentId === '2')
    assert.deepEqual(held.map((excluded) => [excluded.model, excluded.reason]), [
      ['model-a', 'its DIFF from epoch 6 stands until epoch 8, so the seller is not audited or cleared before then'],
      ['model-b', 'its DIFF from epoch 6 stands until epoch 8, so the seller is not audited or cleared before then'],
    ])
  }, { diffHold: holds.filter })
})

test('the published evidence names no seller left out as a confirmation: its DIFF may be known to the auditors alone', async () => {
  const seller = (agentId: string, reason: string, more: object = {}) => ({
    peerId: peerIdOf(randomWallet()), agentId, displayName: null, service: 'model-a', status: 'FAILED' as const, reason, ...more,
  })
  const undecided = { ...audit('4', sellers[2]!, 'model-a', 'UNDETERMINED'), agentId: 'none', confirmsDiff: true }
  await withRun([audit('1', sellers[0]!, 'model-a'), undecided], async ({ prepared }) => {
    assert.deepEqual(prepared.audits[0]!.evidence.excluded.map((entry) => entry.reason), ['connection reset'])
    assert.equal(prepared.excluded.length, 4, 'this auditor still sees them all')
  }, { failures: { 'model-a': [
    seller('2', 'connection reset'),
    seller('3', 'held: UNDETERMINED on a DIFF waiting for this auditor\'s confirmation', { confirmationHeld: true }),
    seller('5', 'connection reset', { confirming: ['kbf'] }),
  ] } })
})

test('parts are cut from the results left to send', async () => {
  await withRun([
    audit('1', sellers[0]!, 'model-a'),
    audit('2', sellers[1]!, 'model-a'),
    audit('3', sellers[2]!, 'model-a'),
  ], async ({ prepared }) => {
    assert.deepEqual(prepared.audits.map((entry) => entry.key), ['model-a'])
    assert.deepEqual(prepared.audits[0]!.results.map((result) => result.agentId), [1n, 3n])
    assert.equal(prepared.audits[0]!.evidence.partCount, 1)
  }, {
    maxResultsPerSubmission: 2,
    alreadyOnChain: async (_model, candidates) => candidates.map((candidate) => candidate.agentId === 2n),
  })
})

test('two rows of one seller: the latest stands, another report\'s row only when the decision sends it, and a sibling is never promoted', async () => {
  // Seller 1 has two rows on model-a: the latest (SAME) and another report's own (DIFF), as the epoch submission offers.
  const rows = [audit('1', sellers[0]!, 'model-a', 'SAME'), { ...audit('1', sellers[0]!, 'model-a', 'DIFF'), auditSalt: 'report-a', offeredAsAlternate: true as const }, audit('2', sellers[1]!, 'model-a')]
  const sent = (prepared: Fixture['prepared']) => prepared.audits.flatMap((entry) => entry.results.map((result) => `${result.agentId}:${result.verdict}`))
  // No report waiting: the latest row stands, the other is left out.
  await withRun(rows, async ({ prepared }) => {
    assert.deepEqual(sent(prepared), [`1:${VERIFIER_VERDICT.SAME}`, `2:${VERIFIER_VERDICT.SAME}`])
    assert.ok(prepared.excluded.some((entry) => /another report's result of this seller/.test(entry.reason)))
  }, { sameCheck: async (_model, candidates) => candidates.map(() => null) })
  // The latest row is already on chain: nothing of seller 1 is sent, its sibling is not promoted.
  await withRun(rows, async ({ prepared }) => {
    assert.deepEqual(sent(prepared), [`2:${VERIFIER_VERDICT.SAME}`])
  }, {
    alreadyOnChain: async (_model, candidates) => candidates.map((candidate) => candidate.agentId === 1n && candidate.verdict === VERIFIER_VERDICT.SAME),
    sameCheck: async (_model, candidates) => candidates.map(() => null),
  })
  // The other row answers the report waiting now (the decision sends it): it is sent in place of the latest.
  const confirmation = { auditor: '0x00', evidenceUri: 'ipfs://x', evidenceHash: '0x00', reportedAt: 1, firstChecks: ['kbf'], ownChecks: ['kbf'], sameCheck: 'kbf' } as never
  await withRun(rows, async ({ prepared }) => {
    assert.deepEqual(sent(prepared), [`1:${VERIFIER_VERDICT.DIFF}`, `2:${VERIFIER_VERDICT.SAME}`])
    assert.ok(prepared.excluded.some((entry) => /sent in its place/.test(entry.reason)))
  }, {
    sameCheck: async (_model, candidates) => candidates.map((candidate) => (
      candidate.agentId === 1n && candidate.verdict === VERIFIER_VERDICT.DIFF ? { kind: 'send' as const, confirmation } : null
    )),
  })
  // The winning confirmation is already on chain: nothing of seller 1 is sent, the latest row is not promoted.
  await withRun(rows, async ({ prepared }) => {
    assert.deepEqual(sent(prepared), [`2:${VERIFIER_VERDICT.SAME}`])
  }, {
    alreadyOnChain: async (_model, candidates) => candidates.map((candidate) => candidate.agentId === 1n && candidate.verdict === VERIFIER_VERDICT.DIFF),
    sameCheck: async (_model, candidates) => candidates.map((candidate) => (
      candidate.agentId === 1n && candidate.verdict === VERIFIER_VERDICT.DIFF ? { kind: 'send' as const, confirmation } : null
    )),
  })
  // The latest row is refused (its evidence file is damaged): the alternate is still the alternate, so with no report
  // waiting the seller gets nothing, never the older row in its place.
  await withRun(rows, async ({ prepared }) => {
    assert.deepEqual(sent(prepared), [`2:${VERIFIER_VERDICT.SAME}`])
    assert.ok(prepared.excluded.some((entry) => /another report's result of this seller/.test(entry.reason)))
  }, {
    sameCheck: async (_model, candidates) => candidates.map(() => null),
    tamper: async (evidenceDir) => {
      const { readdir } = await import('node:fs/promises')
      const files = (await readdir(evidenceDir, { recursive: true })).filter((name) => name.endsWith('evidence.json') && name.includes('/run-1/'))
      for (const name of files) {
        const path = join(evidenceDir, name)
        const text = await readFile(path, 'utf8')
        if (text.includes(peerIdOf(sellers[0]!).replace(/^0x/, '')) || text.includes(peerIdOf(sellers[0]!))) await writeFile(path, `${text} `)
      }
    },
  })
})

test('with projectCandidate a row is judged by its projected verdict, and only chosen here: its publisher leaves rows out', async () => {
  const projectCandidate = (readings: Parameters<typeof projectModel>[0]) => {
    const model = projectModel(readings)
    return { verdict: model.value, flaggedBy: model.flaggedBy, passedBy: model.passedBy }
  }
  // Seller 1 lists two services: the pre-check flags one, whose questions pass. Seller 2's questions flag it.
  const rows: FixtureAudit[] = [
    { ...audit('1', sellers[0]!, 'model-a', 'DIFF'), tokenizerMismatch: true }, { ...audit('1', sellers[2]!, 'model-a'), service: 'model-a-alias' },
    audit('2', sellers[1]!, 'model-a', 'DIFF'),
  ]
  const seen: Array<[bigint, number, string[], string[]]> = []
  const sameCheck: NonNullable<Parameters<typeof prepareModelAudits>[0]['sameCheck']> = async (_model, candidates) => candidates.map((candidate) => {
    seen.push([candidate.agentId, candidate.verdict, [...candidate.flaggedBy], [...candidate.passedBy]])
    return { kind: 'exclude', code: 'other-test-only', reason: 'not sent' }
  })
  await withRun(rows, async ({ prepared }) => {
    assert.deepEqual(seen, [[1n, VERIFIER_VERDICT.SAME, [], ['kbf']], [1n, VERIFIER_VERDICT.SAME, [], ['kbf']], [2n, VERIFIER_VERDICT.DIFF, ['kbf'], []]])
    // Projected SAME rows stay intact for the publisher to pick the single winner AFTER its eligibility guards run.
    assert.deepEqual(prepared.audits[0]!.evidence.results.map((row) => row.agentId), ['1', '1', '2'])
  }, { sameCheck, projectCandidate })
  // Without it, every test's verdict decides, and the decisions are applied here.
  seen.length = 0
  await withRun(rows, async ({ prepared }) => {
    assert.deepEqual(seen.map(([agentId, verdict]) => [agentId, verdict]), [[1n, VERIFIER_VERDICT.DIFF], [1n, VERIFIER_VERDICT.SAME], [2n, VERIFIER_VERDICT.DIFF]])
    assert.deepEqual(prepared.audits, [])
  }, { sameCheck })
})

test('submit recomputes each first look from its stored answers: a relabelled look and a DIFF with nothing scored are refused', async () => {
  // Rewrites seller 1's file and its hash in the summary, as a hand-edited evidence file would be.
  const relabel = (change: (evidence: { result: { verdict: string; parsedProbeCount: number }; exchanges: unknown[] }) => void) => async (evidenceDir: string) => {
    const manifest = await readVerifierRunManifest(evidenceDir, 'run-1')
    const summaryPath = manifest.models[0]!.summaryPath
    const summary = JSON.parse(await readFile(summaryPath, 'utf8')) as { results: Array<{ agentId: string; evidencePath: string; evidenceHash: string; status: string; questionsStatus?: string }> }
    const target = summary.results.find((result) => result.agentId === '1')!
    const evidence = JSON.parse(await readFile(target.evidencePath, 'utf8')) as Parameters<typeof change>[0]
    change(evidence)
    await writeFile(target.evidencePath, canonicalJsonStringify(evidence))
    target.evidenceHash = canonicalHashBytes32(evidence)
    target.status = evidence.result.verdict
    target.questionsStatus = evidence.result.verdict
    await writeFile(summaryPath, JSON.stringify(summary))
  }
  const rows = [audit('1', sellers[0]!, 'model-a'), audit('2', sellers[1]!, 'model-a')]
  // A decisive SAME relabelled UNDETERMINED (withheld): refused.
  await withRun(rows, async ({ prepared }) => {
    assert.match(prepared.excluded.find((entry) => entry.agentId === '1')!.reason, /the questions' first look says UNDETERMINED, but its stored answers give SAME/)
  }, { tamper: relabel((evidence) => { evidence.result.verdict = 'UNDETERMINED' }) })
  // A questions DIFF with nothing scored: refused.
  await withRun(rows, async ({ prepared }) => {
    assert.match(prepared.excluded.find((entry) => entry.agentId === '1')!.reason, /the questions' first look says DIFF, but its stored answers give UNDETERMINED/)
  }, { tamper: relabel((evidence) => { evidence.result.verdict = 'DIFF'; evidence.exchanges = []; evidence.result.parsedProbeCount = 0 }) })
})

test('rejects runs without a numeric on-chain epoch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-model-audit-'))
  try {
    const evidenceDir = join(directory, 'evidence')
    const banksDir = join(directory, 'banks')
    const manifest = await writeSignedAuditRun({
      evidenceDir, banksDir, runId: 'run-1', epoch: '2026-10-07', auditor, audits: [audit('1', sellers[0]!, 'model-a')],
      epochSource: 'utc-day',
    })
    await assert.rejects(prepareModelAudits({
      evidenceDir, banksDir, manifest, auditor: auditor.address,
      resolveAgentOwner: async () => randomWallet().address, config: FIXTURE_CONFIG,
    }), /only on-chain epochs/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('written evidence round-trips to the same contract call, and the ledger is bound to its run', async () => {
  await withRun([audit('1', sellers[0]!, 'model-a', 'UNDETERMINED')], async ({ evidenceDir, prepared }) => {
    const [entry] = prepared.audits as [PreparedModelAudit]
    await writeModelAuditEvidence(entry)
    const evidence = await readModelAuditEvidence(entry.evidencePath, entry.evidenceHash)
    const rebuilt = preparedFromEvidence(entry.key, entry.evidencePath, evidence)
    assert.deepEqual(rebuilt.results, entry.results)
    assert.equal(rebuilt.evidenceHash, entry.evidenceHash)
    assert.equal(rebuilt.expectedEpoch, 7n)
    await assert.rejects(readModelAuditEvidence(entry.evidencePath, `0x${'00'.repeat(32)}`), /hash mismatch/)

    const binding = { runId: 'run-1', epoch: '7', auditor: auditor.address, chainId: 31337n, contract: `0x${'aa'.repeat(20)}` }
    const path = modelAuditLedgerPath(evidenceDir, 'run-1', 31337n, binding.contract)
    const ledger = await readModelAuditLedger(path, binding)
    assert.deepEqual(ledger.models, {})
    await writeModelAuditLedger(path, ledger)
    await assert.rejects(readModelAuditLedger(path, { ...binding, epoch: '8' }), /another run/)

    // A damaged one is started again: what it knew is read from the chain before anything is sent.
    await writeFile(path, '{"version":1,"mod')
    assert.deepEqual((await readModelAuditLedger(path, binding)).models, {})
    const kept = (await readdir(dirname(path))).filter((name) => name.includes('.damaged-'))
    assert.equal(kept.length, 1)
    assert.deepEqual((await readModelAuditLedger(path, binding)).models, {}, 'it is out of the way')
  })
})

test('evidence lists, copies, and round-trips the bank\'s raw reference exchanges', async () => {
  const upstream = {
    name: 'referenceEndpoint', type: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'model-a',
    protocol: 'openai-chat-completions', request: { overrides: {}, omissions: [] }, providerPin: null,
  }
  const raw = Buffer.from(JSON.stringify({ kind: 'antseed-reference-exchanges', exchanges: [] }))
  const sha256 = `sha256:${createHash('sha256').update(raw).digest('hex')}`
  await withRun([audit('1', sellers[0]!, 'model-a')], async ({ prepared }) => {
    const [entry] = prepared.audits as [PreparedModelAudit]
    assert.deepEqual(entry.evidence.referenceEvidence, [{
      referenceId: `0x${'cd'.repeat(32)}`,
      path: 'reference-evidence/cdcdcdcdcdcdcdcd.exchanges.json',
      sha256,
      upstream,
      exchangeCount: 0,
    }])
    assert.deepEqual(modelAuditUpstreams(entry), [upstream])
    await writeModelAuditEvidence(entry)
    const copied = entry.referenceEvidence[0]!.path
    assert.equal((await readFile(copied)).equals(raw), true)
    const evidence = await readModelAuditEvidence(entry.evidencePath, entry.evidenceHash)
    const rebuilt = preparedFromEvidence(entry.key, entry.evidencePath, evidence)
    assert.deepEqual(rebuilt.referenceEvidence.map((item) => item.path), [copied])
  }, {
    beforePrepare: async (banksDir) => {
      // The epoch's own bank: a submission publishes its exchange files.
      const bankDirectory = join(banksDir, 'model-a', 'epochs', '7')
      const bankFile = join(bankDirectory, 'bank.json')
      const bank: Record<string, unknown> = { version: 1, kind: 'antseed-kbf-probe-bank', model: 'model-a' }
      await mkdir(join(bankDirectory, 'reference-evidence'), { recursive: true })
      await writeFile(join(bankDirectory, 'reference-evidence', 'cdcdcdcdcdcdcdcd.exchanges.json'), raw)
      bank.referenceExchanges = [{
        referenceId: `0x${'cd'.repeat(32)}`,
        path: 'reference-evidence/cdcdcdcdcdcdcdcd.exchanges.json',
        sha256,
        upstream,
        exchangeCount: 0,
        requestCount: 0,
      }]
      await writeFile(bankFile, JSON.stringify(bank))
    },
  })
})

test('a DIFF is submitted as found, for another auditor to confirm', async () => {
  await withRun([
    audit('1', sellers[0]!, 'model-a', 'DIFF'),
    audit('2', sellers[1]!, 'model-a'),
  ], async ({ prepared }) => {
    const [entry] = prepared.audits as [PreparedModelAudit]
    assert.deepEqual(entry.results.map((result) => [result.agentId, result.verdict]), [
      [1n, VERIFIER_VERDICT.DIFF],
      [2n, VERIFIER_VERDICT.SAME],
    ])
    assert.deepEqual(prepared.excluded, [])
  })
})

test('a tokenizer pre-check DIFF is submitted with its reason and its evidence, beside its own questions\' verdict', async () => {
  await withRun([
    { ...audit('1', sellers[0]!, 'model-a', 'DIFF'), tokenizerMismatch: true },
    audit('2', sellers[1]!, 'model-a'),
  ], async ({ prepared }) => {
    const [entry] = prepared.audits as [PreparedModelAudit]
    assert.deepEqual(entry.results.map((result) => [result.agentId, result.verdict]), [
      [1n, VERIFIER_VERDICT.DIFF],
      [2n, VERIFIER_VERDICT.SAME],
    ])
    assert.deepEqual(prepared.excluded, [])
    const [diff, same] = entry.evidence.results as [ModelAuditSellerResultV1, ModelAuditSellerResultV1]
    assert.match(diff.verdictReason!, /^tokenizer pre-check \(tokenizer-precheck-v1\): the seller signed \d+\/\d+\/\d+ input tokens/)
    // Its questions were asked beside the mismatch and passed: the questions' own verdict is published apart.
    assert.ok((diff.stats.targetTotal ?? 0) > 0)
    assert.equal(diff.questionsVerdict, 'SAME')
    assert.deepEqual([diff.flaggedBy, diff.passedBy], [['tokens'], ['kbf']])
    assert.equal(same.verdictReason, null)
    // The seller's evidence file, with the signed responses the DIFF rests on, is published with the audit.
    assert.equal(entry.auditEvidencePaths.length, 2)
    const published = JSON.parse(await readFile(entry.auditEvidencePaths[0]!, 'utf8')) as {
      exchanges: unknown[]
      tokenizerPrecheck: { outcome: string; rounds: Array<{ seller: Array<{ base: { responseAuth: { status: string } } }> }> }
    }
    assert.ok(published.exchanges.length > 0)
    assert.equal(published.tokenizerPrecheck.outcome, 'mismatch')
    assert.deepEqual(
      published.tokenizerPrecheck.rounds.map((round) => round.seller.map((ask) => ask.base.responseAuth.status)),
      [['verified', 'verified'], ['verified', 'verified'], ['verified', 'verified']],
    )
  })
})

test('a pre-check DIFF whose counts are not the ones the seller signed is left out, and the model\'s other sellers still go', async () => {
  await withRun([
    { ...audit('1', sellers[0]!, 'model-a', 'DIFF'), tokenizerMismatch: true },
    audit('2', sellers[1]!, 'model-a'),
  ], async ({ prepared }) => {
    const [entry] = prepared.audits as [PreparedModelAudit]
    assert.deepEqual(entry.results.map((result) => result.agentId), [2n])
    assert.equal(prepared.excluded.length, 1)
    assert.match(prepared.excluded[0]!.reason, /invalid audit evidence: tokenizer pre-check round 2: the seller's input tokens are not the ones in its signed responses/)
  }, {
    // The evidence is rewritten as a valid file with a matching hash: only the pre-check's own check can tell.
    tamper: async (evidenceDir) => {
      const manifest = await readVerifierRunManifest(evidenceDir, 'run-1')
      const summaryPath = manifest.models[0]!.summaryPath
      const summary = JSON.parse(await readFile(summaryPath, 'utf8')) as {
        results: Array<{ agentId: string; evidencePath: string; evidenceHash: string }>
      }
      const target = summary.results.find((result) => result.agentId === '1')!
      const evidence = JSON.parse(await readFile(target.evidencePath, 'utf8')) as {
        tokenizerPrecheck: { rounds: Array<{ seller: Array<{ probed: { signedInputTokens: number }; delta: number }> }> }
      }
      evidence.tokenizerPrecheck.rounds[1]!.seller[0]!.probed.signedInputTokens += 25
      evidence.tokenizerPrecheck.rounds[1]!.seller[0]!.delta += 25
      await writeFile(target.evidencePath, canonicalJsonStringify(evidence))
      target.evidenceHash = canonicalHashBytes32(evidence)
      await writeFile(summaryPath, JSON.stringify(summary))
    },
  })
})

test('a pre-check DIFF that no other seller of the model backs, or whose summary names other counts, is left out', async () => {
  type Stored = {
    tokenizerPrecheck: {
      rounds: Array<{ seller: Array<{ delta: number }> }>
      crowd: { deltas: Array<number | null>; measured: number; agree: number; largestGroup: number; groupDelta: number | null; corroborated: boolean; outvoted: boolean; backers: unknown[] }
    }
  }
  const rewritten = (change: (evidence: Stored, result: { tokenizerPrecheck: { sellerTokens: number[] } }) => void) => async (evidenceDir: string) => {
    const manifest = await readVerifierRunManifest(evidenceDir, 'run-1')
    const summaryPath = manifest.models[0]!.summaryPath
    const summary = JSON.parse(await readFile(summaryPath, 'utf8')) as {
      results: Array<{ agentId: string; evidencePath: string; evidenceHash: string; tokenizerPrecheck: { sellerTokens: number[] } }>
    }
    const target = summary.results.find((result) => result.agentId === '1')!
    const evidence = JSON.parse(await readFile(target.evidencePath, 'utf8')) as Stored
    change(evidence, target)
    await writeFile(target.evidencePath, canonicalJsonStringify(evidence))
    target.evidenceHash = canonicalHashBytes32(evidence)
    await writeFile(summaryPath, JSON.stringify(summary))
  }
  const audits = [
    { ...audit('1', sellers[0]!, 'model-a', 'DIFF'), tokenizerMismatch: true },
    audit('2', sellers[1]!, 'model-a'),
  ]
  // The crowd is this seller alone, with tallies that follow from it: nothing in the run backs the reference.
  await withRun(audits, async ({ prepared }) => {
    assert.deepEqual((prepared.audits as [PreparedModelAudit])[0].results.map((result) => result.agentId), [2n])
    assert.match(prepared.excluded[0]!.reason, /invalid audit evidence: tokenizer pre-check outcome mismatch does not follow from its rounds \(inconclusive\)/)
  }, {
    tamper: rewritten((evidence) => {
      const own = evidence.tokenizerPrecheck.rounds[0]!.seller[0]!.delta
      evidence.tokenizerPrecheck.crowd = {
        ...evidence.tokenizerPrecheck.crowd, deltas: [own], measured: 1, agree: 0, largestGroup: 1, groupDelta: own, corroborated: false, backers: [],
      }
    }),
  })
  // Tallies that say two sellers back the reference, without their signed pairs.
  await withRun(audits, async ({ prepared }) => {
    assert.match(prepared.excluded[0]!.reason, /invalid audit evidence: tokenizer pre-check crowd counts 2 seller\(s\) on the reference's count but holds the signed answers of 0/)
  }, {
    tamper: rewritten((evidence) => { evidence.tokenizerPrecheck.crowd.backers = [] }),
  })
  // A crowd that claims a backing seller its differences do not hold.
  await withRun(audits, async ({ prepared }) => {
    assert.match(prepared.excluded[0]!.reason, /invalid audit evidence: tokenizer pre-check crowd does not follow from its differences/)
  }, {
    tamper: rewritten((evidence) => {
      const own = evidence.tokenizerPrecheck.rounds[0]!.seller[0]!.delta
      evidence.tokenizerPrecheck.crowd.deltas = [own, own, own]
    }),
  })
  // The summary's counts, which the report and the overview print, are the evidence's.
  await withRun(audits, async ({ prepared }) => {
    assert.match(prepared.excluded[0]!.reason, /invalid audit evidence: the summary's tokenizer pre-check is not the one in its evidence/)
  }, { tamper: rewritten((_evidence, result) => { result.tokenizerPrecheck.sellerTokens[0]! += 40 }) })
})

test('submits every result of a seller\'s services: the contract counts one SAME bonus per model', async () => {
  const names = ['model-a', 'model-a-fast', 'model-a-alias']
  const sameHashes = names.map((name) => serviceHash(name)).sort()
  await withRun([
    ...names.map((service) => ({ ...audit('1', randomWallet(), 'model-a'), service })),
    { ...audit('1', randomWallet(), 'model-a', 'DIFF'), service: 'model-a-fake' },
    audit('2', sellers[1]!, 'model-a'),
  ], async ({ prepared }) => {
    const [entry] = prepared.audits as [PreparedModelAudit]
    const seller1 = entry.results.filter((result) => result.agentId === 1n)
    assert.deepEqual(seller1.filter((result) => result.verdict === VERIFIER_VERDICT.SAME).map((result) => result.serviceHash), sameHashes)
    assert.deepEqual(seller1.filter((result) => result.verdict === VERIFIER_VERDICT.DIFF).map((result) => result.serviceHash), [serviceHash('model-a-fake')])
    assert.equal(entry.results.filter((result) => result.agentId === 2n).length, 1)
    assert.deepEqual(prepared.excluded, [])
  })
})

test('for the billing audits every service of a seller keeps its row, with what the billing check found, in a file of its own', async () => {
  const seller = sellers[0]!
  const overbilled: FixtureAudit = { ...audit('1', seller, 'model-a', 'DIFF'), questionsVerdict: 'SAME' }
  overbilled.billing = await signedBilling({
    audit: overbilled, behaviour: { protocols: ['anthropic-messages'], cache: 'exact', inflateInput: 1_500, inflateFrom: 2 },
  })
  const rows: FixtureAudit[] = [overbilled, { ...audit('1', sellers[2]!, 'model-a'), service: 'model-a-fast' }, { ...audit('1', sellers[1]!, 'model-a'), service: 'model-a-alias' }]
  await withRun(rows, async ({ prepared }) => {
    const [entry] = prepared.audits as [PreparedModelAudit]
    assert.deepEqual([entry.results.length, prepared.excluded], [3, []])
    assert.match(entry.evidencePath, /_billing\.evidence\.json$/)
    const billingOf = (service: string) => entry.readings![resultTimeKey(1n, serviceHash(service))]!.billing
    assert.ok(billingOf('model-a')!.diffFindings.includes('INFLATED_INPUT'))
    assert.equal(billingOf('model-a-fast'), null, 'no billing check ran')
  }, { evidenceSuffix: ' billing' })
})

test('kbf-extension-v2 close calls get a second extra set and are re-verified from all three evidence files', async () => {
  // 20 probes per set and a clean self-test. 7 wrong is a close call; 7+1 pooled over 40 is still one
  // (p ~0.063), so a third set decides at 0.05: 7+1+0 is SAME (p ~0.073), 7+1+2 is DIFF (p ~0.012).
  // 7+4 is a clear DIFF on the second look (p ~0.003) and needs no third set.
  const reference = referenceFixture('model-a', 20)
  const closeCall = (agentId: string, seller: Wallet, value: NonNullable<FixtureAudit['closeCall']>): FixtureAudit => ({
    ...audit(agentId, seller, 'model-a'), reference, closeCall: { rule: 'kbf-extension-v2', ...value },
  })
  await withRun([
    closeCall('1', sellers[0]!, { firstWrong: 7, extensionWrong: 1, extension2Wrong: 0 }),
    closeCall('2', sellers[1]!, { firstWrong: 7, extensionWrong: 1, extension2Wrong: 2 }),
    closeCall('3', sellers[2]!, { firstWrong: 7, extensionWrong: 4 }),
    closeCall('4', randomWallet(), { firstWrong: 7, extensionWrong: 1 }),
  ], async ({ prepared }) => {
    const [entry] = prepared.audits as [PreparedModelAudit]
    assert.deepEqual(entry.results.map((result) => [result.agentId, result.verdict]), [
      [1n, VERIFIER_VERDICT.SAME],
      [2n, VERIFIER_VERDICT.DIFF],
      [3n, VERIFIER_VERDICT.DIFF],
    ])
    assert.deepEqual(entry.evidence.extensionRule, KBF_EXTENSION_RULE_V2)
    const [same, diff, early] = entry.evidence.results as [ModelAuditSellerResultV1, ModelAuditSellerResultV1, ModelAuditSellerResultV1]
    assert.equal(same.extension?.pooled.extendNext, true)
    assert.equal(same.extension2?.pooled.verdict, 'SAME')
    assert.equal(same.extension2?.pooled.targetHamming, 8)
    assert.equal(same.extension2?.pooled.targetTotal, 60)
    assert.equal(diff.extension2?.pooled.verdict, 'DIFF')
    assert.equal(early.extension?.pooled.verdict, 'DIFF')
    assert.equal(early.extension?.pooled.extendNext, undefined)
    assert.equal(early.extension2, undefined)
    assert.deepEqual(prepared.excluded.map((excluded) => [excluded.agentId, excluded.reason]), [
      ['4', 'close call waiting for its extra questions (fixture: second set not asked); a later run this epoch asks them, so it is not submitted yet'],
    ])
  })
})

test('a second extra set is rejected when the first pooled look was already decided, or reuses probes', () => {
  // Each set stores its answers; its label and numbers are the look those give (7 of 20 wrong is a close call, p ~0.098).
  const evidence = (_label: string, referenceId: string, probeIds: string[], wrong: number) => answeredEvidence(referenceId, probeIds, wrong) as unknown as {
    result: { verdict: 'SAME' | 'DIFF' | 'UNDETERMINED'; stats: FingerprintStats }
  } & Parameters<typeof validateAuditMatchesSummary>[0]
  const ids = (prefix: string) => Array.from({ length: 20 }, (_, index) => `${prefix}${index}`)
  const first = evidence('close call', 'sha256:first', ids('a'), 7)
  const pooledOf = (sets: Array<ReturnType<typeof evidence>>, rule = KBF_EXTENSION_RULE_V2) => pooledCloseCallVerdict(
    { stats: first.result.stats, probeCount: 20 },
    sets.map((set) => ({ stats: set.result.stats, probeCount: 20 })),
    rule,
  )
  const record = (set: ReturnType<typeof evidence>, pooled: ReturnType<typeof pooledOf>) => ({
    rule: 'kbf-extension-v2' as const, status: set.result.verdict, evidencePath: '', evidenceHash: '',
    pooled: { ...pooled.stats, verdict: pooled.verdict as 'SAME', verdictReason: pooled.verdictReason, ...(pooled.extend ? { extendNext: true } : {}) },
  })
  const summary = (extension: unknown, extension2: unknown, status: string) => ({
    peerId: 'aa', service: 'm', agentId: '1', status, decisionRule: 'kbf-extension-v2', stats: first.result.stats,
    extension, extension2,
  }) as unknown as Parameters<typeof validateAuditMatchesSummary>[1]

  // Decided on the second look (7+4: clear DIFF), yet a third set was added.
  const clear1 = evidence('DIFF', 'sha256:x1', ids('b'), 4)
  const late = evidence('SAME', 'sha256:x2', ids('c'), 0)
  const clearPooled = pooledOf([clear1])
  assert.equal(clearPooled.extend, false)
  assert.throws(() => validateAuditMatchesSummary(
    first, summary(record(clear1, clearPooled), record(late, pooledOf([clear1, late])), 'SAME'), clear1, late,
  ), /continuation mismatch|after a decided look|UNKNOWN/)

  // Still a close call after the second look (7+1), but the third set reuses the second's probes.
  const grey1 = evidence('SAME', 'sha256:g1', ids('d'), 1)
  const reused = evidence('SAME', 'sha256:g2', ids('d'), 0)
  assert.throws(() => validateAuditMatchesSummary(
    first, summary(record(grey1, pooledOf([grey1])), record(reused, pooledOf([grey1, reused])), 'SAME'), grey1, reused,
  ), /reused probes/)

  // A second set without its evidence file.
  assert.throws(() => validateAuditMatchesSummary(
    first, summary(record(grey1, pooledOf([grey1])), record(reused, pooledOf([grey1, reused])), 'SAME'), grey1, null,
  ), /second extension evidence missing/)
})

test('close calls are submitted on the pooled verdict, re-verified from both evidence files', async () => {
  // 20 probes and a clean self-test: p0 ~0.206, so 7 wrong is a close call (p ~0.098).
  // Pooled over 40 probes (p0 ~0.109): 7+1 wrong is SAME (p ~0.063), 7+8 wrong is DIFF.
  const reference = referenceFixture('model-a', 20)
  const closeCall = (agentId: string, seller: Wallet, value: NonNullable<FixtureAudit['closeCall']>): FixtureAudit => ({
    ...audit(agentId, seller, 'model-a'), reference, closeCall: value,
  })
  await withRun([
    closeCall('1', sellers[0]!, { firstWrong: 7, extensionWrong: 1 }),
    closeCall('2', sellers[1]!, { firstWrong: 7, extensionWrong: 8 }),
    closeCall('3', sellers[2]!, { firstWrong: 7, extensionWrong: 8 }),
    closeCall('4', randomWallet(), { firstWrong: 7 }),
  ], async ({ prepared }) => {
    const [entry] = prepared.audits as [PreparedModelAudit]
    assert.deepEqual(entry.results.map((result) => [result.agentId, result.verdict]), [
      [1n, VERIFIER_VERDICT.SAME],
      [2n, VERIFIER_VERDICT.DIFF],
      [3n, VERIFIER_VERDICT.DIFF],
    ])
    assert.deepEqual(entry.evidence.extensionRule, KBF_EXTENSION_RULE_V1)
    const [same, diff] = entry.evidence.results as [ModelAuditSellerResultV1, ModelAuditSellerResultV1]
    assert.equal(same.extension?.pooled.verdict, 'SAME')
    assert.equal(same.extension?.pooled.targetHamming, 8)
    assert.equal(same.extension?.pooled.targetTotal, 40)
    assert.ok(same.extension!.firstLook.pValue! >= 0.005 && same.extension!.firstLook.pValue! < 0.2)
    assert.equal(diff.extension?.pooled.verdict, 'DIFF')
    // Fixture sellers share probe sets: the first set and the extension are two references.
    assert.equal(entry.evidence.references.length, 2)
    assert.equal(entry.auditEvidencePaths.length, 6)
    assert.ok(entry.auditEvidencePaths.some((path) => path.includes('/extensions/')))
    assert.deepEqual(prepared.excluded.map((exclusion) => [exclusion.agentId, exclusion.reason.split(' (')[0]]).sort(), [
      ['4', 'close call waiting for its extra questions'],
    ])
  })
})

test('an open audit window submits nothing; a closed one submits its sellers, open close calls as UNDETERMINED, a confirmation\'s close call waits for its extra questions', async () => {
  const reference = referenceFixture('model-a', 20)
  const late = randomWallet()
  const audits: FixtureAudit[] = [
    audit('1', sellers[0]!, 'model-a'),
    { ...audit('2', sellers[1]!, 'model-a'), reference, closeCall: { firstWrong: 7 } },
    audit('3', late, 'model-a', 'DIFF'),
    audit('4', sellers[2]!, 'model-b'),
  ]
  const window = (state: 'open' | 'closed') => async (model: string) => (model === 'model-a'
    ? { state, sellers: [peerIdOf(sellers[0]!), peerIdOf(sellers[1]!)].map((peer) => peer.replace(/^0x/i, '').toLowerCase()) }
    : null)
  await withRun(audits, async ({ prepared }) => {
    // model-b has no window (a confirmation model): submitted as before.
    assert.deepEqual(prepared.audits.map((entry) => entry.key), ['model-b'])
    assert.equal(prepared.excluded.filter((entry) => /audit window is still open/.test(entry.reason)).length, 3)
    // Held for later this epoch, so a submit that sends nothing does not count the run as submitted.
    assert.equal(prepared.heldBack.filter(({ detail }) => /^model-a .*: its audit window is still open$/.test(detail)).length, 3)
  }, { auditWindow: window('open') })
  // A confirmation on the model waits for the window too: its evidence would publish the window's questions.
  await withRun([{ ...audit('1', sellers[0]!, 'model-a', 'DIFF'), confirmsDiff: true }], async ({ prepared }) => {
    assert.deepEqual(prepared.audits, [])
    assert.match(prepared.excluded[0]!.reason, /a confirmation on a model whose audit window is still open: it is submitted when the window closes/)
  }, { auditWindow: window('open') })
  await withRun(audits, async ({ prepared }) => {
    const entry = prepared.audits.find((value) => value.key === 'model-a')!
    assert.deepEqual(entry.results.map((result) => [result.agentId, result.verdict]), [
      [1n, VERIFIER_VERDICT.SAME],
      [2n, VERIFIER_VERDICT.UNDETERMINED],
    ])
    assert.deepEqual(prepared.excluded.map((exclusion) => [exclusion.agentId, exclusion.reason.split(' (')[0]]), [
      ['3', 'not in this epoch\'s audit window'],
    ])
    // The open close call is published as closed: a confirmer reads its questions as undecided, not as still waiting.
    const closed = entry.evidence.results.find((result) => result.agentId === '2')!
    assert.deepEqual([closed.questionsVerdict, closed.questionsClosed], ['UNDETERMINED', true])
    const files = await Promise.all(entry.auditEvidencePaths.map(async (path) => JSON.parse(await readFile(path, 'utf8')) as ProxyAuditEvidenceV1))
    const sellerFile = files.find((file) => file.target?.agentId === '2')!
    assert.deepEqual(adjudicateQuestions({ evidence: sellerFile, extraSets: [], decisionRule: closed.decisionRule, closed: true }), { verdict: 'UNDETERMINED', pending: false })
    assert.equal(adjudicateQuestions({ evidence: sellerFile, extraSets: [], decisionRule: closed.decisionRule, closed: false }).pending, true,
      'without its published closure the same file still waits for an extra set')
  }, { auditWindow: window('closed') })
  // A confirmation's close call is not the window's: it still gets its extra questions after the window
  // closed, so it waits for them instead of going out as UNDETERMINED.
  await withRun([{ ...audit('1', sellers[0]!, 'model-a', 'DIFF'), reference, closeCall: { firstWrong: 7 }, confirmsDiff: true }], async ({ prepared }) => {
    assert.deepEqual(prepared.audits, [])
    assert.deepEqual(prepared.excluded.map((exclusion) => [exclusion.agentId, exclusion.reason.split(' (')[0]]), [
      ['1', 'close call waiting for its extra questions'],
    ])
  }, { auditWindow: window('closed') })
})

test('tampered pooled statistics or a reused extension probe are rejected', async () => {
  const reference = referenceFixture('model-a', 20)
  await withRun([
    { ...audit('1', sellers[0]!, 'model-a'), reference, closeCall: { firstWrong: 7, extensionWrong: 1 } },
    { ...audit('2', sellers[1]!, 'model-a'), reference, closeCall: { firstWrong: 7, extensionWrong: 1 } },
  ], async ({ prepared }) => {
    assert.equal(prepared.audits.length, 0)
    const reasons = prepared.excluded.map((exclusion) => [exclusion.agentId, exclusion.reason]).sort()
    assert.match(reasons[0]![1]!, /pooled (statistics|verdict)/)
    assert.match(reasons[1]![1]!, /verdict mismatch/)
  }, {
    tamper: async (evidenceDir) => {
      const manifest = await readVerifierRunManifest(evidenceDir, 'run-1')
      const path = manifest.models[0]!.summaryPath
      const summary = JSON.parse(await readFile(path, 'utf8')) as {
        results: Array<{ agentId: string; status: string; extension: { pooled: { targetHamming: number; verdict: string } } }>
      }
      // Seller 1 claims fewer pooled mismatches; seller 2 claims DIFF on a SAME pool.
      summary.results.find((result) => result.agentId === '1')!.extension.pooled.targetHamming = 2
      const second = summary.results.find((result) => result.agentId === '2')!
      second.status = 'DIFF'
      await writeFile(path, JSON.stringify(summary))
    },
  })
})


/**
 * A seller file whose questions are stored as answers: `wrong` of its probes answered wrong, a clean self-test, and its
 * label and statistics the look those answers give, as a run writes them (readers recompute both).
 */
function answeredEvidence(referenceId: string, probeIds: readonly string[], wrong: number, extra: Record<string, unknown> = {}) {
  const matches = probeIds.map((_, index) => (index < wrong ? 0 : 1) as 0 | 1)
  const computed = computeKbfVerdict({
    selfHamming: 0, selfTotal: probeIds.length, targetMatchVector: matches,
    minCoverage: KBF_AUDIT_VERIFY_OPTIONS.minCoverage, minDiffCoverage: KBF_AUDIT_VERIFY_OPTIONS.minDiffCoverage,
  })
  return {
    target: { peerId: 'aa', service: 'm', agentId: '1' },
    tests: 'all-tests-v1',
    reference: {
      referenceId, probes: probeIds.map((id) => ({ id })),
      selfTest: { outcomes: probeIds.map((id) => ({ probeId: id, answers: [1], matches: [1] })) },
    },
    exchanges: [{
      batchIndex: 0, status: 'succeeded', probeIds: [...probeIds], answers: probeIds.map(() => 1), matches,
      responseAuth: { status: 'verified' },
    }],
    result: { verdict: computed.verdict, stats: { ...computed.stats, selfCoverage: 1 } },
    ...extra,
  } as unknown as Parameters<typeof validateAuditMatchesSummary>[0]
}

/**
 * A set of 100 questions: one batch of 60 answered, 30 of them wrong; one batch of 40 that failed whole. No self-test
 * error. Coverage 0.6: under the 0.8 a plain DIFF needs, decisive at kbf-coverage-v1's bar.
 */
function partlyAnsweredEvidence(referenceId: string, label: string, coverageRule?: string) {
  const ids = Array.from({ length: 100 }, (_, index) => `${referenceId}-p${index}`)
  const answered = ids.slice(0, 60), lost = ids.slice(60)
  const matches = answered.map((_, index) => (index < 30 ? 0 : 1) as 0 | 1)
  const stats = computeKbfVerdict({
    selfHamming: 0, selfTotal: 100, targetMatchVector: [...matches, ...lost.map(() => null)],
    minCoverage: KBF_AUDIT_VERIFY_OPTIONS.minCoverage, minDiffCoverage: KBF_AUDIT_VERIFY_OPTIONS.minDiffCoverage,
  }).stats
  return {
    target: { peerId: 'aa', service: 'm', agentId: '1' },
    tests: 'all-tests-v1',
    reference: {
      referenceId, probes: ids.map((id) => ({ id })),
      selfTest: { outcomes: ids.map((id) => ({ probeId: id, answers: [1], matches: [1] })) },
    },
    exchanges: [
      { batchIndex: 0, status: 'succeeded', probeIds: answered, answers: answered.map(() => 1), matches, responseAuth: { status: 'verified' } },
      { batchIndex: 1, status: 'failed', probeIds: lost, answers: lost.map(() => null), matches: lost.map(() => null), responseAuth: { status: 'missing' } },
    ],
    result: { verdict: label, parsedProbeCount: 60, stats: { ...stats, selfCoverage: 1 }, ...(coverageRule !== undefined ? { coverageRule } : {}) },
  } as unknown as Parameters<typeof adjudicateQuestions>[0]['evidence']
}

test('a stored look is judged again by the coverage rule it names: submit and the confirmer keep an old look\'s judgment', () => {
  // `adjudicateQuestions` is what submit's evidence check and the confirmer's read of published evidence both call.
  const judge = (evidence: ReturnType<typeof partlyAnsweredEvidence>) => adjudicateQuestions({ evidence, extraSets: [], decisionRule: 'kbf-extension-v2', closed: false })
  // A look made before the coverage rule names none: UNDETERMINED as it was stored, and never re-read as DIFF.
  assert.deepEqual(judge(partlyAnsweredEvidence('sha256:a', 'UNDETERMINED')), { verdict: 'UNDETERMINED', pending: false })
  assert.throws(() => judge(partlyAnsweredEvidence('sha256:a', 'DIFF')), /the questions' first look says DIFF, but its stored answers give UNDETERMINED/)
  // The same answers under kbf-coverage-v1: DIFF, and an UNDETERMINED label for them is refused as a withheld look.
  assert.deepEqual(judge(partlyAnsweredEvidence('sha256:a', 'DIFF', 'kbf-coverage-v1')), { verdict: 'DIFF', pending: false })
  assert.throws(() => judge(partlyAnsweredEvidence('sha256:a', 'UNDETERMINED', 'kbf-coverage-v1')), /the questions' first look says UNDETERMINED, but its stored answers give DIFF/)
  // A rule this verifier does not know is never replaced by one it does.
  assert.throws(() => judge(partlyAnsweredEvidence('sha256:a', 'DIFF', 'kbf-coverage-v9')), /unknown coverage rule "kbf-coverage-v9"/)
  // Every set of a close call is decided by its first set's coverage rule.
  const extra = [{ record: { rule: 'kbf-extension-v2', pooled: { verdict: 'DIFF' } } as never, evidence: partlyAnsweredEvidence('sha256:b', 'UNDETERMINED') }]
  assert.throws(() => adjudicateQuestions({ evidence: partlyAnsweredEvidence('sha256:a', 'DIFF', 'kbf-coverage-v1'), extraSets: extra, decisionRule: 'kbf-extension-v2', closed: false }),
    /an extra set decided by another coverage rule than its first set/)
})

test('a close call is checked against the close-call rule', () => {
  const ids = Array.from({ length: 10 }, (_, index) => `p${index}`)
  // Every answer right: a clear SAME, so it must not have been extended.
  const first = answeredEvidence('sha256:a', ids, 0)
  const extensionEvidence = answeredEvidence('sha256:b', ids.map((id) => `x${id}`), 0)
  const result = {
    peerId: 'aa', service: 'm', agentId: '1', status: 'SAME', decisionRule: 'kbf-extension-v1',
    extension: { rule: 'kbf-extension-v1', status: 'SAME', pooled: { verdict: 'SAME' } },
  } as unknown as Parameters<typeof validateAuditMatchesSummary>[1]
  assert.throws(() => validateAuditMatchesSummary(first, result, extensionEvidence), /not a close call/)
})

test('both readers refuse an extra set that stores a test record or names no format', () => {
  const first = {
    target: { peerId: 'aa', service: 'm', agentId: '1' },
    tests: 'all-tests-v1',
    reference: { referenceId: 'sha256:a', probes: [{ id: 'p1' }] },
    exchanges: [],
    result: { verdict: 'UNDETERMINED', stats: { pValueBinomial: 0.5, targetCoverage: 1, selfHamming: 0, selfTotal: 10, targetHamming: 0, targetTotal: 10, selfCoverage: 1, p0Cp99: 0.3 } },
  } as unknown as Parameters<typeof adjudicateQuestions>[0]['evidence']
  const set = (extra: Record<string, unknown>) => [{ record: { rule: 'kbf-extension-v2', pooled: { verdict: 'SAME' } } as never, evidence: { ...first, reference: { referenceId: 'sha256:b', probes: [{ id: 'p2' }] }, ...extra } as never }]
  // `adjudicateQuestions` is what submit and the confirmer's read both call on extra sets.
  assert.throws(() => adjudicateQuestions({ evidence: first, extraSets: set({ outputCap: { outcome: 'flag' } }), decisionRule: 'kbf-extension-v2', closed: false }), /stores a test record/)
  assert.throws(() => adjudicateQuestions({ evidence: first, extraSets: set({ tests: undefined }), decisionRule: 'kbf-extension-v2', closed: false }), /does not name the all-tests format/)
  assert.throws(() => adjudicateQuestions({ evidence: first, extraSets: set({}), decisionRule: 'kbf-extension-v2', closed: false }), /not a close call|extension/, 'past the form, the close-call rule still applies')
})

test('evidence prepared again after its question set is retired is byte-identical, questionSelection included', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-model-audit-retired-set-'))
  try {
    const evidenceDir = join(directory, 'evidence')
    const banksDir = join(directory, 'banks')
    const set = await writeCalibratedEpochSet({ banksDir, model: 'model-a', epoch: '7', reference: referenceFixture('model-a', 300) })
    const manifest = await writeSignedAuditRun({
      evidenceDir, banksDir, runId: 'run-1', epoch: '7', auditor,
      audits: [{ ...audit('1', sellers[0]!, 'model-a'), reference: set.reference }],
    })
    const prepare = async () => {
      const prepared = await prepareModelAudits({
        evidenceDir, banksDir, manifest, auditor: auditor.address, config: FIXTURE_CONFIG,
        resolveAgentOwner: async () => sellers[2]!.address,
      })
      return prepared.audits[0]!
    }
    const before = await prepare()
    assert.deepEqual(before.evidence.questionSelection, {
      method: EPOCH_QUESTION_SET_METHOD,
      referenceId: set.reference.referenceId,
      extensionReferenceIds: [set.extensions[0]!.referenceId],
      calibration: set.calibration,
    })
    const retired = await retireEpochQuestionSet({
      banksDir, model: 'model-a', epoch: '7', runId: 'submit-run',
      published: {
        referenceIds: before.evidence.references.map((reference) => reference.referenceId),
        exchanges: (before.evidence.referenceEvidence ?? []).map(({ referenceId, sha256 }) => ({ referenceId, sha256 })),
      },
    })
    const after = await prepare()
    assert.deepEqual(after.evidence, before.evidence)
    assert.equal(after.evidenceHash, before.evidenceHash)
    assert.deepEqual(retired, { retired: true })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a close call asked on a set a submit has since published is submitted UNDETERMINED; one on the current set still waits', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-model-audit-published-close-call-'))
  try {
    const evidenceDir = join(directory, 'evidence')
    const banksDir = join(directory, 'banks')
    const first = await writeCalibratedEpochSet({ banksDir, model: 'model-a', epoch: '7', reference: referenceFixture('model-a', 300) })
    const manifestOf = (runId: string, audits: FixtureAudit[]) => writeSignedAuditRun({ evidenceDir, banksDir, runId, epoch: '7', auditor, audits })
    const prepare = async (manifest: Awaited<ReturnType<typeof manifestOf>>, hold: string | null = null) => prepareModelAudits({
      evidenceDir, banksDir, manifest, auditor: auditor.address, config: FIXTURE_CONFIG, resolveAgentOwner: async () => sellers[2]!.address,
      confirmationHold: () => hold,
    })
    const waiting = /^close call waiting for its extra questions/
    const onFirst = await manifestOf('run-1', [{ ...audit('1', sellers[0]!, 'model-a'), reference: first.reference, closeCall: { firstWrong: 9 } }])
    const before = await prepare(onFirst)
    assert.deepEqual(before.audits, [])
    assert.match(before.excluded[0]!.reason, waiting, 'a grey-zone first look')
    // A submit publishes the first set; the next build makes a second one.
    await retireEpochQuestionSet({ banksDir, model: 'model-a', epoch: '7', runId: 'submit', published: { referenceIds: [], exchanges: [] } })
    const second = await writeCalibratedEpochSet({ banksDir, model: 'model-a', epoch: '7', reference: freshReferenceFixture('model-a', 'second', 300) })
    const after = await prepare(onFirst)
    const [entry] = after.audits
    assert.deepEqual(entry?.results.map((result) => [result.agentId, result.verdict]), [[1n, VERIFIER_VERDICT.UNDETERMINED]])
    assert.match(entry!.evidence.results[0]!.outcomeReason!.summary, /its extra questions were published before they could be asked/)
    const onSecond = await manifestOf('run-2', [{ ...audit('2', sellers[1]!, 'model-a'), reference: second.reference, closeCall: { firstWrong: 9 } }])
    const current = await prepare(onSecond)
    assert.deepEqual(current.audits, [])
    assert.match(current.excluded[0]!.reason, waiting)
    // A confirmation's close call on the published set is not submitted: the seller is audited again.
    const confirmation = await manifestOf('run-3', [{
      ...audit('3', sellers[1]!, 'model-a'), reference: first.reference, closeCall: { firstWrong: 9 }, confirmsDiff: true,
    }, audit('1', sellers[0]!, 'model-a')])
    const another = 'a confirmation of another seller waits'
    const held = await prepare(confirmation, another)
    assert.deepEqual(held.audits, [])
    assert.match(held.excluded.find((entry) => entry.agentId === '3')!.reason, /^a confirmation whose extra questions were published before they could be asked: the seller is audited again/)
    assert.ok(held.heldBack.some(({ model, detail }) => model === 'model-a' && detail === 'model-a 3: confirmation audited again on new questions'))
    // Its last attempt, as the merged epoch hands it on once the attempts are used up, is submitted UNDETERMINED.
    const summaryPath = confirmation.models[0]!.summaryPath
    const summary = JSON.parse(await readFile(summaryPath, 'utf8')) as { results: Array<Record<string, unknown>> }
    const last = summary.results.find((result) => result['agentId'] === '3')!
    last['outcomeReason'] = EXTRA_QUESTIONS_PUBLISHED
    await writeFile(summaryPath, JSON.stringify(summary))
    const lastAttempt = await prepare(confirmation, another)
    assert.deepEqual(lastAttempt.audits[0]?.results.map((result) => [result.agentId, result.verdict]), [[3n, VERIFIER_VERDICT.UNDETERMINED]])
    // Its published evidence does not say that a DIFF waits, which the other auditors alone may know.
    assert.deepEqual(lastAttempt.audits[0]?.evidence.excluded, [])
    assert.deepEqual(lastAttempt.excluded.map(({ agentId, reason }) => [agentId, reason]), [['1', `held: ${another}`]])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('an UNDETERMINED first look already sent does not hold back the resumed retry that finished later: its DIFF goes out', async () => {
  // This auditor sent seller 1's first look as UNDETERMINED (its retry was planned); the retry resumed that attempt,
  // keeping its batches (so the same earliest request), and ended DIFF. It finished after the reported audit, even
  // before that report's block: it is sent. An audit that finished before the reported one is held, and said so.
  const ownReport = {
    agentId: 1n, serviceHash: serviceHash('model-a'), auditor: auditor.address, modelHash: modelHash('model-a'),
    verdict: VERIFIER_VERDICT.UNDETERMINED, round: 0, reports: 1, required: 1, blockNumber: 10, logIndex: 1, transactionHash: '0xsent',
  }
  // The caller's on-chain filter: this audit's row replaces the own report only when it finished after the one behind that report.
  const filterWith = (fromLedger: (retryFinished: number) => number | null) => (_model: string, candidates: readonly SubmissionCandidate[]) => (
    Promise.all(candidates.map(async ({ auditedAt }): Promise<AlreadyOnChain> => {
      // The report was mined an hour after the retry finished.
      const reported = await ownReportFinishedAt(ownReport, async () => fromLedger(auditedAt), { blockTimestamp: async () => auditedAt + 3_600 })
      return auditedAt > reported ? false : 'superseded'
    }))
  )
  await withRun([audit('1', sellers[0]!, 'model-a', 'DIFF')], async ({ prepared }) => {
    assert.deepEqual(prepared.audits.flatMap((entry) => entry.results.map((result) => result.verdict)), [VERIFIER_VERDICT.DIFF])
    assert.deepEqual(prepared.alreadyOnChain, [])
    assert.deepEqual(prepared.heldBack, [])
  }, { alreadyOnChain: filterWith((retryFinished) => retryFinished - 600) })
  // The reported audit finished after this one: held, outstanding, and never counted as on chain.
  await withRun([audit('1', sellers[0]!, 'model-a', 'DIFF')], async ({ prepared }) => {
    assert.deepEqual(prepared.audits, [])
    assert.deepEqual(prepared.alreadyOnChain, [])
    assert.ok(prepared.excluded.some((entry) => /held: older than your own report/.test(entry.reason)))
    assert.ok(prepared.heldBack.some(({ detail }) => /a newer audit of this seller is needed/.test(detail)))
  }, { alreadyOnChain: filterWith((retryFinished) => retryFinished + 600) })
  // No ledger knows the report: its block time stands in, and the retry that finished before it is held.
  await withRun([audit('1', sellers[0]!, 'model-a', 'DIFF')], async ({ prepared }) => {
    assert.deepEqual(prepared.audits, [])
  }, { alreadyOnChain: filterWith(() => null) })
})

test('the planner and submit read the same finish time for the audit behind an own report: any run\'s ledger, else the block', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-sent-times-'))
  try {
    const contract = '0x' + 'Ab'.repeat(20)
    const ledgerOf = (models: Record<string, unknown>) => JSON.stringify({ models })
    await mkdir(join(directory, 'submissions', 'run-1'), { recursive: true })
    await mkdir(join(directory, 'submissions', 'run-2'), { recursive: true })
    await mkdir(join(directory, 'submissions', 'run-3'), { recursive: true })
    // One ledger's unknown time (0) never masks another ledger's valid time for the same transaction and row.
    await writeFile(join(directory, 'submissions', 'run-1', `ledger-8453-${contract.toLowerCase()}.json`), ledgerOf({ a: { transactionHash: '0xAA', auditedAt: { '1:0x01': 0 } } }))
    await writeFile(join(directory, 'submissions', 'run-2', `ledger-8453-${contract.toLowerCase()}.json`), '{ damaged')
    await writeFile(join(directory, 'submissions', 'run-3', `ledger-8453-${contract.toLowerCase()}.json`), ledgerOf({ a: { transactionHash: '0xaa', auditedAt: { '1:0x01': 500, '2:0x02': 700 } } }))
    const sent = await sentAuditTimes(directory, 8453n, contract)
    assert.deepEqual(sent.get('0xaa'), { '1:0x01': 500, '2:0x02': 700 })
    const own = { verdict: VERIFIER_VERDICT.UNDETERMINED, round: 0, blockNumber: 9, logIndex: 0, transactionHash: '0xAA' }
    const reader = { blockTimestamp: async () => 900 }
    const fromLedger = async (value: { transactionHash?: string }) => sent.get(value.transactionHash?.toLowerCase() ?? '')?.['1:0x01'] ?? null
    assert.equal(await ownReportFinishedAt(own, fromLedger, reader), 500)
    assert.equal(await ownReportFinishedAt({ ...own, transactionHash: '0xBB' }, fromLedger, reader), 900, 'unknown to every ledger: the block time')
    assert.equal(await ownReportFinishedAt(own, async () => 0, reader), 900, 'an unknown time in a ledger is no time: the block time')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a result\'s finish time is read from its verified evidence; a missing extra set or a changed file gives none, so the planner reopens its report', async () => {
  await withRun([audit('1', sellers[0]!, 'model-a')], async ({ evidenceDir }) => {
    const manifest = await readVerifierRunManifest(evidenceDir, 'run-1')
    const summary = JSON.parse(await readFile(manifest.models[0]!.summaryPath, 'utf8')) as { results: Array<{ evidencePath: string; evidenceHash: string }> }
    const row = summary.results[0]!
    const evidence = JSON.parse(await readFile(row.evidencePath, 'utf8')) as { createdAt: string }
    assert.equal(await auditFinishedAt(row), Date.parse(evidence.createdAt) / 1_000)
    // An extra set the summary names but whose file is gone.
    assert.equal(await auditFinishedAt({ ...row, extension: { evidencePath: join(evidenceDir, 'gone.json'), evidenceHash: row.evidenceHash } }), null)
    // The file is there but is not the one its summary names.
    assert.equal(await auditFinishedAt({ ...row, evidenceHash: '0x' + '00'.repeat(32) }), null)
  })
})

test('the preparation records every row\'s decision with its identity: what it sends, what is on chain, and what it leaves out and why', async () => {
  await withRun([
    audit('1', sellers[0]!, 'model-a'),
    audit('2', sellers[1]!, 'model-a', 'DIFF'),
    audit('3', sellers[2]!, 'model-a'),
  ], async ({ prepared }) => {
    const rows = prepared.decisions.map((row) => `${row.agentId} ${row.decision}${row.reasonCode ? ` ${row.reasonCode}` : ''}`).sort()
    assert.deepEqual(rows, ['1 already-on-chain already-on-chain', '2 send', '3 excluded self-audit'])
    // The sends are exactly the audits' results, and every exclusion has its row.
    const sent = prepared.decisions.filter((row) => row.decision === 'send')
    assert.deepEqual(sent.map((row) => `${row.agentId}:${row.serviceHash}`), prepared.audits.flatMap((entry) => entry.results.map((result) => `${result.agentId}:${result.serviceHash}`)))
    for (const exclusion of prepared.excluded) {
      assert.ok(prepared.decisions.some((row) => row.auditId === exclusion.auditId && row.decision !== 'send'), exclusion.reason)
    }
    assert.ok(prepared.decisions.every((row) => row.serviceHash === serviceHash('model-a') && row.auditId && row.evidenceHash && row.reportKey === null))
  }, {
    owners: { 3: auditor.address },
    alreadyOnChain: async (_model, candidates) => candidates.map((candidate) => candidate.agentId === 1n),
  })
})

test('a malformed row, a held confirmation and a row with a date that is not valid: the preparation goes on, and each is recorded for what it is', async () => {
  let datelessRow: { evidencePath: string; evidenceHash: string } | null = null
  await withRun([audit('1', sellers[0]!, 'model-a'), audit('2', sellers[1]!, 'model-a')], async ({ prepared }) => {
    // The valid row is still prepared: one malformed row never strands the others.
    assert.deepEqual(prepared.audits.flatMap((entry) => entry.results.map((result) => result.agentId)), [1n])
    const byPeer = new Map(prepared.decisions.map((row) => [row.peerId, row]))
    const malformed = byPeer.get('ab'.repeat(20))!
    assert.deepEqual([malformed.decision, malformed.reasonCode, malformed.serviceHash], ['excluded', 'failed', null])
    // A confirmation held to be audited again is a hold for its report, with the report's key.
    const held = byPeer.get('cd'.repeat(20))!
    assert.deepEqual([held.decision, held.reasonCode, held.reportKey], ['held', 'confirmation-reaudit', 'model-a|100|kbf'])
    // A date that is not valid is damaged evidence: left out at prepare, and the planner has no time for it either.
    const dateless = prepared.decisions.find((row) => row.agentId === '2')!
    assert.deepEqual([dateless.decision, dateless.reasonCode], ['excluded', 'invalid-evidence-date'])
    assert.equal(await auditFinishedAt(datelessRow!), null)
  }, {
    tamper: async (evidenceDir) => {
      const manifest = await readVerifierRunManifest(evidenceDir, 'run-1')
      const path = manifest.models[0]!.summaryPath
      const summary = JSON.parse(await readFile(path, 'utf8')) as { results: Array<{ agentId: string; evidencePath: string; evidenceHash: string }>; failures: unknown[] }
      summary.failures.push({ peerId: 'ab'.repeat(20), agentId: null, status: 'FAILED', reason: 'a row with no service' })
      summary.failures.push({
        peerId: 'cd'.repeat(20), agentId: '9', service: 'model-a', status: 'FAILED', reason: 'held: audited again',
        confirming: ['kbf'], confirmingReportedAt: 100, confirmationHeld: true,
      })
      // Seller 2's evidence written again with a date that is not valid, under its new hash.
      const row = summary.results.find((entry) => entry.agentId === '2')!
      const evidence = JSON.parse(await readFile(row.evidencePath, 'utf8')) as Record<string, unknown>
      evidence.createdAt = 12_345
      await writeFile(row.evidencePath, canonicalJsonStringify(evidence))
      row.evidenceHash = canonicalHashBytes32(evidence)
      datelessRow = { evidencePath: row.evidencePath, evidenceHash: row.evidenceHash }
      await writeFile(path, JSON.stringify(summary))
    },
  })
})

test('a dry run marks its prepared file as incomplete first, and writes codes only when it completes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-dry-run-prepared-'))
  try {
    const { dryRunPreparedPath, markDryRunPreparing, writeDryRunPrepared } = await import('./epoch-submission-record.js')
    await writeDryRunPrepared(directory, '7', { runIds: ['old-run'], decisions: [], alreadyOnChain: [] }, new Date('2026-11-01T00:00:00Z'))
    await markDryRunPreparing(directory, '7', ['run-1'], new Date('2026-11-19T00:00:00Z'))
    const marked = JSON.parse(await readFile(dryRunPreparedPath(directory, '7'), 'utf8')) as Record<string, unknown>
    assert.deepEqual([marked.state, marked.runIds, marked.writtenAt, marked.rows], ['incomplete', ['run-1'], '2026-11-19T00:00:00.000Z', []])
    await writeDryRunPrepared(directory, '7', { runIds: ['run-1'], decisions: [], alreadyOnChain: [{ model: 'model-a', count: 1 }] })
    const written = JSON.parse(await readFile(dryRunPreparedPath(directory, '7'), 'utf8')) as Record<string, unknown>
    assert.equal(written.state, 'complete')
    assert.deepEqual(Object.keys(written).sort(), ['alreadyOnChain', 'epoch', 'format', 'rows', 'runIds', 'state', 'version', 'writtenAt'], 'no free text in the file')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
