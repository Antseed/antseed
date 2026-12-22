import type { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { getGlobalOptions } from '../types.js';
import { loadConfig } from '../../../config/loader.js';
import { loadCryptoContext, createDepositsClient, parseUsdcToBaseUnits, formatUsdc } from '../../payment-utils.js';
import { assertBuyerIsAuthorizedWallet } from './authorized-wallet-check.js';

export function registerBuyerWithdrawCommand(buyerCmd: Command): void {
  buyerCmd
    .command('withdraw <amount>')
    .description('Withdraw USDC from the deposits contract (amount in human-readable USDC, e.g. "5" = 5 USDC)')
    .action(async (amount: string) => {
      const globalOpts = getGlobalOptions(buyerCmd);
      const config = await loadConfig(globalOpts.config);

      const payments = config.payments;
      if (!payments?.crypto) {
        console.error(chalk.red('Error: No crypto payment configuration found.'));
        console.error(chalk.dim('Configure payments.crypto in your config file.'));
        process.exit(1);
      }

      let amountBaseUnits: bigint;
      try {
        amountBaseUnits = parseUsdcToBaseUnits(amount);
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
      const { wallet, address } = await loadCryptoContext(globalOpts.dataDir);
      const depositsClient = createDepositsClient(config);

      console.log(chalk.dim(`Wallet: ${address}`));
      console.log(chalk.dim(`Amount: ${formatUsdc(amountBaseUnits)} USDC (${amountBaseUnits} base units)`));

      const spinner = ora('Withdrawing USDC from deposits contract...').start();

      try {
        await assertBuyerIsAuthorizedWallet(depositsClient, address, 'withdraw deposits');
        const txHash = await depositsClient.withdraw(wallet, address, amountBaseUnits);
        spinner.succeed(chalk.green(`Withdrew ${formatUsdc(amountBaseUnits)} USDC`));
        console.log(chalk.dim(`Transaction: ${txHash}`));
      } catch (err) {
        spinner.fail(chalk.red(`Withdrawal failed: ${(err as Error).message}`));
        process.exit(1);
      }
    });
}
