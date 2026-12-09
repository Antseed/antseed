import type { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { createInterface } from 'node:readline/promises';
import { loadOrCreateIdentity, MAX_SERVICE_NAME_LENGTH } from '@antseed/node';
import { checkSellerReadiness } from '@antseed/node/payments';
import { getGlobalOptions } from '../types.js';
import { loadConfig, saveConfig } from '../../../config/loader.js';
import { ensureDerivedIdentityDisplayName } from '../../../config/identity-display-name.js';
import { assertValidConfig } from '../../../config/validation.js';
import { extendedPricingLines } from '../../../config/pricing-display.js';
import { inlineServiceAliases, sellerStartProblems, sellerUnitPricingProblems, videoOfferedBy } from '../../../config/seller-start.js';
import { TRUSTED_PLUGINS, knownUpstreamModels, requiredUnitBillingProtocol, requiresHttpsBaseUrl, upstreamModelFormat, videoProviderName } from '../../../plugins/registry.js';
import { installPlugin } from '../../../plugins/manager.js';
import type { AntseedConfig, SellerProviderConfig, SellerServiceConfig } from '../../../config/types.js';
import { isImageModelId, isSecureVideoBaseUrl, serviceAliasKey } from '@antseed/provider-core';
import { parseServiceUnitBillingModelsInput } from '../../../config/service-metadata.js';
import { askUntil, promptServiceCapabilities, type Prompt, type ServiceKind } from './capability-prompts.js';
import { createIdentityClient, createStakingClient, normalizeHttpRpcUrl } from '../../payment-utils.js';

export function buildSellerSetupProviderEntry(input: {
  plugin: string;
  baseUrl?: string;
  inputUsdPerMillion?: number;
  outputUsdPerMillion?: number;
  cachedInputUsdPerMillion?: number;
  services?: Record<string, SellerServiceConfig>;
}): SellerProviderConfig {
  const hasDefaults = input.inputUsdPerMillion !== undefined || input.outputUsdPerMillion !== undefined || input.cachedInputUsdPerMillion !== undefined;
  return {
    plugin: input.plugin,
    services: input.services ?? {},
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    ...(hasDefaults
      ? {
          defaults: {
            inputUsdPerMillion: input.inputUsdPerMillion ?? 0,
            outputUsdPerMillion: input.outputUsdPerMillion ?? 0,
            ...(input.cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: input.cachedInputUsdPerMillion } : {}),
          },
        }
      : {}),
  };
}

/**
 * The cache-write prices and context tiers of a provider that setup is about
 * to replace, one line each. Setup asks only for flat prices, so these are
 * shown before they are lost; they can be set again in config.json.
 */
export function setupReplacedExtendedPricing(provider: SellerProviderConfig): string[] {
  const entries: Array<[string, SellerProviderConfig['defaults']]> = [
    ['defaults', provider.defaults],
    ...Object.entries(provider.services ?? {}).map(([id, service]): [string, SellerProviderConfig['defaults']] => [id, service.pricing]),
  ];
  const lines = entries.flatMap(([name, pricing]) => {
    const extended = extendedPricingLines(pricing);
    return extended.length > 0 ? [`${name}: ${extended.join('; ')}`] : [];
  });
  return lines.length > 0
    ? ['Its cache-write and context-tier prices are replaced by this setup (set them again in config.json to keep them):', ...lines]
    : [];
}

/** A typed price: blank is undefined, a non-negative number is itself, anything else is null (ask again). */
export function parsePriceAnswer(text: string): number | undefined | null {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Why a cached-input price can't go with this input price, or null. */
export function setupCachedPriceProblem(cached: number, input: number): string | null {
  return cached > input
    ? `At most the input price ($${input}): buyers skip an offer whose cached input costs more than its input.`
    : null;
}

/**
 * Why the wizard can't take a service ID, or null: longer than a seller announces; with a comma, which splits it in the
 * list its plugin gets; for a plugin that checks its upstream models, differing from one added earlier only by case
 * (it reads aliases case-blind, so the two would share one model).
 */
export function setupServiceIdProblem(pluginName: string, serviceId: string, earlier: readonly string[]): string | null {
  if (serviceId.length > MAX_SERVICE_NAME_LENGTH) return `A service ID is at most ${MAX_SERVICE_NAME_LENGTH} characters, the most a seller announces.`;
  if (serviceId.includes(',')) return 'A service ID can\'t contain a comma: the seller passes its plugin the service IDs as a comma-separated list.';
  if (upstreamModelFormat(pluginName) && serviceId.includes('@')) return `A ${pluginName} service ID can't contain "@", which buyers read as peer@service: name it without "@" (such as qwen-image) and give its model next.`;
  const twin = checksUpstreamModels(pluginName) && earlier.find((id) => id !== serviceId && serviceAliasKey(id) === serviceAliasKey(serviceId));
  return twin ? `${serviceId} differs from ${twin}, added already, only by case; the two would share one model alias.` : null;
}

/**
 * Whether a plugin refuses to start on an upstream model it does not take (one outside its known models, or of another
 * form): it reads its aliases case-blind, and its services are mapped all in the config or all in the environment.
 */
function checksUpstreamModels(pluginName: string): boolean {
  return knownUpstreamModels(pluginName) !== undefined || upstreamModelFormat(pluginName) !== undefined;
}

/**
 * The capability questions a service gets: a video plugin announces its own outputs and request parameters, so its
 * services get only the questions that don't replace them. A plugin unit-priced for images serves only images, whatever
 * its model IDs look like (a Runware AIR such as `runware:108@1`).
 */
export function setupServiceKind(pluginName: string, upstreamModel: string): ServiceKind {
  if (videoProviderName(pluginName)) return 'video';
  if (requiredUnitBillingProtocol(pluginName) === 'openai-images') return 'image';
  return isImageModelId(upstreamModel) ? 'image' : 'text';
}

/** The wizard's warning for a video service another provider of the same plugin offers already. */
export function setupSharedVideoWarning(otherProvider: string, providerName: string, serviceId: string): string {
  return `Provider ${otherProvider} offers the video service ${serviceId} too, and the seller won't start ${otherProvider} and ${providerName} together (a video job stays with the upstream that took it): start one of them with --provider, or offer it from one.`;
}

/** Why the wizard can't take a base URL, or null: a plugin that sends its key there starts only on a secure one. */
export function setupBaseUrlProblem(pluginName: string, baseUrl: string): string | null {
  return requiresHttpsBaseUrl(pluginName) && !isSecureVideoBaseUrl(baseUrl)
    ? `${pluginName} sends its key and buyer media to its base URL, so it starts only on https (plain http only to this machine), without credentials, query or fragment.`
    : null;
}

/** The answer that leaves a service's model to the seller's `ANTSEED_SERVICE_ALIAS_MAP_JSON`. */
const ENVIRONMENT_ALIAS_ANSWER = 'env';

/**
 * The wizard's upstream model answer: the model to save (none when it is the service id), `fromEnv` when the seller's
 * environment alias map is to map the service, or why the answer can't be used. A blank answer maps the service to its own
 * id. A plugin that serves only the models it knows, or only models of one form, refuses to start on another, so the
 * answer (or that id) must be one of them, or `env`. `earlier` is where the provider's earlier services took their models from: one saved here replaces
 * the environment's whole map at start, so a provider's services can't mix the two.
 */
export function setupUpstreamModelAnswer(
  pluginName: string,
  serviceId: string,
  answer: string,
  earlier?: 'env' | 'inline',
): { upstreamModel?: string; fromEnv?: true } | { problem: string } {
  const known = knownUpstreamModels(pluginName);
  const format = upstreamModelFormat(pluginName);
  const text = answer.trim();
  if (checksUpstreamModels(pluginName) && text.toLowerCase() === ENVIRONMENT_ALIAS_ANSWER) {
    return earlier === 'inline' ? { problem: MIXED_ALIASES } : { fromEnv: true };
  }
  const upstream = text || serviceId;
  if (known && !known.includes(upstream)) {
    return { problem: `${pluginName} serves only ${known.join(', ')}; ${upstream} would stop the seller at start. Enter one of them, or ${ENVIRONMENT_ALIAS_ANSWER} if the seller's ANTSEED_SERVICE_ALIAS_MAP_JSON maps ${serviceId} to one.` };
  }
  if (format && !format.matches(upstream)) {
    return { problem: `${pluginName} serves ${format.name}, such as ${format.example}; ${upstream} would stop the seller at start. Enter one, or ${ENVIRONMENT_ALIAS_ANSWER} if the seller's ANTSEED_SERVICE_ALIAS_MAP_JSON maps ${serviceId} to one.` };
  }
  if (upstream === serviceId) return {};
  return earlier === 'env' ? { problem: MIXED_ALIASES } : { upstreamModel: upstream };
}

/** A provider's services take their models from the config or from the seller's environment, not both. */
const MIXED_ALIASES = 'A provider\'s models are mapped all here or all in the seller\'s environment: one model named here replaces the environment\'s whole ANTSEED_SERVICE_ALIAS_MAP_JSON, leaving the others unmapped';

/**
 * Warnings for a provider the wizard is about to save whose plugin checks its upstream models. When no service names
 * another upstream model, the plugin starts with the seller's own `ANTSEED_SERVICE_ALIAS_MAP_JSON`, which may map the
 * services elsewhere: this shell's map is checked, and the dependence is named. `fromEnv`: the services whose model the
 * seller chose to leave to that map (answered `env`), which it must keep mapping; the others are named by their own model
 * IDs, which it must leave alone.
 */
export function setupProviderModelWarnings(providerName: string, entry: SellerProviderConfig, env: NodeJS.ProcessEnv, fromEnv: readonly string[] = []): string[] {
  if (!checksUpstreamModels(entry.plugin?.trim() ?? '')) return [];
  const warnings = sellerStartProblems({ [providerName]: entry }, env).map((problem) => problem.text);
  if (Object.keys(inlineServiceAliases(entry.services)).length > 0) return warnings;
  const mapped = Object.keys(entry.services ?? {}).filter((service) => fromEnv.includes(service));
  const native = Object.keys(entry.services ?? {}).filter((service) => !fromEnv.includes(service));
  if (mapped.length > 0) {
    warnings.push(`The seller's ANTSEED_SERVICE_ALIAS_MAP_JSON must map ${mapped.map((service) => `${providerName}/${service}`).join(', ')} to the Runware model each serves, or the seller refuses to start`);
  }
  if (native.length > 0) {
    warnings.push(`${native.map((service) => `${providerName}/${service}`).join(', ')} ${native.length === 1 ? 'is' : 'are'} named by ${native.length === 1 ? 'its' : 'their'} own model ID, so the seller's ANTSEED_SERVICE_ALIAS_MAP_JSON, if set, maps ${native.length === 1 ? 'it' : 'them'} instead; keep it free of ${native.length === 1 ? 'it' : 'them'}`);
  }
  return warnings;
}

/**
 * Warnings for a provider the wizard is about to save whose plugin needs unit pricing that this shell's
 * `ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON` doesn't supply, when its services take their prices from there (`env`).
 * Only warnings: a service manager may set the seller's own environment apart from this shell.
 */
export function setupPricingWarnings(providerName: string, entry: SellerProviderConfig, env: NodeJS.ProcessEnv): string[] {
  return sellerUnitPricingProblems({ [providerName]: entry }, env)
    .map((problem) => `${problem}, unless the seller's own ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON prices it`);
}

/** A provider's inline unit pricing replaces the environment's whole map at start, so its models can't mix the two. */
const MIXED_UNIT_PRICING = 'A provider\'s models are priced all here or all in the seller\'s environment: one model priced here replaces the environment\'s whole map, leaving the others unpriced';

/**
 * The unit pricing a service needs for its plugin, parsed from the wizard's answer, or why the answer can't be used.
 * `earlier` is where the provider's earlier models took theirs from.
 * A plugin that refuses to start without pricing gets no blank answer; others may leave it out.
 */
export function setupUnitBillingAnswer(
  pluginName: string,
  answer: string,
  earlier?: 'env' | 'inline',
): { models?: NonNullable<SellerServiceConfig['unitBillingModels']>; fromEnv?: true; problem?: string } {
  const protocol = requiredUnitBillingProtocol(pluginName);
  const text = answer.trim();
  // The seller's environment may price it instead (ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON), as a service manager can set.
  if (protocol && text.toLowerCase() === 'env') return earlier === 'inline' ? { problem: MIXED_UNIT_PRICING } : { fromEnv: true };
  if (!text) {
    return protocol
      ? { problem: `${pluginName} needs unit pricing for the ${protocol} protocol: enter it as JSON, or type env when the seller's environment sets ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON` }
      : {};
  }
  let models: NonNullable<SellerServiceConfig['unitBillingModels']>;
  try {
    models = parseServiceUnitBillingModelsInput(text);
  } catch (err) {
    return { problem: (err as Error).message };
  }
  if (protocol && !models[protocol]) return { problem: `${pluginName} needs unit pricing for the ${protocol} protocol` };
  if (protocol && earlier === 'env') return { problem: MIXED_UNIT_PRICING };
  return { models };
}

const SETUP_PRICING_NOTE = [
  'Prices are in USD per 1M tokens.',
  'Cached input is the price of prompt tokens your upstream serves from its cache. Set it when your upstream',
  'charges less for cache hits. It must be at most the input price: buyers skip an offer priced above it.',
  'Leave it blank to bill cached input at the input price. When other sellers of a model set a cached-input',
  'price, buyers count offers of that model without one at half their trust score.',
];

/** `value` for `askUntil`, unless there is a `problem`. */
function checked<T>(problem: string | null, value: T): { value: T } | { problem: string } {
  return problem ? { problem } : { value };
}

/** Where a provider's earlier services took their models and unit prices from, which later ones can't mix. */
interface SetupSources {
  aliases?: 'env' | 'inline';
  pricing?: 'env' | 'inline';
  /** The services whose model the seller's environment alias map is to supply. */
  mappedByEnv: string[];
}

/** Why the wizard can't stop adding services yet, or null: a plugin that needs its services listed gets at least one. */
export function setupServiceNeeded(pluginName: string, added: readonly string[]): string | null {
  return added.length === 0 && requiredUnitBillingProtocol(pluginName)
    ? `${pluginName} starts only with its services listed and priced: add at least one (or press Ctrl+C to leave setup without saving).`
    : null;
}

/** One service's questions (model, prices, categories, capabilities, unit pricing), assembled into its config. */
async function interviewService(
  rl: Prompt,
  { pluginName, serviceId, inputUsd, outputUsd }: { pluginName: string; serviceId: string; inputUsd?: number; outputUsd?: number },
  sources: SetupSources,
): Promise<SellerServiceConfig> {
  const knownModels = knownUpstreamModels(pluginName);
  const format = upstreamModelFormat(pluginName);
  if (knownModels) console.log(chalk.dim(`  ${pluginName} serves: ${knownModels.join(', ')}`));
  if (format) console.log(chalk.dim(`  ${pluginName} serves ${format.name}, such as ${format.example}`));
  const upstream = await askUntil(rl, checksUpstreamModels(pluginName)
    ? `Upstream model [${serviceId}], or ${ENVIRONMENT_ALIAS_ANSWER} if the seller's ANTSEED_SERVICE_ALIAS_MAP_JSON maps it: `
    : `Upstream model [${serviceId}]: `, (answer) => {
    const parsed = setupUpstreamModelAnswer(pluginName, serviceId, answer, sources.aliases);
    return 'problem' in parsed ? parsed : { value: parsed };
  });
  if (upstream.fromEnv) {
    sources.aliases = 'env';
    sources.mappedByEnv.push(serviceId);
  } else if (upstream.upstreamModel) {
    sources.aliases = 'inline';
  }
  const svcInput = await askPrice(rl, 'Input price (USD/1M, or enter for provider default): ');
  const svcOutput = await askPrice(rl, 'Output price (USD/1M, or enter for provider default): ');
  // A model with its own prices doesn't take the provider's cached-input price, so ask for its own.
  const ownPrices = svcInput !== undefined || svcOutput !== undefined;
  const svcCached = ownPrices
    ? await askPrice(rl, 'Cached-input price (USD/1M, enter to bill it at the input price): ', (value) => setupCachedPriceProblem(value, svcInput ?? inputUsd ?? 0))
    : undefined;
  const categories = (await rl.question('Categories (comma-separated, e.g., chat,coding): ')).split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  const capabilities = await promptServiceCapabilities(rl, setupServiceKind(pluginName, upstream.upstreamModel ?? serviceId));
  const unitPriced = requiredUnitBillingProtocol(pluginName);
  const billing = await askUntil(rl, unitPriced
    ? `Unit billing models JSON by protocol (required, with a ${unitPriced} model, or env to use the seller's ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON): `
    : 'Unit billing models JSON by protocol (optional): ', (answer) => {
    const parsed = setupUnitBillingAnswer(pluginName, answer, sources.pricing);
    return checked(parsed.problem ?? null, parsed);
  });
  if (billing.fromEnv) sources.pricing = 'env';
  else if (billing.models) sources.pricing = 'inline';

  return {
    ...(upstream.upstreamModel ? { upstreamModel: upstream.upstreamModel } : {}),
    // A price left blank is the provider default, as the prompt says.
    ...(ownPrices ? { pricing: {
      inputUsdPerMillion: svcInput ?? inputUsd ?? 0,
      outputUsdPerMillion: svcOutput ?? outputUsd ?? 0,
      ...(svcCached !== undefined ? { cachedInputUsdPerMillion: svcCached } : {}),
    } } : {}),
    ...(categories.length > 0 ? { categories } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(billing.models ? { unitBillingModels: billing.models } : {}),
  };
}

async function askPrice(
  rl: { question(query: string): Promise<string> },
  query: string,
  check?: (value: number) => string | null,
): Promise<number | undefined> {
  for (;;) {
    const answer = parsePriceAnswer(await rl.question(query));
    if (answer === null) {
      console.log(chalk.yellow('  Use a number of USD (for example 0.5), or leave it blank.'));
      continue;
    }
    const problem = answer === undefined ? null : check?.(answer) ?? null;
    if (problem) {
      console.log(chalk.yellow(`  ${problem}`));
      continue;
    }
    return answer;
  }
}

export function applySellerSetupRpcUrl(config: AntseedConfig, input: string): void {
  const value = input.trim();
  if (!value) return;

  config.payments.crypto = config.payments.crypto ?? { chainId: 'base-mainnet' };
  if (value === '-') {
    delete config.payments.crypto.rpcUrl;
    return;
  }

  config.payments.crypto.rpcUrl = normalizeHttpRpcUrl(value, 'Base RPC URL');
}

async function printReadinessCheck(dataDir: string, configPath: string): Promise<void> {
  console.log(chalk.bold('Readiness check:\n'));
  try {
    const config = await loadConfig(configPath);
    const identity = await loadOrCreateIdentity(dataDir);
    const identityClient = createIdentityClient(config);
    const stakingClient = createStakingClient(config);
    const sellerContract = config.payments.sellerContract?.address;
    const checks = await checkSellerReadiness(identity, identityClient, stakingClient, sellerContract);

    for (const check of checks) {
      const icon = check.passed ? chalk.green('✓') : chalk.red('✗');
      console.log(`  ${icon} ${chalk.bold(check.name)}: ${check.message}`);
      if (!check.passed && check.command) {
        console.log(chalk.dim(`    → ${check.command}`));
      }
    }
  } catch (err) {
    console.log(`  ${chalk.red('✗')} ${chalk.bold('Readiness check unavailable')}: ${(err as Error).message}`);
  }
  console.log('');
}

export function getSellerSetupCredentialHint(pluginName: string): string {
  switch (pluginName) {
    case 'anthropic':
      return 'export ANTHROPIC_API_KEY=<key>';
    case 'openai':
      return 'export OPENAI_API_KEY=<key>';
    case 'openai-responses':
      return 'sign in to Codex on this machine (~/.codex/auth.json)';
    case 'claude-oauth':
      return 'configure Claude OAuth credentials for the selected plugin';
    case 'claude-code':
      return 'sign in to Claude Code on this machine';
    case 'local-llm':
      return 'start your local LLM runtime (no API key required)';
    case 'typesafe':
      return 'export TYPESAFE_API_KEY=<key>';
    case 'venice-video':
      return 'export VENICE_VIDEO_API_KEY=<seller-api-key>';
    case 'fal-video':
      return 'export FAL_VIDEO_API_KEY=<seller-fal-key>';
    case 'runware-video':
      return 'export RUNWARE_VIDEO_API_KEY=<seller-runware-key>';
    case 'runware-image':
      return "export RUNWARE_IMAGE_API_KEY='replace-with-your-runware-key'";
    default:
      return `set the credentials required by ${pluginName}`;
  }
}

export function registerSellerSetupCommand(sellerCmd: Command): void {
  sellerCmd
    .command('setup')
    .description('Interactive seller setup — configure a provider and add services')
    .action(async () => {
      const globalOpts = getGlobalOptions(sellerCmd);
      const config = await loadConfig(globalOpts.config);
      await ensureDerivedIdentityDisplayName({
        config,
        configPath: globalOpts.config,
        dataDir: globalOpts.dataDir,
      });
      const rl = createInterface({ input: process.stdin, output: process.stdout });

      try {
        console.log(chalk.bold('\nAntseed seller setup\n'));

        const currentRpcUrl = config.payments.crypto?.rpcUrl;
        const rpcPrompt = currentRpcUrl
          ? `Custom Base network RPC URL [${currentRpcUrl}] (blank to keep, "-" to clear): `
          : 'Custom Base network RPC URL (optional, leave empty for default): ';
        const rpcUrlInput = await rl.question(rpcPrompt);
        try {
          applySellerSetupRpcUrl(config, rpcUrlInput);
        } catch (err) {
          console.error(chalk.red(`\nError: ${(err as Error).message}`));
          return;
        }
        console.log('');

        const providers = TRUSTED_PLUGINS.filter((plugin) => plugin.type === 'provider');
        console.log(chalk.bold('Available provider plugins:\n'));
        providers.forEach((plugin, index) => {
          console.log(`  ${chalk.cyan(String(index + 1))}. ${plugin.name.padEnd(16)} ${chalk.dim(plugin.description)}`);
        });
        console.log(`  ${chalk.cyan(String(providers.length + 1))}. ${chalk.dim('Custom npm package')}`);
        console.log('');

        const choice = await rl.question('Choose a plugin (number): ');
        const choiceNum = parseInt(choice.trim(), 10);

        let pluginName: string;
        let packageName: string;
        if (choiceNum > 0 && choiceNum <= providers.length) {
          const selected = providers[choiceNum - 1]!;
          pluginName = selected.name;
          packageName = selected.package;
        } else {
          const customPackage = await rl.question('npm package name: ');
          packageName = customPackage.trim();
          pluginName = packageName;
        }

        const defaultName = pluginName.replace(/^@antseed\/provider-/, '');
        const nameInput = await rl.question(`Provider name [${defaultName}]: `);
        const providerName = nameInput.trim() || defaultName;
        if (config.seller.providers[providerName]) {
          console.log(chalk.yellow(`\nProvider "${providerName}" already exists. Updating it.`));
          for (const line of setupReplacedExtendedPricing(config.seller.providers[providerName]!)) console.log(chalk.yellow(`  ${line}`));
        }

        const baseUrl = await askUntil(rl, 'Base URL (leave empty for default): ', (answer) =>
          checked(answer ? setupBaseUrlProblem(pluginName, answer) : null, answer || undefined));

        console.log('');
        for (const line of SETUP_PRICING_NOTE) console.log(chalk.dim(line));
        const inputUsd = await askPrice(rl, 'Default input price (USD per 1M tokens): ');
        const outputUsd = await askPrice(rl, 'Default output price (USD per 1M tokens): ');
        const cachedUsd = await askPrice(
          rl,
          'Default cached-input price (USD per 1M tokens, enter to bill it at the input price): ',
          (value) => setupCachedPriceProblem(value, inputUsd ?? 0),
        );

        const spinner = ora(`Installing ${packageName}...`).start();
        try {
          await installPlugin(packageName);
          spinner.succeed(chalk.green(`Installed ${packageName}`));
        } catch (err) {
          spinner.fail(chalk.red(`Failed: ${(err as Error).message}`));
          return;
        }

        console.log(chalk.bold('\nAdd your first service:\n'));
        const services: Record<string, SellerServiceConfig> = {};
        // This provider's entry is replaced as a whole; the others stay.
        const otherProviders = Object.fromEntries(Object.entries(config.seller.providers).filter(([name]) => name !== providerName));
        const sources: SetupSources = { mappedByEnv: [] };
        for (;;) {
          const serviceId = (await rl.question('Service ID (e.g., claude-sonnet-4-6, gpt-4o): ')).trim();
          if (!serviceId) {
            const needed = setupServiceNeeded(pluginName, Object.keys(services));
            if (!needed) break;
            console.log(chalk.yellow(`  ${needed}`));
            continue;
          }
          const idProblem = setupServiceIdProblem(pluginName, serviceId, Object.keys(services));
          if (idProblem) {
            console.log(chalk.yellow(`  ${idProblem}`));
            continue;
          }
          const sharedWith = videoOfferedBy(otherProviders, pluginName, serviceId);
          if (sharedWith) console.log(chalk.yellow(`  ${setupSharedVideoWarning(sharedWith, providerName, serviceId)}`));
          services[serviceId] = await interviewService(rl, { pluginName, serviceId, inputUsd, outputUsd }, sources);
          console.log(chalk.green(`  Added: ${serviceId}`));
          if ((await rl.question('\nAdd another service? (y/N): ')).trim().toLowerCase() !== 'y') break;
        }

        const providerEntry = buildSellerSetupProviderEntry({
          plugin: pluginName,
          baseUrl,
          inputUsdPerMillion: inputUsd,
          outputUsdPerMillion: outputUsd,
          cachedInputUsdPerMillion: cachedUsd,
          services,
        });

        config.seller.providers[providerName] = providerEntry;
        for (const warning of [...setupProviderModelWarnings(providerName, providerEntry, process.env, sources.mappedByEnv), ...setupPricingWarnings(providerName, providerEntry, process.env)]) {
          console.log(chalk.yellow(`  ${warning}`));
        }

        // Optional verifier SDK — advertised in metadata so buyers can attest this node.
        const verifiers = TRUSTED_PLUGINS.filter((plugin) => plugin.type === 'verifier');
        if (verifiers.length > 0) {
          console.log(chalk.bold('\nVerifier SDK (optional — lets buyers cryptographically attest your node):\n'));
          verifiers.forEach((plugin, index) => {
            console.log(`  ${chalk.cyan(String(index + 1))}. ${plugin.name.padEnd(28)} ${chalk.dim(plugin.description)}`);
          });
          console.log(`  ${chalk.cyan('0')}. ${chalk.dim('None')}`);
          console.log('');
          const verifierChoice = await rl.question('Choose a verifier SDK (number, blank for none): ');
          const verifierNum = parseInt(verifierChoice.trim(), 10);
          if (verifierNum > 0 && verifierNum <= verifiers.length) {
            const selectedVerifier = verifiers[verifierNum - 1]!;
            const verifierSpinner = ora(`Installing ${selectedVerifier.package}...`).start();
            try {
              await installPlugin(selectedVerifier.package);
              verifierSpinner.succeed(chalk.green(`Installed ${selectedVerifier.package}`));
              config.seller.verifiers = [selectedVerifier.name];
            } catch (err) {
              verifierSpinner.fail(chalk.red(`Failed: ${(err as Error).message} — add it later with 'antseed seller start --verifiers ${selectedVerifier.name}'`));
            }
          }
        }

        assertValidConfig(config);
        await saveConfig(globalOpts.config, config);
        console.log(chalk.green(`\nProvider "${providerName}" saved to config.`));

        console.log(chalk.bold('\nNext steps:\n'));
        console.log(`  ${chalk.cyan('1.')} Set credentials: ${chalk.dim(getSellerSetupCredentialHint(pluginName))}`);
        console.log(`  ${chalk.cyan('2.')} Register on-chain: ${chalk.dim('antseed seller register')}`);
        console.log(`  ${chalk.cyan('3.')} Start selling: ${chalk.dim('antseed seller start')}`);
        console.log(chalk.dim('     Optional: stake ANTS for rewards with antseed seller stake <ants> --epochs <n>'));
        console.log('');

        await printReadinessCheck(globalOpts.dataDir, globalOpts.config);
      } finally {
        rl.close();
      }
    });
}
