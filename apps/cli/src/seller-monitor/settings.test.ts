import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { isTargetTeeSeller, readSellerAlertSettings, sellerSettingsEdit, unitBilledProvider, readSellerSettings, resetSellerConfigOverrides, resolveSellerConfigPath, updateSellerAlerts, updateSellerSettings } from './settings.js'
import { validatedEdit } from '../config/patch.js'
import { alertOverridesPath, alertSecretsPath, writeAlertOverrides, writeAlertSecrets } from '../seller-alerts/settings.js'
import { readSellerPromote, updateSellerVerifications, VerificationChecks } from './promote.js'
import { SELLER_STALE_MS } from './reader.js'
import { SellerMonitor } from './service.js'

/** A dashboard settings edit on a raw config in memory, through the same edit and checks a save runs. Returns the changed fields. */
function applySellerSettingsPatch(raw: Record<string, unknown>, body: unknown, startedProviders: readonly string[] | null = null, sellerEnv: NodeJS.ProcessEnv | null = null): string[] {
  const edit = sellerSettingsEdit(body, startedProviders, sellerEnv)
  return validatedEdit(edit.mutate, edit.check)(raw as Parameters<typeof edit.mutate>[0])
}
import { configOverridesPath, loadSellerConfig } from '../config/overrides.js'

test('a read-only config (a ConfigMap mount) saves settings as overrides in the data dir, and reset drops them', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const mount = join(dir, 'etc')
  mkdirSync(mount)
  const configPath = join(mount, 'config.json')
  writeFileSync(configPath, JSON.stringify({ seller: { maxConcurrentBuyers: 10, alerts: { telegram: { chatId: '1' } } } }))
  chmodSync(configPath, 0o444)
  chmodSync(mount, 0o555)
  t.after(() => chmodSync(mount, 0o755))
  let view = await readSellerSettings(configPath, dir)
  assert.deepEqual([view.writable, view.savesTo, view.overridden], [true, 'overrides', []])
  view = (await updateSellerSettings(configPath, dir, { maxConcurrentBuyers: 5, displayName: 'Forge' })).settings
  assert.deepEqual([view.maxConcurrentBuyers, view.displayName], [5, 'Forge'])
  assert.deepEqual(view.overridden.sort(), ['identity.displayName', 'seller.maxConcurrentBuyers'])
  assert.deepEqual(JSON.parse(readFileSync(configOverridesPath(dir), 'utf8')), { identity: { displayName: 'Forge' }, seller: { maxConcurrentBuyers: 5 } })
  // The seller starts from the config file with the overrides applied.
  const { config } = await loadSellerConfig(configPath, dir)
  assert.equal(config.seller.maxConcurrentBuyers, 5)
  // An edit back to the file's value drops that override.
  view = (await updateSellerSettings(configPath, dir, { maxConcurrentBuyers: 10 })).settings
  assert.deepEqual(view.overridden, ['identity.displayName'])
  await resetSellerConfigOverrides(dir)
  view = await readSellerSettings(configPath, dir)
  assert.deepEqual([view.displayName === 'Forge', view.overridden], [false, []])
  assert.equal(existsSync(configOverridesPath(dir)), false)
  // Neither the config file nor the data dir writable: nothing can be saved.
  chmodSync(dir, 0o555)
  t.after(() => chmodSync(dir, 0o755))
  view = await readSellerSettings(configPath, dir)
  assert.equal(view.writable, false)
  assert.match(view.readOnlyReason!, /read-only/)
  await assert.rejects(updateSellerSettings(configPath, dir, { maxConcurrentBuyers: 5 }), { code: 'config_read_only' })
  chmodSync(dir, 0o755)
  // Alerts are saved in the data dir, layered over the read-only config.json, so they stay editable.
  assert.equal((await readSellerAlertSettings(configPath, dir, {})).writable, true)
  assert.deepEqual(await updateSellerAlerts(dir, { telegramBotToken: '123456789:AAFakeTokenForTestsOnly_abcdefghij', telegramChatId: '-5', idleMinutes: 5 }), { telegramBotToken: 'set', telegramChatId: 'set', idleMinutes: '5' })
  const alerts = await readSellerAlertSettings(configPath, dir, {})
  assert.deepEqual([alerts.telegram.chatId, alerts.telegram.active, alerts.idleMinutes], ['-5', true, 5])
  // null turns a config.json value off.
  await updateSellerAlerts(dir, { telegramChatId: null })
  assert.equal((await readSellerAlertSettings(configPath, dir, {})).telegram.chatId, null)
})

/**
 * A seller data dir with settings saved before, outside a TEE: overrides of its config file, alert settings and alert
 * secrets (a bot token and a webhook). `files()` snapshots them, with the config file.
 */
async function sellerWithSavedSettings() {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ identity: { displayName: 'Example Seller' }, seller: { maxConcurrentBuyers: 10, alerts: { telegram: { chatId: '1' } } } }))
  writeFileSync(configOverridesPath(dir), JSON.stringify({ seller: { maxConcurrentBuyers: 5 } }))
  await writeAlertOverrides(dir, { telegramChatId: '2' }, {})
  await writeAlertSecrets(dir, { telegramBotToken: '123456789:AAFakeTokenForTestsOnly_abcdefghij', webhookUrl: 'https://hooks.example/saved' }, {})
  const files = () => Object.fromEntries([configPath, configOverridesPath(dir), alertOverridesPath(dir), alertSecretsPath(dir)].map((file) => [file, readFileSync(file, 'utf8')]))
  const fetched: string[] = []
  const monitor = (env: NodeJS.ProcessEnv) => new SellerMonitor({
    dataDir: () => dir, configPath: () => configPath, version: 'test', env,
    fetch: (async (url: string) => { fetched.push(String(url)); return new Response(JSON.stringify({ ok: true, result: [] })) }) as typeof fetch,
    network: async () => ({ rows: [], source: 'test' }) as never,
    explorerUrl: async () => null,
  })
  return { dir, configPath, files, fetched, monitor }
}

/**
 * A test alert refused for a TEE seller with no channel: it points to the config file, never to saving one here, and
 * to the bot token's environment variable unless the test was for the webhook.
 */
async function assertTeeChannelMissing(sent: Promise<unknown>, channel?: 'telegram' | 'webhook') {
  const error = await sent.then(() => assert.fail('expected no channel'), (refused: Error & { code?: string }) => refused)
  assert.equal(error.code, 'channel_not_configured')
  assert.match(error.message, /`seller\.alerts` in the config file/)
  if (channel === 'webhook') assert.doesNotMatch(error.message, /ANTSEED_ALERTS_TELEGRAM_TOKEN|bot token/)
  else assert.match(error.message, /ANTSEED_ALERTS_TELEGRAM_TOKEN/)
  assert.match(error.message, channel === 'telegram' ? /Configure it in `seller\.alerts`/ : /Name one in `seller\.alerts`/)
  assert.doesNotMatch(error.message, /Save /)
}

test('a TEE seller\'s settings cannot be saved from the dashboard or the CLI, and those saved in its data dir are not shown', async () => {
  const { dir, configPath, files, fetched, monitor } = await sellerWithSavedSettings()
  const before = files()
  // Only the `env` given says this is a TEE seller: this process's own environment does not.
  assert.equal(process.env['ANTSEED_VERIFIER_NODE_TEE'], undefined)
  const env = { ANTSEED_VERIFIER_NODE_TEE: 'dstack' }

  const view = await readSellerSettings(configPath, dir, env)
  assert.deepEqual([view.writable, view.savesTo, view.overridden, view.maxConcurrentBuyers], [false, null, [], 10])
  assert.match(view.readOnlyReason!, /TEE seller/)
  await assert.rejects(updateSellerSettings(configPath, dir, { maxConcurrentBuyers: 7 }, null, env), { code: 'config_read_only', message: /TEE seller/ })
  await assert.rejects(updateSellerVerifications(configPath, dir, { domains: [{ domain: 'seller.example' }], github: [] }, env), { code: 'config_read_only', message: /TEE seller/ })
  const promote = await readSellerPromote({ configPath, dataDir: dir, peerId: null, services: [], trustScore: null, explorerUrl: null, checks: new VerificationChecks(), startChecks: false, env })
  assert.deepEqual([promote.writable, promote.displayName], [false, 'Example Seller'])
  assert.match(promote.readOnlyReason!, /TEE seller/)

  const alerts = await readSellerAlertSettings(configPath, dir, env)
  assert.deepEqual([alerts.writable, alerts.telegram.chatId, alerts.telegram.tokenSet, alerts.webhook.set], [false, '1', false, false])
  assert.match(alerts.readOnlyReason!, /TEE seller/)
  await assert.rejects(updateSellerAlerts(dir, { telegramChatId: '3', webhookUrl: 'https://hooks.example/x' }, env), { code: 'data_dir_read_only', message: /TEE seller/ })
  await assert.rejects(writeAlertOverrides(dir, { telegramChatId: '3' }, env), { message: /TEE seller/ })
  await assert.rejects(writeAlertSecrets(dir, { webhookUrl: 'https://hooks.example/x' }, env), { message: /TEE seller/ })

  // The dashboard and the console, through the monitor.
  const settings = await monitor(env).settings()
  assert.deepEqual([settings.settings.writable, settings.settings.maxConcurrentBuyers, settings.alerts.writable, settings.alerts.telegram.chatId], [false, 10, false, '1'])
  await assert.rejects(monitor(env).updateSettings({ maxConcurrentBuyers: 7 }), { code: 'config_read_only' })
  await assert.rejects(monitor(env).saveVerifications({ domains: [], github: [] }, { network: false }), { code: 'config_read_only' })
  await assert.rejects(monitor(env).updateAlerts({ telegramChatId: '3' }), { code: 'data_dir_read_only' })
  await assertTeeChannelMissing(monitor(env).testAlert())
  // Chat discovery uses a token given or in the environment, never the saved one.
  await assert.rejects(monitor(env).telegramChats(), { message: 'Enter the bot token first' })
  assert.deepEqual(fetched, [])
  await monitor({ ...env, ANTSEED_ALERTS_TELEGRAM_TOKEN: 'from-env' }).telegramChats()
  assert.match(fetched[0]!, /\/botfrom-env\//)

  assert.deepEqual(files(), before)
})

test('a running TEE seller\'s settings stay read-only from another process without its environment (the CLI, the gateway)', async () => {
  const { dir, files, fetched, monitor } = await sellerWithSavedSettings()
  const before = files()
  const state = (extra: Record<string, unknown> = {}) => writeFileSync(join(dir, 'daemon.state.json'), JSON.stringify({ updatedAt: Date.now(), teeSeller: true, ...extra }))
  state()
  // This process has no TEE variable: only the running seller's state says it is one.
  const other = monitor({})

  const view = await other.settings()
  assert.deepEqual([view.settings.writable, view.settings.savesTo, view.settings.overridden, view.settings.maxConcurrentBuyers], [false, null, [], 10])
  assert.match(view.settings.readOnlyReason!, /TEE seller/)
  assert.deepEqual([view.alerts.writable, view.alerts.telegram.chatId, view.alerts.telegram.tokenSet, view.alerts.webhook.set], [false, '1', false, false])
  assert.match(view.alerts.readOnlyReason!, /TEE seller/)
  await assert.rejects(other.updateSettings({ maxConcurrentBuyers: 7 }), { code: 'config_read_only', message: /TEE seller/ })
  await assert.rejects(other.saveVerifications({ domains: [{ domain: 'seller.example' }], github: [] }, { network: false }), { code: 'config_read_only', message: /TEE seller/ })
  await assert.rejects(other.updateAlerts({ telegramChatId: '3', webhookUrl: 'https://hooks.example/x' }), { code: 'data_dir_read_only', message: /TEE seller/ })
  // The saved webhook and bot token are never used: the seller ignores them.
  await assertTeeChannelMissing(other.testAlert())
  await assertTeeChannelMissing(other.testAlert('webhook'), 'webhook')
  await assertTeeChannelMissing(other.testAlert('telegram'), 'telegram')
  await assert.rejects(other.telegramChats(), { message: 'Enter the bot token first' })
  assert.deepEqual(fetched, [])
  // The seller sends to Telegram with a token from its own environment: a test is sent where it runs, never saved here.
  state({ alerts: { channels: ['telegram'] } })
  const refused = await other.testAlert().then(() => null, (error: Error & { code?: string }) => error)
  assert.equal(refused?.code, 'token_in_seller_env')
  assert.match(refused!.message, /antseed seller alerts test/)
  assert.doesNotMatch(refused!.message, /save the token here/)
  assert.deepEqual(fetched, [])
  assert.deepEqual(files(), before)
})

test('a seller\'s stale state, or one that is not a TEE seller, does not make its settings read-only', async () => {
  const { dir, monitor } = await sellerWithSavedSettings()
  for (const state of [{ updatedAt: Date.now() - SELLER_STALE_MS - 1_000, teeSeller: true }, { updatedAt: Date.now(), teeSeller: false }, { updatedAt: Date.now() }]) {
    writeFileSync(join(dir, 'daemon.state.json'), JSON.stringify(state))
    const view = await monitor({}).settings()
    assert.deepEqual([view.settings.writable, view.settings.overridden, view.settings.maxConcurrentBuyers], [true, ['seller.maxConcurrentBuyers'], 5], JSON.stringify(state))
    assert.deepEqual([view.alerts.writable, view.alerts.telegram.chatId, view.alerts.telegram.tokenSet, view.alerts.webhook.set], [true, '2', true, true], JSON.stringify(state))
  }
})

test('which seller isTargetTeeSeller calls a TEE seller: the TEE variable here, else the running seller\'s mode, else configfs with antseed-verifier', async () => {
  const { dir, configPath } = await sellerWithSavedSettings()
  const state = (teeSeller: boolean | null) => writeFileSync(join(dir, 'daemon.state.json'), JSON.stringify({ updatedAt: Date.now(), ...(teeSeller === null ? {} : { teeSeller }) }))
  const configfs = { hasConfigfsTsm: true }
  const ambient = { ANTSEED_VERIFIER_SDKS: 'antseed-verifier' }
  // Stopped (no state): antseed-verifier from this process's environment or the config file, where configfs-TSM is writable.
  assert.equal(await isTargetTeeSeller(dir, ambient, configPath, configfs), true)
  assert.equal(await isTargetTeeSeller(dir, ambient, configPath, { hasConfigfsTsm: false }), false)
  assert.equal(await isTargetTeeSeller(dir, {}, configPath, configfs), false)
  writeFileSync(configPath, JSON.stringify({ seller: { maxConcurrentBuyers: 10, verifiers: ['antseed-verifier'] } }))
  assert.equal(await isTargetTeeSeller(dir, {}, configPath, configfs), true)
  assert.equal(await isTargetTeeSeller(dir, {}, configPath, { hasConfigfsTsm: false }), false)
  assert.equal(await isTargetTeeSeller(dir, { ANTSEED_VERIFIER_SDKS: '' }, configPath, configfs), false)
  // Running: its recorded mode wins over this process's ANTSEED_VERIFIER_SDKS and the config file (say it started with --verifiers "").
  state(false)
  assert.equal(await isTargetTeeSeller(dir, ambient, configPath, configfs), false)
  state(true)
  assert.equal(await isTargetTeeSeller(dir, {}, configPath, { hasConfigfsTsm: false }), true)
  // A seller from before the field: as if stopped.
  state(null)
  assert.equal(await isTargetTeeSeller(dir, ambient, configPath, configfs), true)
  // The TEE variable here always says it is one.
  state(false)
  assert.equal(await isTargetTeeSeller(dir, { ANTSEED_VERIFIER_NODE_TEE: 'dstack' }, configPath, { hasConfigfsTsm: false }), true)
})

test('a stopped seller whose saved settings enable antseed-verifier on a configfs-TSM machine is a TEE seller, as its next start makes it', async () => {
  const { dir, configPath } = await sellerWithSavedSettings()
  const configfs = { hasConfigfsTsm: true }
  // The config file names no verifier; the saved settings add antseed-verifier, which `loadSellerConfig` also checks.
  writeFileSync(configOverridesPath(dir), JSON.stringify({ seller: { maxConcurrentBuyers: 5, verifiers: ['antseed-verifier'] } }))
  assert.equal((await loadSellerConfig(configPath, dir, {}, configfs)).teeSeller, true)
  assert.equal(await isTargetTeeSeller(dir, {}, configPath, configfs), true)
  // Without configfs-TSM, or with ANTSEED_VERIFIER_SDKS leaving it out, it stays an ordinary seller, at start and here.
  for (const [env, context] of [[{}, { hasConfigfsTsm: false }], [{ ANTSEED_VERIFIER_SDKS: '' }, configfs]] as const) {
    assert.equal((await loadSellerConfig(configPath, dir, env, context)).teeSeller, false, JSON.stringify([env, context]))
    assert.equal(await isTargetTeeSeller(dir, env, configPath, context), false, JSON.stringify([env, context]))
  }
  // An overrides file that can't be read leaves the decision to the config file (reading the settings reports it).
  writeFileSync(configOverridesPath(dir), '{ "seller": ')
  assert.equal(await isTargetTeeSeller(dir, {}, configPath, configfs), false)
})

test('resetting saved settings stays allowed for a TEE seller: it deletes only the overrides file the seller ignores', async () => {
  const { dir, configPath, files, monitor } = await sellerWithSavedSettings()
  const before = files()
  for (const [name, env] of [['TEE variable', { ANTSEED_VERIFIER_NODE_TEE: 'dstack' }], ['running TEE seller', {}]] as const) {
    if (name === 'running TEE seller') writeFileSync(join(dir, 'daemon.state.json'), JSON.stringify({ updatedAt: Date.now(), teeSeller: true }))
    writeFileSync(configOverridesPath(dir), before[configOverridesPath(dir)]!)
    const view = await monitor(env).resetOverrides()
    assert.equal(existsSync(configOverridesPath(dir)), false, name)
    assert.deepEqual([view.settings.writable, view.settings.maxConcurrentBuyers, view.alerts.writable], [false, 10, false], name)
    for (const file of [configPath, alertOverridesPath(dir), alertSecretsPath(dir)]) assert.equal(readFileSync(file, 'utf8'), before[file], `${name}: ${file}`)
  }
})

test('saving alert settings follows the caller\'s answer on whether the seller is a TEE seller; the environment decides only without one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const tee = { ANTSEED_VERIFIER_NODE_TEE: 'dstack' }
  // `updateSellerAlerts` asks `isTargetTeeSeller` (which also reads the running seller's mode) and passes its answer down,
  // so a save it allows is never refused by this process's environment alone.
  await writeAlertOverrides(dir, { telegramChatId: '2' }, tee, false)
  await writeAlertSecrets(dir, { webhookUrl: 'https://hooks.example/saved' }, tee, false)
  assert.equal(JSON.parse(readFileSync(alertOverridesPath(dir), 'utf8')).telegramChatId, '2')
  assert.equal(JSON.parse(readFileSync(alertSecretsPath(dir), 'utf8')).webhookUrl, 'https://hooks.example/saved')
  // A TEE seller named by the caller is refused whatever the environment says.
  await assert.rejects(writeAlertOverrides(dir, { telegramChatId: '3' }, {}, true), { code: 'data_dir_read_only', message: /TEE seller/ })
  await assert.rejects(writeAlertSecrets(dir, { webhookUrl: 'https://hooks.example/x' }, {}, true), { code: 'data_dir_read_only', message: /TEE seller/ })
  // Without an answer, the environment decides.
  await assert.rejects(writeAlertOverrides(dir, { telegramChatId: '3' }, tee), { code: 'data_dir_read_only' })
  assert.equal(JSON.parse(readFileSync(alertOverridesPath(dir), 'utf8')).telegramChatId, '2')
})

test('alerts refuse to save when the data dir is not writable', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  chmodSync(dir, 0o555)
  t.after(() => chmodSync(dir, 0o755))
  assert.equal((await readSellerAlertSettings(join(dir, 'config.json'), dir, {})).writable, false)
  await assert.rejects(updateSellerAlerts(dir, { idleMinutes: 5 }), { code: 'data_dir_read_only' })
})

test('an env token wins over the saved one and is reported as such', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ seller: { alerts: { telegram: { chatId: '7', botTokenEnv: 'MY_TOKEN' } } } }))
  const alerts = await readSellerAlertSettings(configPath, dir, { MY_TOKEN: 'from-env' })
  assert.deepEqual(alerts.telegram, { chatId: '7', botTokenEnv: 'MY_TOKEN', tokenSet: true, tokenSource: 'env', active: true })
})

test('the seller config path: explicit env, the shared gateway file, or the seller data dir', () => {
  const gateway = { dataDir: '/gw', configPath: '/gw/config.json' }
  assert.equal(resolveSellerConfigPath('/gw', gateway, {}), '/gw/config.json')
  assert.equal(resolveSellerConfigPath('/seller', gateway, {}), '/seller/config.json')
  assert.equal(resolveSellerConfigPath('/seller', gateway, { ANTSEED_SELLER_CONFIG: '/etc/antseed/config.json' }), '/etc/antseed/config.json')
})

test('free tier: each model shows what buyers get, and its own program and the seller-wide tiers are edited in place', async () => {
  const configPath = join(mkdtempSync(join(tmpdir(), 'seller-settings-')), 'config.json')
  writeFileSync(configPath, JSON.stringify({
    seller: {
      freeTier: { maxRequestsPerAddress: 200 },
      providers: { openai: { plugin: 'openai', baseUrl: 'https://upstream.example', services: {
        'glm-5.3': { pricing: { inputUsdPerMillion: 0.7, outputUsdPerMillion: 2.2 } },
        'qwen-free': { pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      } } },
    },
  }))
  let view = await readSellerSettings(configPath, dirname(configPath))
  const glm = () => view.services.find((entry) => entry.service === 'glm-5.3')!
  const qwen = () => view.services.find((entry) => entry.service === 'qwen-free')!
  assert.deepEqual([glm().paid, glm().freeTier, glm().ownFreeTier], [true, null, null], 'a paid model has no allowance of its own')
  assert.equal(qwen().paid, false)
  assert.deepEqual(qwen().freeTier?.base, { maxRequestsPerAddress: 200, maxRequestsPerIp: null, windowMs: 86_400_000 }, 'a free model gets the seller-wide program')
  assert.deepEqual(qwen().freeTier?.stakeTiers, view.defaultStakeTiers)
  assert.deepEqual(view.freeTier, { maxRequestsPerAddress: 200, maxRequestsPerIp: null, windowMs: null, stakersOnly: false, stakeTiers: null })

  const saved = await updateSellerSettings(configPath, dirname(configPath), {
    freeTier: { stakeTiers: [{ minPower: 52_000, multiplier: 2 }, { minPower: 260_000, multiplier: 'unlimited' }] },
    pricing: [{ provider: 'openai', service: 'glm-5.3', freeTier: { maxRequestsPerAddress: 50, stakersOnly: true } }],
  })
  assert.deepEqual(saved.fields, ['freeTier', 'pricing'])
  view = saved.settings
  assert.deepEqual(glm().ownFreeTier, { maxRequestsPerAddress: 50, maxRequestsPerIp: null, windowMs: null, stakersOnly: true, stakeTiers: null })
  assert.equal(glm().freeTier?.base.stakersOnly, true)
  assert.deepEqual(glm().inputUsdPerMillion, 0.7, 'a free-tier edit leaves the price alone')
  const raw = JSON.parse(readFileSync(configPath, 'utf8'))
  assert.deepEqual(raw.seller.providers.openai.services['glm-5.3'], { pricing: { inputUsdPerMillion: 0.7, outputUsdPerMillion: 2.2 }, freeTier: { maxRequestsPerAddress: 50, stakersOnly: true } })
  assert.deepEqual(raw.seller.freeTier.stakeTiers, [{ minPower: 52_000, multiplier: 2 }, { minPower: 260_000, multiplier: 'unlimited' }])

  // The node's own checks apply: tiers must rise, and a program needs a limit.
  await assert.rejects(updateSellerSettings(configPath, dirname(configPath), { freeTier: { stakeTiers: [{ minPower: 100, multiplier: 5 }, { minPower: 50, multiplier: 10 }] } }), { code: 'invalid_request' })
  await assert.rejects(updateSellerSettings(configPath, dirname(configPath), { pricing: [{ provider: 'openai', service: 'qwen-free', freeTier: { windowMs: 3_600_000 } }] }), { code: 'invalid_request' })
  view = (await updateSellerSettings(configPath, dirname(configPath), { freeTier: { stakeTiers: null }, pricing: [{ provider: 'openai', service: 'glm-5.3', freeTier: null }] })).settings
  assert.deepEqual([glm().ownFreeTier, view.freeTier.stakeTiers], [null, null])
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).seller.providers.openai.services['glm-5.3'].freeTier, undefined)
})

test('a model id has one free-tier program across providers, and clearing both seller-wide limits removes that program', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  const service = (freeTier?: object) => ({ pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, ...(freeTier ? { freeTier } : {}) })
  writeFileSync(configPath, JSON.stringify({ seller: {
    freeTier: { maxRequestsPerAddress: 10, stakeTiers: [] },
    providers: {
      a: { plugin: 'openai', baseUrl: 'https://a.example', services: { glm: service() } },
      b: { plugin: 'openai', baseUrl: 'https://b.example', services: { glm: service({ maxRequestsPerAddress: 5 }), kimi: service() } },
    },
  } }))
  // Both providers show the one program the seller applies to the model id.
  const view = await readSellerSettings(configPath, dirname(configPath))
  assert.deepEqual(view.services.map((entry) => [entry.provider, entry.service, entry.ownFreeTier?.maxRequestsPerAddress ?? null]), [['a', 'glm', 5], ['b', 'glm', 5], ['b', 'kimi', null]])
  // A field edit through either provider edits that one program, and every provider gets it, so the config stays valid.
  await updateSellerSettings(configPath, dirname(configPath), { pricing: [{ provider: 'a', service: 'glm', freeTier: { maxRequestsPerIp: 3 } }] })
  const saved = JSON.parse(readFileSync(configPath, 'utf-8')).seller
  assert.deepEqual([saved.providers.a.services.glm.freeTier, saved.providers.b.services.glm.freeTier], [{ maxRequestsPerAddress: 5, maxRequestsPerIp: 3 }, { maxRequestsPerAddress: 5, maxRequestsPerIp: 3 }])
  // Without a limit there is no seller-wide program: the tiers go with it.
  await updateSellerSettings(configPath, dirname(configPath), { freeTier: { maxRequestsPerAddress: null } })
  assert.equal(JSON.parse(readFileSync(configPath, 'utf-8')).seller.freeTier, undefined)
  // Stakers only (or tiers) without a seller-wide limit is refused, not silently dropped.
  await assert.rejects(updateSellerSettings(configPath, dirname(configPath), { freeTier: { stakersOnly: true } }), /requires maxRequestsPerAddress/)
  // The limits the config itself accepts are accepted here.
  await updateSellerSettings(configPath, dirname(configPath), { healthCheck: { failureThreshold: 500 }, gasCheck: { minBalanceEth: 25 }, maxConcurrentBuyers: 250_000 })
  await assert.rejects(updateSellerSettings(configPath, dirname(configPath), { healthCheck: { intervalMs: 30_000 } }), /intervalMs/)
})

test('a pricing patch naming an Object.prototype member is refused and touches nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ seller: { providers: { openai: { plugin: 'openai', services: { 'glm-5.3': {} } } } } }))
  for (const entry of [{ provider: 'openai', service: '__proto__' }, { provider: '__proto__', service: 'glm-5.3' }, { provider: 'openai', service: 'constructor' }]) {
    await assert.rejects(updateSellerSettings(configPath, dirname(configPath), { pricing: [{ ...entry, inputUsdPerMillion: 9, outputUsdPerMillion: 9 }] }), { code: 'invalid_request' })
  }
  assert.equal(({} as Record<string, unknown>).pricing, undefined)
  assert.equal(JSON.parse(readFileSync(configPath, 'utf-8')).seller.providers.openai.services['glm-5.3'].pricing, undefined)
})

test('a writable config is edited in place, unless overrides were saved: then edits go to them so none is shadowed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ seller: { maxConcurrentBuyers: 10 } }))
  let view = (await updateSellerSettings(configPath, dir, { maxConcurrentBuyers: 7 })).settings
  assert.deepEqual([view.savesTo, view.maxConcurrentBuyers], ['config', 7])
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).seller.maxConcurrentBuyers, 7)
  writeFileSync(configOverridesPath(dir), JSON.stringify({ seller: { maxConcurrentBuyers: 3 } }))
  view = await readSellerSettings(configPath, dir)
  assert.deepEqual([view.savesTo, view.maxConcurrentBuyers, view.overridden], ['overrides', 3, ['seller.maxConcurrentBuyers']])
  view = (await updateSellerSettings(configPath, dir, { maxConcurrentBuyers: 4 })).settings
  assert.equal(view.maxConcurrentBuyers, 4)
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).seller.maxConcurrentBuyers, 7, 'the file is left alone')
})

test('models: turned off and on, unit prices edited by what they bill, token models added and removed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ seller: { providers: {
    openai: { plugin: 'openai', services: { 'glm-5.3': { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
    fal: { plugin: 'fal-video', services: { wan: { unitBillingModels: { 'fal-video': { version: 1, components: [
      { unit: 'video_seconds', priceUsd: 0.05, match: { resolution: '720p' } }, { unit: 'video_seconds', priceUsd: 0.1, match: { resolution: '1080p' } },
    ] } } } } },
  } } }))
  let view = (await updateSellerSettings(configPath, dir, { pricing: [
    { provider: 'openai', service: 'glm-5.3', enabled: false },
    { provider: 'fal', service: 'wan', unitPrices: [{ protocol: 'fal-video', unit: 'video_seconds', match: { resolution: '1080p' }, priceUsd: 0.08 }] },
  ] })).settings
  const glm = view.services.find((entry) => entry.service === 'glm-5.3')!
  const wan = view.services.find((entry) => entry.service === 'wan')!
  assert.equal(glm.enabled, false)
  assert.deepEqual(wan.unitComponents.map((component) => component.priceUsd), [0.05, 0.08])
  assert.deepEqual(view.providers.map((provider) => [provider.name, provider.unitBilled]), [['openai', false], ['fal', true]])
  await assert.rejects(updateSellerSettings(configPath, dir, { pricing: [{ provider: 'fal', service: 'wan', unitPrices: [{ protocol: 'fal-video', unit: 'video_seconds', match: { resolution: '4k' }, priceUsd: 1 }] }] }), /no video_seconds price/)
  view = (await updateSellerSettings(configPath, dir, { pricing: [{ provider: 'openai', service: 'glm-5.3', enabled: true }],
    addServices: [{ provider: 'openai', service: 'deepseek-v4.2', upstreamModel: 'deepseek-ai/DeepSeek-V4.2', categories: ['Chat', 'coding'], inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.1 }] })).settings
  const file = JSON.parse(readFileSync(configPath, 'utf8')).seller.providers
  assert.equal(file.openai.services['glm-5.3'].enabled, undefined, 'on again: the flag is gone')
  assert.deepEqual(file.openai.services['deepseek-v4.2'], { upstreamModel: 'deepseek-ai/DeepSeek-V4.2', categories: ['chat', 'coding'], pricing: { inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.1 } })
  await assert.rejects(updateSellerSettings(configPath, dir, { addServices: [{ provider: 'openai', service: 'deepseek-v4.2', inputUsdPerMillion: 1, outputUsdPerMillion: 1 }] }), /already offered/)
  await assert.rejects(updateSellerSettings(configPath, dir, { addServices: [{ provider: 'fal', service: 'veo', inputUsdPerMillion: 1, outputUsdPerMillion: 1 }] }), /bills per image or video/)
  await assert.rejects(updateSellerSettings(configPath, dir, { addServices: [{ provider: 'openai', service: '__proto__', inputUsdPerMillion: 1, outputUsdPerMillion: 1 }] }), /not a model id/)
  view = (await updateSellerSettings(configPath, dir, { removeServices: [{ provider: 'openai', service: 'deepseek-v4.2' }] })).settings
  // Every model off would leave nothing to start, and the dashboard with it.
  await assert.rejects(updateSellerSettings(configPath, dir, { pricing: [{ provider: 'openai', service: 'glm-5.3', enabled: false }, { provider: 'fal', service: 'wan', enabled: false }] }), /At least one model must stay offered/)
  // The last model of a provider is turned off, not removed: a provider with no models would stop the seller from starting.
  await assert.rejects(updateSellerSettings(configPath, dir, { removeServices: [{ provider: 'fal', service: 'wan' }] }), /last model of fal; turn it off/)
  assert.deepEqual(view.services.map((entry) => entry.service), ['glm-5.3', 'wan'])
})

test('a model stays on among the providers the seller starts, and models turned off are not offerings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ seller: { providers: {
    a: { plugin: 'openai', services: { one: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
    b: { plugin: 'openai', services: { two: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
  } } }))
  // The seller runs with --provider a only (its state file lists what it started).
  writeFileSync(join(dir, 'daemon.state.json'), JSON.stringify({ updatedAt: Date.now(), providerPricing: { a: {} } }))
  await assert.rejects(updateSellerSettings(configPath, dir, { pricing: [{ provider: 'a', service: 'one', enabled: false }] }), /providers this seller starts \(a\)/)
  await updateSellerSettings(configPath, dir, { pricing: [{ provider: 'b', service: 'two', enabled: false }] })
  // Its selection counts, not only the providers that came up: one with every model off is still selected.
  writeFileSync(join(dir, 'daemon.state.json'), JSON.stringify({ updatedAt: Date.now(), selectedProviders: ['a', 'b'], providerPricing: { a: {} } }))
  await updateSellerSettings(configPath, dir, { pricing: [{ provider: 'b', service: 'two', enabled: true }, { provider: 'a', service: 'one', enabled: false }] })
})

test('after a start without --provider, a provider added since is checked too, since the next start takes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  const perSecond = { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.2 }] }
  writeFileSync(configPath, JSON.stringify({ seller: { providers: {
    a: { plugin: 'openai', services: { one: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
    runware: { plugin: 'runware-video', services: { seedance: { upstreamModel: 'bytedance:seedance@2.5', unitBillingModels: { 'fal-video': perSecond } }, kling: { upstreamModel: 'klingai:kling-video@3-standard', enabled: false } } },
  } } }))
  // The seller started every provider configured then (only a); runware was added while it ran.
  writeFileSync(join(dir, 'daemon.state.json'), JSON.stringify({ updatedAt: Date.now(), selectedProviders: ['a'], providersChosen: false, providerPricing: { a: {} } }))
  await assert.rejects(updateSellerSettings(configPath, dir, { pricing: [{ provider: 'runware', service: 'kling', enabled: true }] }), /runware\/kling needs unit pricing/)
  // With --provider a, runware is not started, so it can't stop the seller.
  writeFileSync(join(dir, 'daemon.state.json'), JSON.stringify({ updatedAt: Date.now(), selectedProviders: ['a'], providersChosen: true, providerPricing: { a: {} } }))
  await updateSellerSettings(configPath, dir, { pricing: [{ provider: 'runware', service: 'kling', enabled: true }] })
})

test('a draft provider the seller would not load never counts as the model that stays on', () => {
  const raw = { seller: { providers: {
    a: { plugin: 'openai', services: { one: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
    draft: { services: { soon: {} } },
  } } }
  assert.throws(() => applySellerSettingsPatch(raw, { pricing: [{ provider: 'a', service: 'one', enabled: false }] }), /At least one model must stay offered/)
})

test('the dashboard in the seller\'s own process checks prices its environment supplies', () => {
  const perSecond = { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.2 }] }
  const raw = () => ({ seller: { providers: {
    runware: { plugin: 'runware-video', services: { seedance: { upstreamModel: 'bytedance:seedance@2.5' }, kling: { upstreamModel: 'klingai:kling-video@3-standard', enabled: false } } },
    openai: { plugin: 'openai', services: { chat: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
  } } })
  const sellerEnv = { ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ seedance: { 'fal-video': perSecond } }) }
  assert.throws(() => applySellerSettingsPatch(raw(), { pricing: [{ provider: 'runware', service: 'kling', enabled: true }] }, null, sellerEnv), /runware\/kling needs unit pricing/)
  const fast = { provider: 'runware', service: 'fast', upstreamModel: 'bytedance:seedance@2.0-fast', inputUsdPerMillion: 0, outputUsdPerMillion: 0 }
  assert.throws(() => applySellerSettingsPatch(raw(), { addServices: [fast] }, null, sellerEnv), /runware\/fast needs unit pricing/)
  const pricedEnv = { ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ seedance: { 'fal-video': perSecond }, kling: { 'fal-video': perSecond }, fast: { 'fal-video': perSecond } }) }
  assert.doesNotThrow(() => applySellerSettingsPatch(raw(), { pricing: [{ provider: 'runware', service: 'kling', enabled: true }] }, null, pricedEnv))
  assert.deepEqual(applySellerSettingsPatch(raw(), { addServices: [fast] }, null, pricedEnv), ['services'])
})

test('the dashboard reads the alias map the seller starts with: a first alias in the config replaces the environment\'s', () => {
  const perSecond = { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.2 }] }
  const raw = () => ({ seller: { providers: {
    runware: { plugin: 'runware-video', services: { seedance: {} } },
    openai: { plugin: 'openai', services: { chat: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
  } } })
  const sellerEnv = {
    ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ seedance: 'bytedance:seedance@2.5' }),
    ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ seedance: { 'fal-video': perSecond }, kling: { 'fal-video': perSecond }, fast: { 'fal-video': perSecond } }),
  }
  const kling = { provider: 'runware', service: 'kling', upstreamModel: 'klingai:kling-video@3-standard', inputUsdPerMillion: 0, outputUsdPerMillion: 0 }
  for (const env of [sellerEnv, null]) {
    assert.throws(() => applySellerSettingsPatch(raw(), { addServices: [kling] }, null, env), /runware\/seedance maps to seedance, which its plugin does not serve/)
  }
  // Named in the environment's own map, a model added without an alias keeps that map.
  const environmentMapped = { ...sellerEnv, ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ seedance: 'bytedance:seedance@2.5', fast: 'bytedance:seedance@2.0-fast' }) }
  assert.deepEqual(applySellerSettingsPatch(raw(), { addServices: [{ provider: 'runware', service: 'fast', inputUsdPerMillion: 0, outputUsdPerMillion: 0 }] }, null, environmentMapped), ['services'])
  assert.throws(() => applySellerSettingsPatch(raw(), { addServices: [{ provider: 'runware', service: 'fast', inputUsdPerMillion: 0, outputUsdPerMillion: 0 }] }, null, sellerEnv), /runware\/fast maps to fast/)
})

test('the dashboard saves an edit through the checks on the config before and after it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ seller: { providers: {
    runware: { plugin: 'runware-video', services: { seedance: { upstreamModel: 'bytedance:seedance@2.5' }, old: { enabled: false } } },
    openai: { plugin: 'openai', services: { chat: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
  } } }))
  await assert.rejects(updateSellerSettings(configPath, dir, { pricing: [{ provider: 'runware', service: 'old', enabled: true }] }), /runware\/old maps to old/)
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).seller.providers.runware.services.old.enabled, false)
})

test('the dashboard refuses a model that differs from another only by case, or whose ID is too long to announce', () => {
  const perSecond = { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.2 }] }
  const raw = () => ({ seller: { providers: {
    runware: { plugin: 'runware-video', services: { demo: { upstreamModel: 'bytedance:seedance@2.5' } } },
    openai: { plugin: 'openai', services: { chat: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
  } } })
  const long = 'x'.repeat(65)
  const sellerEnv = { ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ demo: { 'fal-video': perSecond }, Demo: { 'fal-video': perSecond }, [long]: { 'fal-video': perSecond } }) }
  const add = (service: string) => ({ addServices: [{ provider: 'runware', service, upstreamModel: 'klingai:kling-video@3-pro', inputUsdPerMillion: 0, outputUsdPerMillion: 0 }] })
  assert.throws(() => applySellerSettingsPatch(raw(), add('Demo'), null, sellerEnv), /runware\/demo and runware\/Demo differ only by case/)
  assert.throws(() => applySellerSettingsPatch(raw(), add(long), null, sellerEnv), /is longer than 64 characters/)
})

test('the dashboard refuses to turn on a video service another started provider of the same plugin offers', () => {
  const perSecond = { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.2 }] }
  // The short and the package name of the plugin run under one name, which the seller keys video offers by.
  const raw = () => ({ seller: { providers: {
    runware: { plugin: 'runware-video', services: { seedance: { upstreamModel: 'bytedance:seedance@2.5' } } },
    backup: { plugin: '@antseed/provider-runware-video', services: { kling: { upstreamModel: 'klingai:kling-video@3-pro' }, seedance: { upstreamModel: 'bytedance:seedance@2.5', enabled: false } } },
  } } })
  const sellerEnv = { ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ seedance: { 'fal-video': perSecond }, kling: { 'fal-video': perSecond } }) }
  const turnOn = { pricing: [{ provider: 'backup', service: 'seedance', enabled: true }] }
  assert.throws(() => applySellerSettingsPatch(raw(), turnOn, null, sellerEnv), /runware\/seedance and backup\/seedance both offer the video service seedance through runware-video/)
  assert.throws(() => applySellerSettingsPatch(raw(), turnOn, ['runware', 'backup'], sellerEnv), /both offer the video service seedance/)
  // A provider this seller doesn't start offers nothing beside it.
  assert.deepEqual(applySellerSettingsPatch(raw(), turnOn, ['backup'], sellerEnv), ['services', 'pricing'])
})

test('the dashboard lets an edit take a provider out of a video service several already share', () => {
  const perSecond = { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.2 }] }
  // Saved through the CLI, which only warns: three providers already offer seedance.
  const raw = () => ({ seller: { providers: Object.fromEntries(['a', 'b', 'c'].map((name) => [name, {
    plugin: 'runware-video', services: { seedance: { upstreamModel: 'bytedance:seedance@2.5' }, [`kling-${name}`]: { upstreamModel: 'klingai:kling-video@3-pro' } },
  }])) } })
  const sellerEnv = { ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify(Object.fromEntries(['seedance', 'kling-a', 'kling-b', 'kling-c'].map((id) => [id, { 'fal-video': perSecond }]))) }
  assert.deepEqual(applySellerSettingsPatch(raw(), { pricing: [{ provider: 'a', service: 'seedance', enabled: false }] }, null, sellerEnv), ['services', 'pricing'])
  // Adding one to it is still refused.
  const two = raw()
  ;(two.seller.providers as Record<string, { services: Record<string, { enabled?: boolean }> }>).c!.services.seedance!.enabled = false
  assert.throws(() => applySellerSettingsPatch(two, { pricing: [{ provider: 'c', service: 'seedance', enabled: true }] }, null, sellerEnv), /a\/seedance, b\/seedance and c\/seedance all offer the video service seedance/)
})

test('the dashboard neither adds nor turns on a Runware model the plugin would refuse at start', () => {
  const perSecond = { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.2 }] }
  const raw = () => ({ seller: { providers: {
    runware: { plugin: 'runware-video', services: { seedance: { upstreamModel: 'bytedance:seedance@2.5' }, old: { enabled: false } } },
    openai: { plugin: 'openai', services: { chat: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
  } } })
  const sellerEnv = { ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify(Object.fromEntries(['seedance', 'old', 'bytedance/seedance-2.5/text-to-video'].map((id) => [id, { 'fal-video': perSecond }]))) }
  // The service id buyers know, with no upstream model, is not a Runware model, priced or not.
  const added = { provider: 'runware', service: 'bytedance/seedance-2.5/text-to-video', inputUsdPerMillion: 0, outputUsdPerMillion: 0 }
  assert.throws(() => applySellerSettingsPatch(raw(), { addServices: [added] }, null, sellerEnv), /runware\/bytedance\/seedance-2\.5\/text-to-video maps to bytedance\/seedance-2\.5\/text-to-video, which its plugin does not serve/)
  assert.deepEqual(applySellerSettingsPatch(raw(), { addServices: [{ ...added, upstreamModel: 'bytedance:seedance@2.5' }] }, null, sellerEnv), ['services'])
  // An earlier model mapped to nothing Runware serves stays off.
  assert.throws(() => applySellerSettingsPatch(raw(), { pricing: [{ provider: 'runware', service: 'old', enabled: true }] }, null, sellerEnv), /runware\/old maps to old/)
  assert.throws(() => applySellerSettingsPatch(raw(), { pricing: [{ provider: 'runware', service: 'old', enabled: true }] }), /runware\/old maps to old/)
})

test('removing a model takes it out of the backup upstreams that list it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ seller: { providers: { a: { plugin: 'openai', services: { one: {}, two: {} },
    fallbackUpstreams: [{ baseUrl: 'https://backup-1.example', services: { one: {} } }, { baseUrl: 'https://backup-2.example', services: { one: {}, two: {} } }] } } } }))
  await updateSellerSettings(configPath, dir, { removeServices: [{ provider: 'a', service: 'one' }] })
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).seller.providers.a.fallbackUpstreams, [{ baseUrl: 'https://backup-2.example', services: { two: {} } }])
})

test('no model is added under a routing provider that offers exactly one service', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ seller: { providers: { router: { plugin: 'irp-router', services: { 'auto-route': {} } } } } }))
  assert.equal((await readSellerSettings(configPath, dir)).providers[0]!.singleService, true)
  await assert.rejects(updateSellerSettings(configPath, dir, { addServices: [{ provider: 'router', service: 'glm', inputUsdPerMillion: 1, outputUsdPerMillion: 1 }] }), /exactly one service/)
})

test('gas auto-refuel is on by default and its settings save to seller.gasRefuel', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ seller: {} }))
  let view = await readSellerSettings(configPath, dir)
  assert.deepEqual(view.gasRefuel, { enabled: true, triggerBalanceEth: 0.0005, swapUsdc: 10, maxUsdcPerDay: 30, slippageBps: 100 })
  view = (await updateSellerSettings(configPath, dir, { gasRefuel: { enabled: false, swapUsdc: 25 } })).settings
  assert.deepEqual(view.gasRefuel, { enabled: false, triggerBalanceEth: 0.0005, swapUsdc: 25, maxUsdcPerDay: 30, slippageBps: 100 })
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf-8')).seller.gasRefuel, { enabled: false, swapUsdc: 25 })
  await assert.rejects(updateSellerSettings(configPath, dir, { gasRefuel: { swapUsdc: 0.5 } }), /gasRefuel\.swapUsdc/)
  await assert.rejects(updateSellerSettings(configPath, dir, { gasRefuel: { triggerBalanceEth: 0 } }), /gasRefuel\.triggerBalanceEth/)
})

test('a cached-input price above the input price is refused, from a price edit or a new model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  const glm = { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 } }
  writeFileSync(configPath, JSON.stringify({ seller: { providers: { openai: { plugin: 'openai', services: { 'glm-5.3': glm } } } } }))
  await assert.rejects(
    updateSellerSettings(configPath, dir, { pricing: [{ provider: 'openai', service: 'glm-5.3', inputUsdPerMillion: 0.0001, outputUsdPerMillion: 0.0002, cachedInputUsdPerMillion: 50000 }] }),
    { code: 'invalid_request', message: /cached-input price \$50000 per 1M tokens is above the input price \$0\.0001\. Buyers skip/ },
  )
  // Lowering only the input price below the saved cached-input price is refused too.
  await assert.rejects(updateSellerSettings(configPath, dir, { pricing: [{ provider: 'openai', service: 'glm-5.3', inputUsdPerMillion: 0.1 }] }), /above the input price/)
  await assert.rejects(
    updateSellerSettings(configPath, dir, { addServices: [{ provider: 'openai', service: 'kimi-k3', inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 1.5 }] }),
    /addServices: kimi-k3: cached-input price \$1\.5 per 1M tokens is above the input price \$1/,
  )
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf-8')).seller.providers.openai.services, { 'glm-5.3': glm })
  await updateSellerSettings(configPath, dir, { pricing: [{ provider: 'openai', service: 'glm-5.3', inputUsdPerMillion: 0.5, cachedInputUsdPerMillion: 0.5 }] })
  assert.equal(JSON.parse(readFileSync(configPath, 'utf-8')).seller.providers.openai.services['glm-5.3'].pricing.cachedInputUsdPerMillion, 0.5)
})

test('an output-only price edit is kept beside a cached-input price saved above the input price', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-settings-'))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ seller: { providers: { openai: { plugin: 'openai', services: {
    'glm-5.3': { pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 5 } },
  } } } } }))
  await updateSellerSettings(configPath, dir, { pricing: [{ provider: 'openai', service: 'glm-5.3', outputUsdPerMillion: 3 }] })
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf-8')).seller.providers.openai.services['glm-5.3'].pricing,
    { inputUsdPerMillion: 0.1, outputUsdPerMillion: 3, cachedInputUsdPerMillion: 5 })
  // Changing the input or cached price still has to fix the pair.
  await assert.rejects(updateSellerSettings(configPath, dir, { pricing: [{ provider: 'openai', service: 'glm-5.3', inputUsdPerMillion: 0.2 }] }), /above the input price \$0\.2/)
  await updateSellerSettings(configPath, dir, { pricing: [{ provider: 'openai', service: 'glm-5.3', cachedInputUsdPerMillion: null }] })
})

test('the dashboard neither adds nor turns on a model without the unit pricing its plugin needs', () => {
  // The seedance model's own prices replace any from the seller's environment, so kling's missing price is certain.
  const raw = () => ({ seller: { providers: {
    runware: { plugin: 'runware-video', services: {
      seedance: { upstreamModel: 'bytedance:seedance@2.5', unitBillingModels: { 'fal-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.2 }] } } },
      kling: { upstreamModel: 'klingai:kling-video@3-standard', enabled: false },
    } },
    openai: { plugin: 'openai', services: { chat: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
  } } })
  assert.throws(() => applySellerSettingsPatch(raw(), { addServices: [{ provider: 'runware', service: 'seedance-2', inputUsdPerMillion: 1, outputUsdPerMillion: 1 }] }),
    /runware bills per image or video; add its models in the config file/)
  assert.throws(() => applySellerSettingsPatch(raw(), { pricing: [{ provider: 'runware', service: 'kling', enabled: true }] }),
    /runware\/kling needs unit pricing for the fal-video protocol[^]*config file/)
  // A provider the seller doesn't start can't stop it from starting.
  assert.doesNotThrow(() => applySellerSettingsPatch(raw(), { pricing: [{ provider: 'runware', service: 'kling', enabled: true }] }, ['openai']))
  // Other edits still save, and leave no seller block behind in a config without one.
  assert.deepEqual(applySellerSettingsPatch(raw(), { maxConcurrentBuyers: 4 }), ['maxConcurrentBuyers'])
  const noSeller: Record<string, unknown> = { identity: {} }
  applySellerSettingsPatch(noSeller, { displayName: 'Example Seller' })
  assert.equal(noSeller.seller, undefined)
})

test('a provider priced only in the seller\'s environment takes added models; one with unit prices in the config does not', () => {
  assert.equal(unitBilledProvider({ services: { image: { unitBillingModels: {} } } }), true)
  assert.equal(unitBilledProvider({ services: { chat: {} } }), false)
  // A fal seller pricing its models in ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON adds one from the dashboard, priced there.
  const raw = { seller: { providers: {
    fal: { plugin: 'fal-video', services: { wan: {} } },
    openai: { plugin: 'openai', services: { chat: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
  } } }
  assert.deepEqual(applySellerSettingsPatch(raw, { addServices: [{ provider: 'fal', service: 'kling', inputUsdPerMillion: 0, outputUsdPerMillion: 0 }] }), ['services'])
})

test('the dashboard leaves a price only the seller\'s environment would supply for the seller to check', () => {
  // The dashboard may serve a seller started with another environment, so it can't tell such a price is missing.
  const raw = { seller: { providers: {
    runware: { plugin: 'runware-video', services: { kling: { upstreamModel: 'klingai:kling-video@3-standard', enabled: false } } },
    openai: { plugin: 'openai', services: { chat: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
  } } }
  assert.doesNotThrow(() => applySellerSettingsPatch(raw, { pricing: [{ provider: 'runware', service: 'kling', enabled: true }] }))
})
