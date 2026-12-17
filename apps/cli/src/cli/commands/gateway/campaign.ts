import type { Command } from 'commander'
import chalk from 'chalk'
import { DEFAULT_BUYER_IDENTITY } from '@antseed/node'
import pkg from '../../../../package.json' with { type: 'json' }
import { loadDefaultBuyerIdentity } from '../../../buyer-identities/store.js'
import { campaignClaim, claimUrl, readCampaign, sendClaim, writeCampaign } from '../../../campaign/claim.js'
import { assertSignerMatchesBuyer } from '../../../gateway/services/wallet-address.js'
import { getGlobalOptions } from '../types.js'
import { addBuyerPortOption, printJson, withGateway } from './shared.js'

interface CampaignOptions {
  confirm: boolean
  decline: boolean
  json: boolean
}

/**
 * `antseed gateway campaign`: shows the campaign code this setup came from and
 * exactly what crediting it sends. Nothing is sent without `--confirm`.
 */
export function registerGatewayCampaignCommand(gateway: Command): void {
  addBuyerPortOption(
    gateway.command('campaign')
      .description('Show the campaign code this setup came from, and credit it (--confirm) or not (--decline)'),
  )
    .option('--confirm', 'send the code, the default wallet address and the CLI version to Antseed\'s Google Analytics, once', false)
    .option('--decline', 'send nothing and stop asking', false)
    .option('--json', 'print machine-readable JSON', false)
    .action(async (options: CampaignOptions, cmd: Command) => {
      if (options.confirm && options.decline) throw new Error('Pass --confirm or --decline, not both.')
      const { dataDir } = getGlobalOptions(cmd)
      const campaign = readCampaign(dataDir)
      const print = (value: Record<string, unknown>, text: string): void => {
        if (options.json) printJson(value)
        else console.log(text)
      }
      if (!campaign) {
        print({ code: null, status: null }, 'This setup has no campaign code. Nothing to send.')
        return
      }
      const { code } = campaign
      if (campaign.status === 'claimed') {
        print({ ...campaign }, `Campaign ${code} is already credited.`)
        return
      }
      if (options.decline) {
        writeCampaign(dataDir, { code, status: 'declined' })
        print({ code, status: 'declined' }, `Campaign ${code} is not credited. Nothing was sent.`)
        return
      }
      if (campaign.status === 'declined' && !options.confirm) {
        print({ ...campaign }, `You chose not to credit campaign ${code}. Nothing was sent.`)
        return
      }

      await withGateway(cmd, async ({ ctx }) => {
        const { identity } = await loadDefaultBuyerIdentity(dataDir)
        if (!identity) throw new Error('This gateway has no wallet yet. Start it first (`antseed gateway start`), then run this again.')
        await assertSignerMatchesBuyer(ctx.buyerAddresses ?? null, DEFAULT_BUYER_IDENTITY, identity.wallet.address)
        const claim = campaignClaim(code, identity, pkg.version)
        if (!options.confirm) {
          print({ code, status: 'pending', sends: claim }, [
            `This setup came from campaign ${chalk.bold(code)}.`,
            "Crediting it sends this to Antseed's Google Analytics, once:",
            `  Campaign code   ${claim.code}`,
            `  Wallet address  ${claim.wallet}`,
            `  CLI version     ${claim.cliVersion}`,
            'Deposits and payments of that wallet are public on Base, so Antseed can count them for the campaign.',
            `Agree: ${chalk.bold('antseed gateway campaign --confirm')}   Don't: ${chalk.bold('antseed gateway campaign --decline')}`,
          ].join('\n'))
          return
        }
        try {
          await sendClaim(claim, identity, { url: claimUrl() })
        } catch (error) {
          throw new Error(`Campaign ${code} was not credited: ${(error as Error).message}. Your gateway is not affected; you can run this again later.`)
        }
        writeCampaign(dataDir, { code, status: 'claimed' })
        print({ code, status: 'claimed' }, chalk.green(`Campaign ${code} is credited.`))
      })
    })
}
