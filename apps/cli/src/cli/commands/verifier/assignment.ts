import chalk from 'chalk'
import Table from 'cli-table3'
import type { Command } from 'commander'
import { loadConfig } from '../../../config/loader.js'
import { assignFirstLooks, auditModelListHash, confirmationAssignments } from '../../../verifier/audit-assignment.js'
import { resolveAuditEpochWindow, type AuditEpochWindow } from '../../../verifier/audit-epoch.js'
import { configuredVerifierModels } from '../../../verifier/model-config.js'
import { getGlobalOptions } from '../types.js'
import { requireVerificationSuite } from '../../payment-utils.js'
import { auditEpochReader } from './run.js'
import { v2ReportSources, v2Rosters } from '../../../verifier/run-chain.js'
import { auditHandovers, heldModelAudits, loadEpochModelAudits, type AuditHandover } from '../../../verifier/audit-handover.js'
import { withChannelReports } from '../../../verifier/channel/reports.js'
import { loadChannelView } from '../../../verifier/channel/view.js'
import { chainNow } from '../../../verifier/chain-clock.js'

interface AssignmentOptions {
  epoch?: string
  epochs?: string
  json?: boolean
}

/** The window of `epoch`, assuming the same epoch length as `current`. */
export function shiftEpochWindow(current: AuditEpochWindow, epoch: bigint): AuditEpochWindow {
  const duration = current.endsAt - current.startedAt
  const offset = Number(epoch - BigInt(current.epoch))
  const startedAt = current.startedAt + offset * duration
  return { epoch: epoch.toString(), startedAt, endsAt: startedAt + duration, source: current.source }
}

export function registerVerifierAssignmentCommand(verifier: Command): void {
  verifier
    .command('assignment')
    .description('Show which models each approved auditor audits this epoch (round robin; every model is audited every epoch)')
    .option('--epoch <n>', 'first epoch to show (default: the current on-chain epoch)')
    .option('--epochs <count>', 'number of epochs to show', '1')
    .option('--json', 'print the assignment as JSON')
    .action(async (options: AssignmentOptions, command: Command) => {
      const globalOptions = getGlobalOptions(command)
      const config = await loadConfig(globalOptions.config)
      const suite = requireVerificationSuite(config)
      await suite.assertWiring()
      const resolved = await resolveAuditEpochWindow(() => auditEpochReader(config))
      if (resolved.window.source !== 'onchain') throw new Error(resolved.warning ?? 'the on-chain epoch is unavailable')
      const count = Number(options.epochs)
      if (!Number.isSafeInteger(count) || count < 1 || count > 100) throw new Error('--epochs must be an integer from 1 to 100')
      if (options.epoch !== undefined && !/^\d+$/.test(options.epoch.trim())) throw new Error('--epoch must be a non-negative integer')
      const first = options.epoch === undefined ? BigInt(resolved.window.epoch) : BigInt(options.epoch.trim())
      const availableModels = configuredVerifierModels(config.verifier)
      // The auditor registry keeps no past epochs: every epoch shown rotates over the auditors approved now, as `verifier run` does.
      const sources = await v2ReportSources(suite, BigInt(resolved.window.epoch), { dataDir: globalOptions.dataDir })
      const rosters = await v2Rosters(suite, first)
      const noAuditors = rosters.flat().length === 0
      const channel = await loadChannelView({ suite, config: config.verifier, dataDir: globalOptions.dataDir, epoch: BigInt(resolved.window.epoch) })
      // Stand-ins exist only in the current epoch: they follow this epoch's audits and how far it has come.
      const [now, audits] = await Promise.all([
        chainNow(suite.provider),
        Promise.all(sources.map((source) => loadEpochModelAudits({
          reader: channel ? withChannelReports(source, channel.reports, { epoch: BigInt(resolved.window.epoch), startedAt: resolved.window.startedAt, endsAt: resolved.window.endsAt }) : source,
          epoch: resolved.window.epoch,
          epochStartedAt: resolved.window.startedAt,
          deploymentBlock: source.deploymentBlock,
        }))),
      ])
      const epochs = Array.from({ length: count }, (_, index) => {
        const window = shiftEpochWindow(resolved.window, first + BigInt(index))
        const preview = window.epoch !== resolved.window.epoch
        // Per contract, over the auditors that can report to it, as `verifier run` does; one model and stand-in listed once.
        const handovers: AuditHandover[] = window.epoch !== resolved.window.epoch
          ? []
          : [...new Map(rosters.flatMap((auditors, index) => auditHandovers({
            auditors,
            epoch: window.epoch,
            availableModels,
            audits: [...audits[index] ?? [], ...channel && sources[index]?.label === 'billing' ? heldModelAudits(channel.reports, auditors, now, window.endsAt) : []],
            epochStartedAt: window.startedAt,
            epochEndsAt: window.endsAt,
            now,
            ...(channel ? { progress: channel.progress, lastPostAt: channel.reports.lastPostAt } : {}),
          })).map((entry) => [`${entry.model}:${entry.standIn}`, entry] as const)).values()]
        return {
          epoch: window.epoch,
          startedAt: new Date(window.startedAt * 1_000).toISOString(),
          preview,
          auditors: noAuditors
            ? []
            : (() => {
              const confirms = rosters.map((auditors) => confirmationAssignments({ auditors, epoch: window.epoch, availableModels }))
              return assignFirstLooks({ rosters, epoch: window.epoch, availableModels })
                .map((entry) => ({
                  auditor: entry.auditor,
                  models: entry.models,
                  confirms: [...new Set(confirms.flatMap((byAuditor) => byAuditor.get(entry.auditor) ?? []))],
                  standsInFor: handovers.filter((handover) => handover.standIn === entry.auditor),
                }))
            })(),
          handovers,
        }
      })
      if (options.json) {
        console.log(JSON.stringify({
          strategy: 'round-robin',
          modelListHash: auditModelListHash(availableModels),
          models: availableModels,
          epochs,
        }, null, 2))
        return
      }
      console.log(chalk.dim(
        `Round robin: every model is audited every epoch, split across the approved auditors. ${availableModels.length} models, `
        + `model list ${auditModelListHash(availableModels).slice(0, 10)} (auditors on another CLI version may differ). `
        + 'A DIFF needs a second auditor: each model\'s confirmer (the next auditor in the rotation) audits the sellers whose DIFF waits for it. '
        + 'A model its auditor has not audited by halfway through the epoch goes to the next active auditor in the rotation (stand-in), sooner when the auditor channel shows that it stopped working.',
      ))
      for (const entry of epochs) {
        console.log(entry.preview
          ? `\nEpoch ${entry.epoch}, from ${entry.startedAt} (with the auditors approved now; an approval or removal changes it)`
          : `\nEpoch ${entry.epoch} (current), started ${entry.startedAt}`)
        if (entry.auditors.length === 0) {
          console.log(chalk.yellow('  no approved auditors'))
          continue
        }
        const current = entry.epoch === resolved.window.epoch
        const table = new Table({ head: ['Auditor', 'Audits', 'Confirms DIFFs on', ...(current ? ['Stands in for'] : [])] })
        for (const row of entry.auditors) {
          table.push([
            row.auditor,
            row.models.join('\n') || chalk.dim('none'),
            row.confirms.join('\n') || chalk.dim('none'),
            ...(current
              ? [row.standsInFor.map((handover) => `${handover.model} (for ${handover.assignedAuditor.slice(0, 10)}…)`).join('\n') || chalk.dim('none')]
              : []),
          ])
        }
        console.log(table.toString())
      }
    })
}
